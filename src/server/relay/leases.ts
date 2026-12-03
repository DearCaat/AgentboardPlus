import { administrator, canSendBoardMessage, canUseSession, type BoardAccess } from '../boardGrants'
import { PaneOutputRouter } from './paneOutputRouter'
import { resolveWorkerPath } from '../workerPath'
import { isValidSessionId, isValidTmuxTarget } from '../validators'
import { logger } from '../logger'
import { config } from '../config'
import { SshTerminalProxy } from '../terminal'
import { TerminalRuntime, createTerminalPeerData, type TerminalPeer } from './terminalRuntime'
import { serializedPtySpawn } from './ptySpawnLock'
import type { TerminalRuntimeOptions } from './terminalRuntimeTypes'
/** Bounded observers survive transport replacement; agent panes never belong to a lease. */
import type { ServerWebSocket } from 'bun'
import type { ClientMessage } from '../../shared/types'
import { workerEnvironment, type TerminalSession, type RelayToTerminal, type TerminalToRelay } from './protocol'

export interface RelaySocketData {
  catalogVersion?: number | null
  access?: BoardAccess
  id: string
  lease: Lease | null
  outputSerial: number
  outstanding: Map<number, number>
  outstandingBytes: number
}
type Socket = ServerWebSocket<RelaySocketData>
interface Lease {
  id: string
  token: string
  access: BoardAccess
  worker: Worker | null
  remote: RemoteClient | null
  owner: Socket | null
  epoch: number
  claim: number
  retained: boolean
  progressAt: number
  detachedAt: number | null
}
interface RemoteClient {
  peer: TerminalPeer
  lease: Lease | null
  access: BoardAccess
  claim: number
  detachedAt: number
  sessionId: string
}

function sameAccess(previous: BoardAccess, current: BoardAccess): boolean {
  return previous.role === 'admin' ? current.role === 'admin' :
    current.role === 'shared' && previous.id === current.id
}

function duration(name: string, fallback: number): number {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value > 0 ? value : fallback
}
const GRACE_MS = duration('AGENTBOARD_RELAY_GRACE_MS', 60_000)
const PROGRESS_MS = duration('AGENTBOARD_RELAY_PROGRESS_MS', 90_000)
const MAX_LEASES = 32
const MAX_REMOTE_CLIENTS = 32
const MAX_OUTPUT_BYTES = 1024 * 1024
const TERMINAL_TYPES = new Set(['terminal-attach', 'terminal-detach', 'terminal-input', 'terminal-paste', 'terminal-resize', 'tmux-cancel-copy-mode', 'tmux-check-copy-mode'])

export class TerminalLeases {
  private paneOutput = new PaneOutputRouter(error => this.notify({ type: 'fatal', error }))
  private leases = new Map<string, Lease>()
  private remoteClients = new Map<string, RemoteClient>()
  private closingRemote = new Set<Promise<void>>()
  private overloaded = new WeakSet<Socket>()
  private sessions: TerminalSession[] = []
  private colors = true
  private readonly ptySpawnLock = new SharedArrayBuffer(4)
  private timer = setInterval(() => this.sweep(), Math.min(1000, GRACE_MS, PROGRESS_MS))
  private retiring = new Set<Promise<void>>()
  // PTY worker realm teardown SIGTRAPs in Bun 1.3.14 on macOS. Reuse only
  // after disposal acknowledges; active + retiring + idle never exceeds 32.
  private idleWorkers: Worker[] = []

  private readonly remoteRuntime: TerminalRuntime

  constructor(private notify: (message: { type: 'submit'; sessionId: string } | { type: 'group-created' } | { type: 'lease-created' | 'lease-removed'; id: string } | { type: 'fatal'; error: string }) => void,
    remoteOptions: Pick<TerminalRuntimeOptions, 'createProxy' | 'capture'> = {},
  ) {
    const spawn = serializedPtySpawn(new Int32Array(this.ptySpawnLock))
    this.remoteRuntime = new TerminalRuntime({
      singleRemote: true,
      getSession: id => this.sessions.find(session => session.id === id),
      createProxy: options => new SshTerminalProxy({ ...options, spawn }),
      ...remoteOptions,
    })
  }

  update(sessions: TerminalSession[], colors: boolean) {
    this.sessions = sessions
    this.colors = colors
    config.terminalColorsEnabled = colors
    for (const [token, client] of this.remoteClients) {
      this.remoteRuntime.reconcileSessions(client.peer)
      const session = sessions.find(session => session.id === client.sessionId)
      if (!session?.remote || !canUseSession(client.access, session)) this.releaseRemote(token)
    }
    for (const lease of this.leases.values()) this.post(lease, { type: 'sessions', sessions: sessions.filter(session => canUseSession(lease.access, session)), terminalColorsEnabled: colors })
  }

