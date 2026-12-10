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
import { workerEnvironment, type MainThreadHealth, type TerminalSession, type RelayToTerminal, type TerminalToRelay } from './protocol'
import { ServerHealthMonitor } from '../serverHealth'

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
  remotePeer: TerminalPeer | null
  usingRemote: boolean
  owner: Socket | null
  epoch: number
  claim: number
  retained: boolean
  progressAt: number
  detachedAt: number | null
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
const MAX_LEASES = 64
const MAX_LOCAL_WORKERS = 32
const MAX_OUTPUT_BYTES = 1024 * 1024
const TERMINAL_TYPES = new Set(['terminal-attach', 'terminal-detach', 'terminal-input', 'terminal-paste', 'terminal-resize', 'tmux-cancel-copy-mode', 'tmux-check-copy-mode'])

export class TerminalLeases {
  private paneOutput = new PaneOutputRouter(error => this.notify({ type: 'fatal', error }))
  private leases = new Map<string, Lease>()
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
  private readonly healthMonitor = new ServerHealthMonitor()
  private mainHealth: MainThreadHealth | null = null

  constructor(private notify: (message: { type: 'submit'; sessionId: string } | { type: 'group-created' } | { type: 'lease-created' | 'lease-removed'; id: string } | { type: 'fatal'; error: string }) => void,
    remoteOptions: Pick<TerminalRuntimeOptions, 'createProxy' | 'capture' | 'remoteIdleTtlMs' | 'remoteLimit' | 'probeSsh' | 'probeHostHealth' | 'getServerHealth' | 'resetHostSsh'> = {},
  ) {
    this.timer.unref?.()
    this.healthMonitor.start()
    const spawn = serializedPtySpawn(new Int32Array(this.ptySpawnLock))
    this.remoteRuntime = new TerminalRuntime({
      getSession: id => this.sessions.find(session => session.id === id),
      createProxy: options => new SshTerminalProxy({ ...options, spawn }),
      getServerHealth: () => this.healthMonitor.snapshot({
        activeRemoteProxies: this.remoteRuntime.getRemotePoolSize(),
        sqliteProbeMs: this.mainHealth?.sqliteProbeMs ?? null,
        mainEventLoopLagMs: this.mainHealth?.eventLoopLagMs ?? 0,
        maxMainEventLoopLagMs: this.mainHealth?.maxEventLoopLagMs ?? 0,
      }),
      ...remoteOptions,
    })
  }

  updateMainHealth(health: MainThreadHealth) {
    this.mainHealth = health
  }

