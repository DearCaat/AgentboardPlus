/// <reference lib="webworker" />
/** Public listener: terminal traffic never enters the dashboard event loop. */
import type { Server, ServerWebSocket } from 'bun'
import type { ClientMessage } from '../shared/types'
import { TerminalLeases, type RelaySocketData } from './relay/leases'
import type { ParentToRelay, RelayOptions, RelayToParent } from './relay/protocol'
import { logger } from './logger'
import { crossOriginRejection, needsOriginCheck, originPolicy } from './requestOrigin'
import { createBoardAccessGate } from './boardAccess'
import { sharedHttpAllowed } from './boardGrants'
import { CATALOG_VERSION, catalogVersionFromUrl } from '../shared/catalogProtocol'
import { probeRemoteHostHealth } from './serverHealth'

let boardAccess: ReturnType<typeof createBoardAccessGate>
const ctx = self as DedicatedWorkerGlobalScope
const sockets = new Map<string, ServerWebSocket<RelaySocketData>>()
const servers: Server<RelaySocketData>[] = []
const post = (message: RelayToParent) => ctx.postMessage(message)
const leases = new TerminalLeases(message => post(message), { probeHostHealth: (host, tmuxTarget) => probeRemoteHostHealth(host, tmuxTarget) })
let options: RelayOptions

function bind(hostname: string) {
  try {
    const server = Bun.serve<RelaySocketData>({
      hostname, port: options.port,
      ...(options.tlsCert && options.tlsKey ? { tls: { cert: Bun.file(options.tlsCert), key: Bun.file(options.tlsKey) } } : {}),
      async fetch(req, server) {
        const url = new URL(req.url)
        if (needsOriginCheck(req, url.pathname)) {
          const rejected = crossOriginRejection(req, url.pathname, originPolicy(options.allowedOrigins, options.tlsCert, options.tlsKey), logger.warn)
          if (rejected) return rejected
        }
        const access = boardAccess.identify(req)
        const accessResponse = boardAccess.respond(req, url, access)
        if (accessResponse) return accessResponse
        if (!access || (access.role === 'shared' && !sharedHttpAllowed(req.method, url.pathname))) {
          return Response.json({ error: 'Access denied' }, { status: 403 })
        }
        if (url.pathname === '/ws') {
          const id = crypto.randomUUID()
          const catalogVersion = catalogVersionFromUrl(url)
          if (server.upgrade(req, { data: { id, catalogVersion, access, lease: null, outputSerial: 0, outstanding: new Map(), outstandingBytes: 0 } })) {
            post({ type: 'open', id, catalogVersion, access, remoteAddress: server.requestIP(req)?.address ?? null, userAgent: req.headers.get('user-agent')?.slice(0, 200) ?? null })
            return
          }
          return new Response('WebSocket upgrade failed', { status: 400 })
        }
        // HTTP may wait on dashboard work; terminal I/O uses neither this fetch nor its loop.
        // Host and Origin survive this hop, so the dashboard applies the /api origin check.
        const upstream = new URL(url.pathname + url.search, `http://127.0.0.1:${options.upstreamPort}`)
        try {
          return await fetch(new Request(upstream, req), { redirect: 'manual' })
        } catch {
          return new Response('Dashboard temporarily unavailable', { status: 503 })
        }
      },
      websocket: {
        idleTimeout: 40, sendPings: true, perMessageDeflate: true,
        open(ws) { sockets.set(ws.data.id, ws) },
        message(ws, raw) {
          const payload = typeof raw === 'string' ? raw : new TextDecoder().decode(raw)
          let message: ClientMessage
          try { message = JSON.parse(payload) } catch { leases.send(ws, JSON.stringify({ type: 'error', message: 'Invalid message payload' })); return }
          if (!message || typeof message !== 'object' || typeof message.type !== 'string') return
          leases.progress(ws)
          if (message.type === 'ping') {
            const bufferedBefore = ws.getBufferedAmount()
            const accepted = leases.send(ws, JSON.stringify({ type: 'pong', ...(message.seq !== undefined ? { seq: message.seq } : {}) }))
            logger.debug('terminal_relay_heartbeat', { connectionId: ws.data.id, seq: message.seq, accepted,
              bufferedBefore, bufferedAfter: ws.getBufferedAmount() })
          } else if (ws.data.catalogVersion === CATALOG_VERSION && !leases.handle(ws, message)) post({ type: 'message', id: ws.data.id, payload })
        },
        close(ws) {
          leases.close(ws)
          sockets.delete(ws.data.id)
          post({ type: 'close', id: ws.data.id })
        },
      },
    })
    servers.push(server)
    post({ type: 'listening', hostname, port: server.port ?? options.port })
  } catch (error) {
    post({ type: 'bind-error', hostname, error: String(error) })
  }
}

ctx.onmessage = async (event: MessageEvent<ParentToRelay>) => {
  const message = event.data
  switch (message.type) {
    case 'init':
      options = message.options
      boardAccess = createBoardAccessGate(process.env.AGENTBOARD_ACCESS_TOKEN_FILE, options.accessGrantsFile)
      leases.update(message.sessions, options.terminalColorsEnabled)
      bind(options.hostname)
      return
    case 'bind': bind(message.hostname); return
    case 'sessions': leases.update(message.sessions, message.terminalColorsEnabled); return
    case 'main-health': leases.updateMainHealth(message.health); return
    case 'send': {
      const socket = sockets.get(message.id)
      if (socket) leases.send(socket, message.payload)
      return
    }
    case 'access-grants-changed':
      boardAccess.grants.reload()
      if (message.closeId) {
        leases.revokeGrant(message.closeId)
        for (const ws of sockets.values()) {
          if (ws.data.access?.role === 'shared' && ws.data.access.id === message.closeId) {
            ws.close(1008, 'Access changed')
          }
        }
      }
      return
    case 'shutdown':
      for (const server of servers) server.stop(true)
      await leases.shutdown()
      post({ type: 'stopped' })
      // The parent exits after this acknowledgement. Closing nested Bun PTY
      // worker realms can SIGTRAP; dispose resources, then let process exit own realms.
  }
}