  handle(ws: Socket, message: ClientMessage): boolean {
    if (this.overloaded.has(ws)) return true
    if (!canSendBoardMessage(ws.data.access ?? administrator, message, id => this.sessions.find(session => session.id === id))) {
      this.send(ws, JSON.stringify({ type: 'error', message: 'This token cannot access that action' }))
      return true
    }
    if (message.type === 'terminal-resume') {
      this.resume(ws, message.token, message.claim)
      return true
    }
    if (message.type === 'terminal-ack') {
      const seq = message.outputSeq
      if (Number.isSafeInteger(seq) && seq > 0 && seq <= ws.data.outputSerial) {
        for (const [pending, bytes] of ws.data.outstanding) if (pending <= seq) {
          ws.data.outstandingBytes -= bytes
          ws.data.outstanding.delete(pending)
        }
      }
      this.progress(ws)
      return true
    }
    if (!TERMINAL_TYPES.has(message.type)) return false
    if (message.attachId !== undefined && (!Number.isSafeInteger(message.attachId) || message.attachId <= 0)) return true
    let lease = ws.data.lease
    if (!lease) {
      if (message.type !== 'terminal-attach') return true
      // Old clients do not negotiate retention or output acknowledgments.
      lease = this.create(ws, 0, false)
      if (!lease) return true
    }
    if (lease.owner !== ws) return true
    if (message.type === 'terminal-attach') {
      const session = this.sessions.find(session => session.id === message.sessionId)
      const target = message.tmuxTarget ?? session?.tmuxWindow
      if (!isValidSessionId(message.sessionId) || !session || typeof target !== 'string' || !isValidTmuxTarget(target) || target !== session.tmuxWindow) {
        if (lease.remote) this.remoteRuntime.suspend(lease.remote.peer)
        else this.post(lease, { type: 'resume', epoch: lease.epoch })
        this.send(ws, JSON.stringify({ type: 'terminal-error', sessionId: message.sessionId, attachId: message.attachId, code: 'ERR_INVALID_WINDOW', message: 'Invalid terminal attachment', retryable: false }))
        return true
      }
      if (session.remote && session.host) {
        const remote = lease.remote ?? this.attachRemoteClient(lease, session.id)
        if (!remote) return true
        remote.sessionId = session.id
      } else {
        this.releaseRemote(lease.token)
        if (!lease.worker) this.startWorker(lease)
      }
    }
    if (lease.remote) {
      lease.progressAt = performance.now()
      return this.remoteRuntime.handle(lease.remote.peer, message)
    }
    if (!lease.worker) return true
    lease.progressAt = performance.now()
    this.post(lease, { type: 'message', epoch: lease.epoch, message })
    return true
  }

  private attachRemoteClient(lease: Lease, sessionId: string): RemoteClient | null {
    if (this.remoteClients.size + this.closingRemote.size >= MAX_REMOTE_CLIENTS) {
      const idle = [...this.remoteClients].filter(([, client]) => !client.lease)
        .sort(([, a], [, b]) => a.detachedAt - b.detachedAt)[0]
      if (idle) this.releaseRemote(idle[0])
      if (lease.owner) this.overload(lease.owner, 'Remote terminal capacity reached')
      return null
    }
    const token = lease.token
    const peer: TerminalPeer = {
      data: createTerminalPeerData(crypto.randomUUID()),
      get readyState() { return client.lease?.owner?.readyState ?? 3 },
      send: payload => {
        const owner = client.lease?.owner
        if (!owner) return
        const session = this.sessions.find(session => session.id === peer.data.currentSessionId)
        if (session && !canUseSession(client.access, session)) {
          this.releaseRemote(token)
          return
        }
        this.sendTerminal(owner, payload)
      },
    }
    const client: RemoteClient = { peer, lease, access: lease.access, claim: lease.claim, detachedAt: 0, sessionId }
    this.remoteClients.set(token, client)
    this.bindRemote(lease, client)
    return client
  }

  private bindRemote(lease: Lease, client: RemoteClient) {
    client.lease = lease
    client.access = lease.access
    client.claim = lease.claim
    lease.remote = client
    this.post(lease, { type: 'suspend' })
  }

  private detachRemote(lease: Lease) {
    const client = lease.remote
    if (!client) return
    lease.remote = null
    client.lease = null
    client.detachedAt = performance.now()
    this.remoteRuntime.suspend(client.peer)
    if (!lease.retained) this.releaseRemote(lease.token)
  }