  update(sessions: TerminalSession[], colors: boolean) {
    this.sessions = sessions
    this.colors = colors
    config.terminalColorsEnabled = colors
    this.remoteRuntime.reconcileSessions()
    for (const lease of this.leases.values()) {
      const currentRemoteId = lease.remotePeer?.data.currentSessionId
      if (currentRemoteId) {
        const session = sessions.find(entry => entry.id === currentRemoteId)
        if (!session?.remote || !canUseSession(lease.access, session)) {
          this.remoteRuntime.suspend(lease.remotePeer!)
          lease.usingRemote = false
        }
      }
      this.post(lease, { type: 'sessions', sessions: sessions.filter(session => canUseSession(lease.access, session)), terminalColorsEnabled: colors })
    }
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
    if (message.type === 'terminal-diagnostics-request') {
      if (!isValidSessionId(message.sessionId) || !Number.isSafeInteger(message.requestId)) return true
      const access = ws.data.access ?? administrator
      void this.remoteRuntime.getRemoteDiagnostics(message.sessionId, {
        probe: message.probe === true,
        canResetHost: access.role === 'admin',
        canSeeSession: session => canUseSession(access, session),
      }).then(diagnostics => {
        this.send(ws, JSON.stringify({
          type: 'terminal-diagnostics',
          requestId: message.requestId,
          diagnostics: {
            ...diagnostics,
            stream: {
              unackedBytes: ws.data.outstandingBytes,
              maxUnackedBytes: MAX_OUTPUT_BYTES,
              wsBufferedBytes: ws.getBufferedAmount(),
            },
          },
        }))
      }).catch(error => {
        logger.warn('terminal_diagnostics_failed', { sessionId: message.sessionId, error: String(error) })
      })
      return true
    }
    if (message.type === 'terminal-reconnect') {
      if (!isValidSessionId(message.sessionId) || !Number.isSafeInteger(message.requestId)) return true
      if (message.scope !== 'window' && message.scope !== 'host') return true
      const access = ws.data.access ?? administrator
      if (message.scope === 'host' && access.role !== 'admin') {
        this.send(ws, JSON.stringify({ type: 'error', message: 'This token cannot access that action' }))
        return true
      }
      const initiatorPeer = ws.data.lease?.owner === ws ? ws.data.lease.remotePeer : null
      void this.remoteRuntime.reconnectRemote(message.sessionId, message.scope, { initiatorPeer }).then(result => {
        this.send(ws, JSON.stringify({
          type: 'terminal-reconnect-result',
          requestId: message.requestId,
          sessionId: message.sessionId,
          scope: message.scope,
          ...result,
        }))
      }).catch(error => {
        this.send(ws, JSON.stringify({
          type: 'terminal-reconnect-result',
          requestId: message.requestId,
          sessionId: message.sessionId,
          scope: message.scope,
          ok: false,
          affectedSessions: 0,
          error: error instanceof Error ? error.message : String(error),
        }))
      })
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
        if (lease.remotePeer) this.remoteRuntime.suspend(lease.remotePeer)
        lease.usingRemote = false
        this.post(lease, { type: 'resume', epoch: lease.epoch })
        this.send(ws, JSON.stringify({ type: 'terminal-error', sessionId: message.sessionId, attachId: message.attachId, code: 'ERR_INVALID_WINDOW', message: 'Invalid terminal attachment', retryable: false }))
        return true
      }
      if (session.remote && session.host) {
        const peer = lease.remotePeer ?? this.createRemotePeer(lease)
        lease.usingRemote = true
        this.post(lease, { type: 'suspend' })
        lease.progressAt = performance.now()
        return this.remoteRuntime.handle(peer, message)
      }
      if (lease.remotePeer) this.remoteRuntime.suspend(lease.remotePeer)
      lease.usingRemote = false
      if (!lease.worker && !this.startWorker(lease)) return true
    }
    if (lease.usingRemote && lease.remotePeer) {
      lease.progressAt = performance.now()
      return this.remoteRuntime.handle(lease.remotePeer, message)
    }
    if (!lease.worker) return true
    lease.progressAt = performance.now()
    this.post(lease, { type: 'message', epoch: lease.epoch, message })
    return true
  }

  private createRemotePeer(lease: Lease): TerminalPeer {
    const peer: TerminalPeer = {
      data: createTerminalPeerData(lease.id),
      get readyState() { return lease.usingRemote && lease.owner ? lease.owner.readyState : 3 },
      send: payload => {
        const owner = lease.owner
        if (!owner || !lease.usingRemote) return
        const sessionId = peer.data.currentSessionId
        if (sessionId) {
          const session = this.sessions.find(entry => entry.id === sessionId)
          if (session && !canUseSession(lease.access, session)) {
            this.remoteRuntime.suspend(peer)
            lease.usingRemote = false
            return
          }
        }
        this.sendTerminal(owner, payload)
      },
    }
    lease.remotePeer = peer
    return peer
  }

  revokeGrant(id: string) {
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
    // Unsubscribe this browser from remote output without touching the shared SSH PTY.
    if (lease.remotePeer) this.remoteRuntime.suspend(lease.remotePeer)
    lease.usingRemote = false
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
    if (known && claim <= known.claim) {
      ws.close(1008, 'Obsolete terminal connection')
      return
    }
    // Repeated handshake on the current socket cannot abandon an existing observer.
    if (ws.data.lease && ws.data.lease !== known) this.retire(ws.data.lease)
    const lease = known ?? this.create(ws, claim, true)
    if (!lease) return
    if (known) {
      if (known.remotePeer) this.remoteRuntime.suspend(known.remotePeer)
      known.usingRemote = false
      const old = known.owner
      known.owner = ws
      known.epoch++
      known.access = access
      known.claim = claim
      known.detachedAt = null
      known.progressAt = performance.now()
      ws.data.lease = known
      this.post(known, { type: 'resume', epoch: known.epoch })
      if (old && old !== ws) old.close(4001, 'Terminal resumed elsewhere')
    }
    this.send(ws, JSON.stringify({ type: 'terminal-lease', token: lease.token }))
  }

  private activeLocalWorkers(): number {
    let count = 0
    for (const lease of this.leases.values()) if (lease.worker) count++
    return count
  }

  private create(ws: Socket, claim: number, retained: boolean, token: string = crypto.randomUUID()): Lease | null {
    this.sweep()
    if (this.leases.size >= MAX_LEASES || this.activeLocalWorkers() + this.retiring.size >= MAX_LOCAL_WORKERS) {
      const idle = [...this.leases.values()].find(lease => !lease.owner)
      if (idle) this.retire(idle)
    }
    if (this.leases.size >= MAX_LEASES || this.activeLocalWorkers() + this.retiring.size >= MAX_LOCAL_WORKERS) {
      this.overload(ws, 'Terminal capacity reached')
      return null
    }
    const id = crypto.randomUUID()
    const lease: Lease = { id, token, access: ws.data.access ?? administrator, worker: null, remotePeer: null, usingRemote: false, owner: ws, epoch: 1, claim, retained, progressAt: performance.now(), detachedAt: null }
    this.leases.set(token, lease)
    this.notify({ type: 'lease-created', id })
    ws.data.lease = lease
    return lease
  }

  private startWorker(lease: Lease): boolean {
    if (this.activeLocalWorkers() + this.retiring.size >= MAX_LOCAL_WORKERS) {
      const idle = [...this.leases.values()].find(entry => entry !== lease && !entry.owner && entry.worker)
      if (idle) this.retire(idle)
    }
    if (this.activeLocalWorkers() + this.retiring.size >= MAX_LOCAL_WORKERS) {
      if (lease.owner) this.overload(lease.owner, 'Terminal capacity reached')
      return false
    }
    // Negotiating a resume token does not imply a terminal is visible. Keep
    // dashboard-only documents lightweight; only a valid local attach needs a realm.
    const workerPath = resolveWorkerPath('terminalSessionWorker')
    const worker = this.idleWorkers.pop() ?? new Worker(workerPath, { type: 'module', env: workerEnvironment(), smol: true })
    lease.worker = worker
    worker.onmessage = (event: MessageEvent<TerminalToRelay>) => {
      const message = event.data
      if (message.type === 'pane-subscribe' || message.type === 'pane-release' || message.type === 'pane-credit') { this.paneOutput.handle(worker, message); return }
      if (message.type === 'send') {
        const owner = lease.owner
        if (owner && !lease.usingRemote && message.epoch === lease.epoch) this.sendTerminal(owner, message.payload)
        this.post(lease, { type: 'credit', sequence: message.sequence })
      } else if (message.type === 'overflow') {
        if (lease.owner && !lease.usingRemote && message.epoch === lease.epoch) this.overload(lease.owner, 'Terminal output needs resynchronization')
      } else if (message.type === 'submit' || message.type === 'group-created') this.notify(message)
    }
    worker.onerror = () => {
      this.paneOutput.remove(worker)
      lease.owner?.close(1011, 'Terminal worker stopped')
      this.notify({ type: 'fatal', error: 'Terminal worker failed' })
    }
    this.post(lease, { type: 'init', id: lease.id, ptySpawnLock: this.ptySpawnLock, sessions: this.sessions.filter(session => canUseSession(lease.access, session)), terminalColorsEnabled: this.colors })
    this.post(lease, { type: 'resume', epoch: lease.epoch })
    return true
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
    if (lease.remotePeer) {
      void this.remoteRuntime.dispose(lease.remotePeer)
      lease.remotePeer = null
    }
    lease.usingRemote = false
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
    this.healthMonitor.stop()
    for (const lease of this.leases.values()) this.retire(lease)
    await Promise.allSettled([...this.retiring, this.remoteRuntime.shutdown()])
    await this.paneOutput.shutdown()
  }
}