  private releaseRemote(token: string) {
    const client = this.remoteClients.get(token)
    if (!client) return
    this.remoteClients.delete(token)
    const lease = client.lease
    if (lease) {
      lease.remote = null
      this.post(lease, { type: 'resume', epoch: lease.epoch })
    }
    client.lease = null
    const task = this.remoteRuntime.dispose(client.peer)
    this.closingRemote.add(task)
    void task.finally(() => this.closingRemote.delete(task))
  }

  revokeGrant(id: string) {
    for (const [token, client] of this.remoteClients) {
      if (client.access.role === 'shared' && client.access.id === id) this.releaseRemote(token)
    }
    for (const lease of this.leases.values()) {
      if (lease.access.role === 'shared' && lease.access.id === id) {
        lease.owner?.close(1008, 'Access changed')
        this.retire(lease)
      }
    }
  }

  progress(ws: Socket) {
    if (ws.data.lease?.owner === ws) ws.data.lease.progressAt = performance.now()
  }

  close(ws: Socket) {
    const lease = ws.data.lease
    if (!lease || lease.owner !== ws) return
    this.detachRemote(lease)
    lease.owner = null
    lease.detachedAt = performance.now()
    this.post(lease, { type: 'suspend' })
    if (!lease.retained) this.retire(lease)
  }

  private resume(ws: Socket, token: string | undefined, claim: number) {
    if (ws.readyState !== 1 || (ws.data.lease && ws.data.lease.owner !== ws)) return
    if (!Number.isSafeInteger(claim) || claim < 1 || (token !== undefined && typeof token !== 'string')) {
      ws.close(1008, 'Invalid terminal resume')
      return
    }
    this.sweep()
    if (ws.readyState !== 1) return
    const candidate = token ? this.leases.get(token) : undefined
    const access = ws.data.access ?? administrator
    const known = candidate && sameAccess(candidate.access, access) ? candidate : undefined
    const cached = token ? this.remoteClients.get(token) : undefined
    const remote = cached && sameAccess(cached.access, access) ? cached : undefined
    if (claim <= (known?.claim ?? remote?.claim ?? 0)) {
      ws.close(1008, 'Obsolete terminal connection')
      return
    }
    // Repeated handshake on the current socket cannot abandon an existing observer.
    if (ws.data.lease && ws.data.lease !== known) this.retire(ws.data.lease)
    const lease = known ?? this.create(ws, claim, true, remote ? token : undefined)
    if (!lease) return
    if (known) {
      this.detachRemote(lease)
      const old = lease.owner
      lease.owner = ws
      lease.epoch++
      lease.access = access
      lease.claim = claim
      lease.detachedAt = null
      lease.progressAt = performance.now()
      ws.data.lease = lease
      this.post(lease, { type: 'resume', epoch: lease.epoch })
      if (old && old !== ws) old.close(4001, 'Terminal resumed elsewhere')
    }
    if (remote) {
      const session = this.sessions.find(entry => entry.id === remote.sessionId)
      if (session && canUseSession(access, session)) this.bindRemote(lease, remote)
      else this.releaseRemote(lease.token)
    }
    this.send(ws, JSON.stringify({ type: 'terminal-lease', token: lease.token }))
  }

  private create(ws: Socket, claim: number, retained: boolean, token: string = crypto.randomUUID()): Lease | null {
    this.sweep()
    if (this.leases.size + this.retiring.size >= MAX_LEASES) {
      const idle = [...this.leases.values()].find(lease => !lease.owner)
      if (idle) this.retire(idle)
    }
    if (this.leases.size + this.retiring.size >= MAX_LEASES) { this.overload(ws, 'Terminal capacity reached'); return null }
    const id = crypto.randomUUID()
    const lease: Lease = { id, token, access: ws.data.access ?? administrator, worker: null, remote: null, owner: ws, epoch: 1, claim, retained, progressAt: performance.now(), detachedAt: null }
    this.leases.set(token, lease)
    this.notify({ type: 'lease-created', id })
    ws.data.lease = lease
    return lease
  }

  private startWorker(lease: Lease): void {
    // Negotiating a resume token does not imply a terminal is visible. Keep
    // dashboard-only documents lightweight; only a valid attach needs a realm.
    const workerPath = resolveWorkerPath('terminalSessionWorker')
    const worker = this.idleWorkers.pop() ?? new Worker(workerPath, { type: 'module', env: workerEnvironment(), smol: true })
    lease.worker = worker
    worker.onmessage = (event: MessageEvent<TerminalToRelay>) => {
      const message = event.data
      if (message.type === 'pane-subscribe' || message.type === 'pane-release' || message.type === 'pane-credit') { this.paneOutput.handle(worker, message); return }
      if (message.type === 'send') {
        const owner = lease.owner
        if (owner && !lease.remote && message.epoch === lease.epoch) this.sendTerminal(owner, message.payload)
        this.post(lease, { type: 'credit', sequence: message.sequence })
      } else if (message.type === 'overflow') {
        if (lease.owner && !lease.remote && message.epoch === lease.epoch) this.overload(lease.owner, 'Terminal output needs resynchronization')
      } else if (message.type === 'submit' || message.type === 'group-created') this.notify(message)
    }
    worker.onerror = () => {
      this.paneOutput.remove(worker)
      lease.owner?.close(1011, 'Terminal worker stopped')
      this.notify({ type: 'fatal', error: 'Terminal worker failed' })
    }
    this.post(lease, { type: 'init', id: lease.id, ptySpawnLock: this.ptySpawnLock, sessions: this.sessions.filter(session => canUseSession(lease.access, session)), terminalColorsEnabled: this.colors })
    this.post(lease, { type: 'resume', epoch: lease.epoch })
  }

  private sendTerminal(ws: Socket, raw: string) {
    const message = JSON.parse(raw)
    if (message.type === 'terminal-output' && ws.data.lease?.retained) {
      const outputSeq = ++ws.data.outputSerial
      const payload = JSON.stringify({ ...message, outputSeq })
      const bytes = Buffer.byteLength(payload)
      if (ws.data.outstandingBytes + bytes > MAX_OUTPUT_BYTES) {
        this.overload(ws, 'Terminal output needs resynchronization')
        return
      }
      ws.data.outstanding.set(outputSeq, bytes)
      ws.data.outstandingBytes += bytes
      this.send(ws, payload)
    } else this.send(ws, raw)
  }

  send(ws: Socket, payload: string): boolean {
    if (ws.readyState !== 1 || this.overloaded.has(ws)) return false
    // Never drop arbitrary ANSI output and then continue the same stream.
    if (Buffer.byteLength(payload) + ws.getBufferedAmount() > 16 * MAX_OUTPUT_BYTES || ws.send(payload) === 0) {
      this.overload(ws, 'Connection needs resynchronization')
      return false
    }
    return true
  }

  private overload(ws: Socket, reason: string): void {
    if (ws.readyState !== 1 || this.overloaded.has(ws)) return
    this.overloaded.add(ws)
    // WebKit may expose the following 1013 close as 1005. Signal overload in
    // the ordered application stream first. Bypass the payload cap exactly
    // once for this small control frame; calling send() here would recurse.
    try { ws.send(JSON.stringify({ type: 'terminal-overload' })) } catch { /* Closing anyway. */ }
    this.close(ws)
    ws.close(1013, reason)
  }

  private post(lease: Lease, message: RelayToTerminal) { lease.worker?.postMessage(message) }

  private sweep() {
    const now = performance.now()
    for (const lease of this.leases.values()) {
      if (lease.owner && now - lease.progressAt > PROGRESS_MS) {
        lease.owner.close(4001, 'Terminal lease expired')
        this.retire(lease)
      } else if (lease.detachedAt !== null && now - lease.detachedAt > GRACE_MS) this.retire(lease)
    }
  }

  private retire(lease: Lease) {
    if (!this.leases.delete(lease.token)) return
    this.notify({ type: 'lease-removed', id: lease.id })
    this.detachRemote(lease)
    lease.owner = null
    const worker = lease.worker
    if (!worker) return
    const task = new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        // tmux cleanup may legitimately outlast this diagnostic deadline.
        // Keep the realm in retiring (counted against capacity, never reused)
        // until it acknowledges disposal; one stalled observer must not exit
        // the service. Explicit server shutdown has its own outer deadline.
        logger.warn('terminal_worker_disposal_delayed', { leaseId: lease.id })
      }, 5000)
      const previous = worker.onmessage
      worker.onmessage = event => {
        if ((event.data as TerminalToRelay).type === 'stopped') {
          this.paneOutput.remove(worker)
          clearTimeout(timer)
          worker.onmessage = null
          this.idleWorkers.push(worker)
          resolve()
        }
        else previous?.call(worker, event)
      }
      this.post(lease, { type: 'shutdown' })
    })
    this.retiring.add(task)
    void task.finally(() => { this.retiring.delete(task) })
  }

  async shutdown() {
    clearInterval(this.timer)
    for (const lease of this.leases.values()) this.retire(lease)
    await Promise.allSettled(this.retiring)
    for (const token of this.remoteClients.keys()) this.releaseRemote(token)
    await Promise.allSettled(this.closingRemote)
    await this.paneOutput.shutdown()
  }
}
