import { createHash } from 'node:crypto'
import { startOwnedTerminal } from '../terminal/startOwnedTerminal'
import type { TerminalSession } from './protocol'
import { parseTmuxCloseTarget, TMUX_CLOSE_FORMAT } from '../tmuxClose'
import { Terminal as HeadlessTerminal } from '@xterm/headless'
import { SerializeAddon } from '@xterm/addon-serialize'
/** Terminal operations run in the lease worker (local) or shared relay pool (remote). */
import { config } from '../config'
import { logger } from '../logger'
import { createTerminalProxy, SshTerminalProxy, TerminalProxyError } from '../terminal'
import type { ITerminalProxy, TerminalProxyOptions } from '../terminal'
import type { ClientMessage, RemoteWindowDiagnostic, TerminalDiagnostics, TerminalErrorCode, TerminalReconnectScope } from '../../shared/types'
import { isValidSessionId, isValidTmuxTarget } from '../validators'
import { armRelayClipboard, startRelayClipboard, stopRelayClipboard } from './terminalRuntimeClipboard'
import { cancelTerminalCopyMode, captureTerminalScreen, checkTerminalCopyMode, runTerminalTmux } from './terminalRuntimeCommands'
import { isRemoteSshMultiplexEnabled, probeRemoteSshChannel, remoteSshOptions, resetRemoteSshControlMaster } from '../sshOptions'
import { matchesAttach, matchesTerminalIdentity, terminalIdentity, sendTerminal, type TerminalMessage, type TerminalPeer, type TerminalRuntimeOptions, type TerminalIdentity } from './terminalRuntimeTypes'
export { createTerminalPeerData } from './terminalRuntimeTypes'
export type { TerminalPeer, TerminalPeerData, TerminalRuntimeOptions } from './terminalRuntimeTypes'

const COMMANDS = new Set(['terminal-attach', 'terminal-detach', 'terminal-input', 'terminal-paste', 'terminal-resize', 'tmux-cancel-copy-mode', 'tmux-check-copy-mode'])
const DEFAULT_REMOTE_IDLE_TTL_MS = 300_000
const DEFAULT_REMOTE_POOL_MAX = 64
const REMOTE_HEADLESS_SCROLLBACK = 1000
const OUTPUT_RATE_WINDOW_S = 5

function readPositiveEnvMs(name: string, fallback: number): number {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value > 0 ? value : fallback
}

export function sshPoolSessionName(base: string, sessionId: string, sequence: number): string {
  const digest = createHash('sha256').update(sessionId).digest('hex').slice(0, 10)
  return `${base}-ws-${digest}-${sequence}`
}

interface RemoteScreen {
  terminal: HeadlessTerminal
  serializer: SerializeAddon
  acceptsOutput: boolean
}

interface OutputBucket {
  sec: number
  bytes: number
}

interface OpenRemoteTerminal {
  key: string
  identity: TerminalIdentity
  proxy: ITerminalProxy
  screen: RemoteScreen
  started: Promise<void>
  subscribers: Set<TerminalPeer>
  idleSince: number | null
  lastOutputAt: number | null
  outputBuckets: OutputBucket[]
  disposed: boolean
}

function createOutputBuckets(): OutputBucket[] {
  return Array.from({ length: OUTPUT_RATE_WINDOW_S }, () => ({ sec: -1, bytes: 0 }))
}

function recordOutputBytes(entry: OpenRemoteTerminal, bytes: number, now = performance.now()): void {
  const sec = Math.floor(now / 1000)
  const slot = entry.outputBuckets[sec % OUTPUT_RATE_WINDOW_S]!
  if (slot.sec !== sec) {
    slot.sec = sec
    slot.bytes = 0
  }
  slot.bytes += bytes
  entry.lastOutputAt = now
}

function measureOutputBytesPerSec(entry: OpenRemoteTerminal, now = performance.now()): number {
  const currentSec = Math.floor(now / 1000)
  const minSec = currentSec - OUTPUT_RATE_WINDOW_S + 1
  let total = 0
  for (const slot of entry.outputBuckets) {
    if (slot.sec >= minSec && slot.sec <= currentSec) {
      total += slot.bytes
    }
  }
  return Math.round(total / OUTPUT_RATE_WINDOW_S)
}

export class TerminalRuntime {
  private readonly clipboard: NonNullable<TerminalRuntimeOptions['clipboard']>
  private readonly remotePool = new Map<string, OpenRemoteTerminal>()
  private readonly peerRemote = new WeakMap<TerminalPeer, OpenRemoteTerminal>()
  private readonly retiringPool = new Map<string, Promise<void>>()
  private readonly pendingCopyMode = new WeakMap<TerminalPeer, Promise<void>>()
  private readonly remoteIdleTtlMs: number
  private readonly remoteLimit: number
  private readonly idleSweepTimer: ReturnType<typeof setInterval> | null
  private remotePoolSeq = 0

  constructor(private readonly options: TerminalRuntimeOptions) {
    this.clipboard = options.clipboard ?? { start: (peer, session) => startRelayClipboard(peer, session, options.getSession), stop: stopRelayClipboard, arm: armRelayClipboard }
    this.remoteIdleTtlMs = options.remoteIdleTtlMs ?? readPositiveEnvMs('AGENTBOARD_REMOTE_IDLE_TTL_MS', DEFAULT_REMOTE_IDLE_TTL_MS)
    this.remoteLimit = options.remoteLimit ?? readPositiveEnvMs('AGENTBOARD_REMOTE_POOL_MAX', DEFAULT_REMOTE_POOL_MAX)
    const sweepEvery = Math.min(60_000, Math.max(25, Math.floor(this.remoteIdleTtlMs / 4)))
    this.idleSweepTimer = setInterval(() => this.sweepIdleRemotes(), sweepEvery)
    this.idleSweepTimer.unref?.()
  }

  /** The capability handshake owns transport establishment; PTY starts lazily. */
  open(_peer: TerminalPeer): void {}

  getRemotePoolSize(): number {
    return this.remotePool.size
  }

  async getRemoteDiagnostics(
    sessionId: string,
    opts: {
      probe?: boolean
      canResetHost?: boolean
      canSeeSession?: (session: TerminalSession) => boolean
    } = {},
  ): Promise<TerminalDiagnostics> {
    const now = performance.now()
    const session = this.options.getSession(sessionId)
    if (!session || !session.remote || !session.host) {
      return {
        sessionId,
        remote: false,
        ...(this.options.getServerHealth ? { server: this.options.getServerHealth() } : {}),
        measuredAt: Date.now(),
      }
    }

    const host = session.host
    const entry = this.remotePool.get(sessionId)
    const hostWindows: RemoteWindowDiagnostic[] = []
    let hostOutputBytesPerSec = 0
    for (const candidate of this.remotePool.values()) {
      if (candidate.disposed || candidate.identity.host !== host) continue
      const candidateSession = this.options.getSession(candidate.identity.sessionId)
      if (opts.canSeeSession && (!candidateSession || !opts.canSeeSession(candidateSession))) continue
      const bps = measureOutputBytesPerSec(candidate, now)
      hostOutputBytesPerSec += bps
      hostWindows.push({
        sessionId: candidate.identity.sessionId,
        tmuxWindow: candidate.identity.target,
        subscribers: candidate.subscribers.size,
        outputBytesPerSec: bps,
        lastOutputAgeMs: candidate.lastOutputAt === null ? null : Math.max(0, Math.round(now - candidate.lastOutputAt)),
        idleMs: candidate.idleSince === null ? null : Math.max(0, Math.round(now - candidate.idleSince)),
      })
    }
    hostWindows.sort((a, b) => b.outputBytesPerSec - a.outputBytesPerSec || b.subscribers - a.subscribers)

    const result: TerminalDiagnostics = {
      sessionId,
      remote: true,
      host,
      ptyMultiplex: isRemoteSshMultiplexEnabled('pty'),
      pooled: Boolean(entry && !entry.disposed),
      subscribers: entry && !entry.disposed ? entry.subscribers.size : 0,
      outputBytesPerSec: entry && !entry.disposed ? measureOutputBytesPerSec(entry, now) : 0,
      lastOutputAgeMs: entry && !entry.disposed && entry.lastOutputAt !== null
        ? Math.max(0, Math.round(now - entry.lastOutputAt))
        : null,
      hostPooledCount: hostWindows.length,
      hostOutputBytesPerSec,
      hostWindows,
      canResetHost: opts.canResetHost === true,
      ...(this.options.getServerHealth ? { server: this.options.getServerHealth() } : {}),
      measuredAt: Date.now(),
    }

    if (opts.probe) {
      const probeFn = this.options.probeSsh ?? ((targetHost, channel) => probeRemoteSshChannel(targetHost, channel))
      const hostHealthPromise = this.options.probeHostHealth
        ? this.options.probeHostHealth(host, session.tmuxWindow)
        : Promise.resolve(undefined)
      const [controlProbe, ptyProbe, remoteHost] = await Promise.all([
        probeFn(host, 'control'),
        probeFn(host, 'pty'),
        hostHealthPromise,
      ])
      result.controlProbe = controlProbe
      result.ptyProbe = ptyProbe
      if (remoteHost) result.remoteHost = remoteHost
      const probedAt = Date.now()
      result.probedAt = probedAt
      result.measuredAt = probedAt
    }

    return result
  }

  async reconnectRemote(
    sessionId: string,
    scope: TerminalReconnectScope,
    opts: { initiatorPeer?: TerminalPeer | null } = {},
  ): Promise<{ ok: boolean; affectedSessions: number; controlReset?: boolean; ptyReset?: boolean; error?: string }> {
    const session = this.options.getSession(sessionId)
    if (!session || !session.remote || !session.host) {
      return { ok: false, affectedSessions: 0, error: 'Not a remote session' }
    }

    if (scope === 'window') {
      const entry = this.remotePool.get(sessionId)
      if (!entry || entry.disposed) {
        return { ok: true, affectedSessions: 0 }
      }
      await this.retireRemoteEntry(entry, undefined, {
        retryableNotice: 'Remote terminal reconnecting',
        skipPeer: opts.initiatorPeer ?? null,
      })
      logger.info('remote_terminal_reconnected', { sessionId, host: session.host, scope: 'window' })
      return { ok: true, affectedSessions: 1 }
    }

    const host = session.host
    const hostEntries = Array.from(this.remotePool.values()).filter(
      entry => !entry.disposed && entry.identity.host === host,
    )
    await Promise.allSettled(
      hostEntries.map(entry =>
        this.retireRemoteEntry(entry, undefined, {
          retryableNotice: 'Remote SSH connection reset',
          skipPeer: opts.initiatorPeer ?? null,
        }),
      ),
    )
    const resetFn = this.options.resetHostSsh ??
      ((targetHost, resetOpts) => resetRemoteSshControlMaster(targetHost, undefined, undefined, resetOpts))
    const resetResult = await resetFn(host, { forcePty: true })
    logger.warn('remote_terminal_reconnected', {
      sessionId,
      host,
      scope: 'host',
      affectedSessions: hostEntries.length,
      controlReset: resetResult.controlReset,
      ptyReset: resetResult.ptyReset,
    })
    return {
      ok: true,
      affectedSessions: hostEntries.length,
      controlReset: resetResult.controlReset,
      ptyReset: resetResult.ptyReset,
    }
  }

  handle(peer: TerminalPeer, message: TerminalMessage): boolean {
    if (!COMMANDS.has(message.type)) return false
    if (message.type === 'terminal-attach') {
      const id = message.attachId
      if (id !== undefined && !(typeof id === 'number' && Number.isSafeInteger(id) && id >= 0)) return true
      const sequence = ++peer.data.terminalAttachSeq
      peer.data.attachId = id
      peer.data.inputReady = false
      peer.data.currentSessionId = null
      peer.data.currentTmuxTarget = null
      peer.data.attachedIdentity = null
      this.clipboard.stop(peer)
      void this.attach(peer, message, sequence).catch(error => {
        if (this.current(peer, sequence)) this.error(peer, message.sessionId, error, 'ERR_TMUX_ATTACH_FAILED')
      })
      return true
    }
    if (!matchesAttach(peer, message)) return true
    if (message.type === 'terminal-detach') { this.suspend(peer); return true }
    if (!('sessionId' in message) || typeof message.sessionId !== 'string') return true
    const session = this.options.getSession(message.sessionId)
    if (!this.identityCurrent(peer, message.sessionId) || !session) return true
    if (message.type === 'tmux-check-copy-mode') {
      void (this.options.checkCopyMode ?? checkTerminalCopyMode)(peer, session, () => this.identityCurrent(peer, session.id)).catch(() => {})
      return true
    }
    if (!peer.data.inputReady || peer.data.currentSessionId !== message.sessionId) return true
    if (message.type === 'tmux-cancel-copy-mode') {
      const sequence = peer.data.terminalAttachSeq
      const pending = this.pendingCopyMode.get(peer) ?? Promise.resolve()
      this.trackCopyMode(peer, pending.then(async () => {
        if (this.current(peer, sequence) && this.identityCurrent(peer, session.id)) await (this.options.cancelCopyMode ?? cancelTerminalCopyMode)(peer, session)
      }))
    } else if (message.type === 'terminal-input' && typeof message.data === 'string') {
      this.afterCopyMode(peer, message, () => {
        if (!session.remote) this.clipboard.arm(peer, message.data)
        peer.data.terminal?.write(message.data)
        if (!session.remote && /[\r\n]/.test(message.data)) this.options.onSubmit?.(session.id)
      })
    } else if (message.type === 'terminal-paste' && typeof message.data === 'string') {
      // Paste is not a submit. Preserve bracketed-paste semantics in the proxy.
      const sequence = peer.data.terminalAttachSeq
      const { pasteId } = message
      this.afterCopyMode(peer, message, () => {
        const terminal = peer.data.terminal
        const report = (ok: boolean) => {
          if (typeof pasteId === 'number' && this.current(peer, sequence) && this.identityCurrent(peer, session.id)) {
            sendTerminal(peer, { type: 'terminal-paste-result', sessionId: session.id, pasteId, ok })
          }
        }
        try {
          void Promise.resolve(terminal?.paste(message.data))
            .then((result) => report(Boolean(terminal) && result !== false), () => report(false))
        } catch {
          report(false)
        }
      })
    } else if (message.type === 'terminal-resize' && this.dimensions(message.cols, message.rows)) {
      const remote = this.peerRemote.get(peer)
      if (remote && remote.identity.sessionId === session.id) this.resizeRemote(remote, message)
      else peer.data.terminal?.resize(message.cols, message.rows)
    }
    return true
  }

  private unsubscribeRemote(peer: TerminalPeer): void {
    const remote = this.peerRemote.get(peer)
    if (remote) {
      this.peerRemote.delete(peer)
      remote.subscribers.delete(peer)
      if (remote.subscribers.size === 0 && !remote.disposed) {
        remote.idleSince = performance.now()
      }
    }
    if (peer.data.terminalHost) {
      peer.data.terminal = null
      peer.data.terminalHost = null
    }
  }

  /** Invalidate all in-flight work on this peer without tearing down shared remote SSH channels. */
  suspend(peer: TerminalPeer): void {
    peer.data.terminalAttachSeq++
    peer.data.inputReady = false
    peer.data.currentSessionId = null
    peer.data.currentTmuxTarget = null
    peer.data.attachedIdentity = null
    this.clipboard.stop(peer)
    this.pendingCopyMode.delete(peer)
    if (peer.data.terminalHost || this.peerRemote.has(peer)) {
      this.unsubscribeRemote(peer)
    } else {
      this.releaseSize(peer, peer.data.terminal)
    }
  }

  private releaseSize(peer: TerminalPeer, terminal: ITerminalProxy | null): void {
    void terminal?.setSizeParticipation?.(false).catch(error => {
      logger.warn('terminal_background_size_failed', { connectionId: peer.data.connectionId, error: String(error) })
    })
  }

  private trackCopyMode(peer: TerminalPeer, operation: Promise<void>): void {
    const pending = operation.catch(() => {})
    this.pendingCopyMode.set(peer, pending)
    void pending.then(() => { if (this.pendingCopyMode.get(peer) === pending) this.pendingCopyMode.delete(peer) })
  }

  private afterCopyMode(peer: TerminalPeer, message: TerminalMessage, action: () => void): void {
    const sequence = peer.data.terminalAttachSeq
    const session = 'sessionId' in message ? this.options.getSession(message.sessionId) : undefined
    const run = () => {
      if (!session) return
      if (!this.identityCurrent(peer, session.id)) return
      if (this.current(peer, sequence) && peer.data.inputReady && matchesAttach(peer, message)) action()
    }
    const pending = this.pendingCopyMode.get(peer)
    if (pending) this.trackCopyMode(peer, pending.then(run))
    else run()
  }

  /** Dispose a single peer's private observer; shared remote SSH channels stay warm in the global pool. */
  async dispose(peer: TerminalPeer): Promise<void> {
    this.suspend(peer)
    const local = peer.data.terminal
    peer.data.terminal = null
    peer.data.terminalHost = null
    if (local) {
      await Promise.allSettled([local.dispose()])
    }
  }

  /** Tear down the entire runtime and every shared remote SSH channel (used on service shutdown). */
  async shutdown(): Promise<void> {
    if (this.idleSweepTimer !== null) clearInterval(this.idleSweepTimer)
    const tasks: Promise<void>[] = []
    for (const remote of Array.from(this.remotePool.values())) {
      tasks.push(this.retireRemoteEntry(remote))
    }
    tasks.push(...this.retiringPool.values())
    await Promise.allSettled(tasks)
  }

  sweepIdleRemotes(now = performance.now()): void {
    for (const remote of Array.from(this.remotePool.values())) {
      if (remote.subscribers.size === 0 && remote.idleSince !== null && now - remote.idleSince >= this.remoteIdleTtlMs) {
        void this.retireRemoteEntry(remote)
      }
    }
  }

  private retireRemoteEntry(
    remote: OpenRemoteTerminal,
    notifyReason?: string,
    opts?: { retryableNotice?: string; skipPeer?: TerminalPeer | null },
  ): Promise<void> {
    if (remote.disposed) {
      return this.retiringPool.get(remote.key) ?? Promise.resolve()
    }
    remote.disposed = true
    if (this.remotePool.get(remote.key) === remote) {
      this.remotePool.delete(remote.key)
    }
    remote.screen.acceptsOutput = false
    remote.screen.terminal.dispose()
    for (const subscriber of Array.from(remote.subscribers)) {
      this.peerRemote.delete(subscriber)
      remote.subscribers.delete(subscriber)
      if (subscriber.data.terminal === remote.proxy) {
        subscriber.data.terminal = null
        subscriber.data.terminalHost = null
        this.suspend(subscriber)
        if (subscriber === opts?.skipPeer) continue
        if (notifyReason) {
          this.invalid(subscriber, remote.identity.sessionId, notifyReason)
        } else if (opts?.retryableNotice) {
          this.error(subscriber, remote.identity.sessionId, new TerminalProxyError('ERR_TMUX_ATTACH_FAILED', opts.retryableNotice, true), 'ERR_TMUX_ATTACH_FAILED')
        }
      }
    }
    const task = Promise.resolve(remote.proxy.dispose())
      .catch(() => {})
      .finally(() => {
        if (this.retiringPool.get(remote.key) === task) this.retiringPool.delete(remote.key)
      })
    this.retiringPool.set(remote.key, task)
    return task
  }

  private current(peer: TerminalPeer, sequence: number): boolean {
    return peer.readyState === 1 && peer.data.terminalAttachSeq === sequence
  }

  private identityCurrent(peer: TerminalPeer, sessionId: string): boolean {
    if (!peer.data.attachedIdentity || peer.data.attachedIdentity.sessionId !== sessionId) return false
    const latest = this.options.getSession(sessionId)
    if (matchesTerminalIdentity(peer.data.attachedIdentity, latest) && !(latest?.remote && !config.remoteAllowAttach)) return true
    if (peer.data.attachedIdentity !== null) {
      const staleRemote = this.peerRemote.get(peer)
      this.suspend(peer)
      this.invalid(peer, sessionId, 'TerminalSession changed; attach again')
      if (staleRemote && !matchesTerminalIdentity(staleRemote.identity, latest)) {
        void this.retireRemoteEntry(staleRemote, 'TerminalSession changed; attach again')
      }
    }
    return false
  }

  private dimensions(cols: unknown, rows: unknown): boolean {
    return typeof cols === 'number' && typeof rows === 'number' && Number.isInteger(cols) && Number.isInteger(rows) && cols > 0 && rows > 0 && cols <= 1000 && rows <= 1000
  }

  private makeLocalProxy(peer: TerminalPeer): ITerminalProxy {
    const options: TerminalProxyOptions = {
      connectionId: peer.data.connectionId,
      sessionName: `${config.tmuxSession}-ws-${peer.data.connectionId}`,
      baseSession: config.tmuxSession,
      monitorTargets: config.terminalMonitorTargets,
      initialSizeParticipation: false,
      onGroupedSessionCreated: this.options.onGroupedSessionCreated,
      onData: data => {
        if (peer.data.terminal !== terminal || !peer.data.currentSessionId) return
        if (!this.identityCurrent(peer, peer.data.currentSessionId)) return
        sendTerminal(peer, { type: 'terminal-output', sessionId: peer.data.currentSessionId, data })
      },
      onExit: () => {
        if (peer.data.terminal !== terminal) return
        const sessionId = peer.data.currentSessionId
        this.suspend(peer)
        this.forgetLocalProxy(peer, terminal)
        void terminal.dispose().catch(() => {})
        this.error(peer, sessionId, new Error('tmux client exited'), 'ERR_TMUX_ATTACH_FAILED')
      },
    }
    const terminal = this.options.createProxy?.(options) ?? createTerminalProxy(options)
    return terminal
  }

  private makeRemoteProxy(
    session: TerminalSession,
    screen: RemoteScreen,
    getEntry: () => OpenRemoteTerminal | undefined,
  ): ITerminalProxy {
    const host = session.host!
    const seq = ++this.remotePoolSeq
    const sessionName = sshPoolSessionName(config.tmuxSession, session.id, seq)
    const options: TerminalProxyOptions = {
      connectionId: sessionName,
      sessionName,
      baseSession: '',
      monitorTargets: config.terminalMonitorTargets,
      // Participate in window sizing natively via PTY SIGWINCH so warm attaches
      // never spawn remote `tmux refresh-client -f` SSH commands.
      initialSizeParticipation: true,
      onGroupedSessionCreated: this.options.onGroupedSessionCreated,
      host,
      sshOptions: remoteSshOptions(host, undefined, 'pty'),
      controlSshOptions: remoteSshOptions(host, undefined, 'control'),
      commandTimeoutMs: config.remoteTimeoutMs,
      isolateRemoteWindow: true,
      onData: data => {
        const entry = getEntry()
        if (!entry || entry.disposed || !screen.acceptsOutput) return
        recordOutputBytes(entry, Buffer.byteLength(data))
        screen.terminal.write(data, () => {
          if (entry.disposed) return
          for (const subscriber of Array.from(entry.subscribers)) {
            if (subscriber.data.terminal !== terminal || subscriber.data.currentSessionId !== entry.identity.sessionId) continue
            if (!this.identityCurrent(subscriber, entry.identity.sessionId)) continue
            sendTerminal(subscriber, { type: 'terminal-output', sessionId: entry.identity.sessionId, data })
          }
        })
      },
      onExit: () => {
        const entry = getEntry()
        if (!entry || entry.disposed) return
        const activeSubscribers = [...entry.subscribers].filter(sub => sub.data.terminal === terminal)
        void this.retireRemoteEntry(entry)
        for (const subscriber of activeSubscribers) {
          this.error(subscriber, entry.identity.sessionId, new Error('SSH tmux client exited'), 'ERR_TMUX_ATTACH_FAILED')
        }
      },
    }
    const terminal = this.options.createProxy?.(options) ?? new SshTerminalProxy(options)
    return terminal
  }

  private forgetLocalProxy(peer: TerminalPeer, terminal: ITerminalProxy): void {
    if (peer.data.terminal === terminal) {
      peer.data.terminal = null
      peer.data.terminalHost = null
    }
  }

  /** Retire pooled channels whose remote windows disappeared or changed identity. */
  reconcileSessions(peer?: TerminalPeer): void {
    for (const remote of Array.from(this.remotePool.values())) {
      const latest = this.options.getSession(remote.identity.sessionId)
      if (matchesTerminalIdentity(remote.identity, latest) && !(latest?.remote && !config.remoteAllowAttach)) continue
      void this.retireRemoteEntry(remote, 'TerminalSession changed; attach again')
    }
    if (peer?.data.attachedIdentity && !peer.data.attachedIdentity.remote) {
      this.identityCurrent(peer, peer.data.attachedIdentity.sessionId)
    }
  }

  private async openRemoteTerminal(session: TerminalSession, remote: OpenRemoteTerminal): Promise<void> {
    const { proxy, identity } = remote
    const ownsTerminal = () => !remote.disposed && this.remotePool.get(session.id) === remote
    if (!ownsTerminal()) return
    if (session.boardGrantId) {
      const live = await runTerminalTmux(['display-message', '-p', '-t', identity.target, TMUX_CLOSE_FORMAT], session.host)
      const current = live.exitCode === 0 && parseTmuxCloseTarget(live.stdout, identity.target)
      if (!current || current.sessionIdentity !== session.remoteTmuxIdentity) {
        throw new TerminalProxyError('ERR_INVALID_WINDOW', 'Remote tmux session changed; refresh and attach again', false)
      }
      if (!ownsTerminal()) return
    }
    await proxy.start()
    if (!ownsTerminal()) return
    const capture = this.options.capture ?? captureTerminalScreen
    const history = await capture(identity.target, session.host)
    if (!ownsTerminal()) return
    if (!matchesTerminalIdentity(identity, this.options.getSession(session.id))) {
      throw new TerminalProxyError('ERR_INVALID_WINDOW', 'TerminalSession changed while attaching', false)
    }
    const switched = await proxy.switchTo(identity.target, () => {
      if (!ownsTerminal()) return
      remote.screen.terminal.reset()
      if (history) remote.screen.terminal.write(history)
      remote.screen.acceptsOutput = true
    })
    if (!switched && ownsTerminal()) {
      throw new TerminalProxyError('ERR_TMUX_SWITCH_FAILED', 'Could not open SSH terminal', true)
    }
  }

  private async attachRemote(
    peer: TerminalPeer,
    session: TerminalSession,
    message: Extract<ClientMessage, { type: 'terminal-attach' }>,
    sequence: number,
    started: number,
  ): Promise<void> {
    if (peer.data.terminalHost || this.peerRemote.has(peer)) {
      this.unsubscribeRemote(peer)
    } else if (peer.data.terminal) {
      const local = peer.data.terminal
      peer.data.terminal = null
      await local.dispose()
      if (!this.current(peer, sequence)) return
    }

    this.sweepIdleRemotes()

    const inflightRetire = this.retiringPool.get(session.id)
    if (inflightRetire) {
      await inflightRetire
      if (!this.current(peer, sequence)) return
    }

    let remote = this.remotePool.get(session.id)
    if (remote && (remote.disposed || !matchesTerminalIdentity(remote.identity, session))) {
      await this.retireRemoteEntry(remote)
      if (!this.current(peer, sequence)) return
      remote = this.remotePool.get(session.id)
    }

    if (!remote && this.remoteLimit > 0 && this.remotePool.size >= this.remoteLimit) {
      const oldestIdle = [...this.remotePool.values()]
        .filter(entry => entry.subscribers.size === 0)
        .sort((a, b) => (a.idleSince ?? 0) - (b.idleSince ?? 0))[0]
      if (oldestIdle) {
        await this.retireRemoteEntry(oldestIdle)
        if (!this.current(peer, sequence)) return
        remote = this.remotePool.get(session.id)
      }
    }

    const reused = remote?.screen.acceptsOutput === true && remote.proxy.isReady()
    if (!remote) {
      const terminal = new HeadlessTerminal({ allowProposedApi: true, scrollback: REMOTE_HEADLESS_SCROLLBACK, logLevel: 'off' })
      const screen: RemoteScreen = { terminal, serializer: new SerializeAddon(), acceptsOutput: false }
      terminal.loadAddon(screen.serializer)
      let opened!: OpenRemoteTerminal
      const proxy = this.makeRemoteProxy(session, screen, () => opened)
      const startup: Promise<void> = Promise.resolve().then(() => this.openRemoteTerminal(session, opened)).catch(error => {
        void this.retireRemoteEntry(opened)
        throw error
      })
      opened = {
        key: session.id,
        identity: terminalIdentity(session),
        proxy,
        screen,
        started: startup,
        subscribers: new Set(),
        idleSince: performance.now(),
        lastOutputAt: null,
        outputBuckets: createOutputBuckets(),
        disposed: false,
      }
      this.remotePool.set(session.id, opened)
      if (this.dimensions(message.cols, message.rows)) {
        terminal.resize(message.cols!, message.rows!)
        proxy.resize(message.cols!, message.rows!)
      }
      // A newer switch can supersede this waiter while cold start finishes for the pool.
      void opened.started.catch(() => {})
      remote = opened
    } else {
      // Refresh LRU order in the pool
      this.remotePool.delete(session.id)
      this.remotePool.set(session.id, remote)
    }

    await remote.started
    if (!this.current(peer, sequence) || remote.disposed || this.remotePool.get(session.id) !== remote) return

    // Resize via local PTY master fd (native SSH window-change / SIGWINCH, 0 SSH subprocesses).
    this.resizeRemote(remote, message)

    // Queue the snapshot behind already received PTY writes. Subsequent writes
    // publish only after parsing, so they follow the snapshot on the wire.
    remote.screen.terminal.write('', () => {
      if (!this.current(peer, sequence) || remote.disposed || this.remotePool.get(session.id) !== remote) return
      if (!matchesTerminalIdentity(remote.identity, this.options.getSession(session.id))) {
        this.reconcileSessions(peer)
        return
      }
      peer.data.terminal = remote.proxy
      peer.data.terminalHost = session.host ?? null
      this.peerRemote.set(peer, remote)
      remote.subscribers.add(peer)
      remote.idleSince = null
      this.bind(peer, remote.identity, remote.identity.target, remote.screen.serializer.serialize({ scrollback: 0 }))
      this.ready(peer, session, started, reused)
    })
  }

  private resizeRemote(remote: OpenRemoteTerminal, { cols, rows }: { cols?: number; rows?: number }): void {
    if (!this.dimensions(cols, rows)) return
    const { terminal } = remote.screen
    if (terminal.cols === cols && terminal.rows === rows) return
    terminal.resize(cols!, rows!)
    remote.proxy.resize(cols!, rows!)
  }

  private async attach(peer: TerminalPeer, message: Extract<ClientMessage, { type: 'terminal-attach' }>, sequence: number): Promise<void> {
    const { sessionId, tmuxTarget, cols, rows } = message
    if (!this.current(peer, sequence)) return
    if (!isValidSessionId(sessionId)) { this.invalid(peer, sessionId, 'Invalid session id'); return }
    const found = this.options.getSession(sessionId)
    if (!found) { this.invalid(peer, sessionId, 'TerminalSession not found'); return }
    // Copy the catalog record before yielding: callers may replace or mutate it.
    const session = { ...found }
    const identity = terminalIdentity(session)
    if (session.remote && !config.remoteAllowAttach) { this.invalid(peer, sessionId, 'Remote session is read-only'); return }
    const target = tmuxTarget ?? session.tmuxWindow
    if (!isValidTmuxTarget(target)) { this.invalid(peer, sessionId, 'Invalid tmux target'); return }
    if (target !== session.tmuxWindow) { this.invalid(peer, sessionId, 'TerminalSession target changed'); return }
    const started = performance.now()
    if (session.remote && session.host) {
      await this.attachRemote(peer, session, message, sequence, started)
      return
    }
    if (peer.data.terminalHost || this.peerRemote.has(peer)) {
      this.unsubscribeRemote(peer)
    }
    const local = peer.data.terminal ?? this.makeLocalProxy(peer)
    peer.data.terminal = local
    const terminal = await startOwnedTerminal(local, {
      owns: () => peer.data.terminal === local,
      current: () => this.current(peer, sequence),
      release: () => this.forgetLocalProxy(peer, local),
    })
    if (!terminal || !this.current(peer, sequence)) return
    if (this.dimensions(cols, rows)) terminal.resize(cols!, rows!)
    await terminal.setSizeParticipation?.(true)
    if (!this.current(peer, sequence)) return
    const effectiveTarget = terminal.ensureEffectiveTarget(target)
    const capture = this.options.capture ?? captureTerminalScreen
    const history = await capture(effectiveTarget)
    if (!this.current(peer, sequence)) return
    // Every resume and switch verifies physical target identity. A retained
    // proxy can have completed an obsolete switch after its owner disconnected.
    const switched = await terminal.switchTo(target, () => {
      if (!this.current(peer, sequence) || !matchesTerminalIdentity(identity, this.options.getSession(sessionId))) return
      this.bind(peer, identity, effectiveTarget, history)
    })
    if (!this.current(peer, sequence)) return
    if (!switched) {
      this.error(peer, sessionId, new Error('Terminal switch was superseded'), 'ERR_TMUX_SWITCH_FAILED')
      return
    }
    // The catalog could have removed the pane while asynchronous verification
    // ran. Refuse readiness; the next attach must resolve a current session.
    const latest = this.options.getSession(sessionId)
    if (!matchesTerminalIdentity(identity, latest)) {
      this.suspend(peer)
      this.invalid(peer, sessionId, 'TerminalSession changed while attaching')
      return
    }
    this.bind(peer, identity, effectiveTarget, null)
    this.ready(peer, session, started, false)
  }

  private bind(peer: TerminalPeer, identity: TerminalIdentity, target: string, screen: string | null): void {
    peer.data.currentSessionId = identity.sessionId
    peer.data.currentTmuxTarget = target
    peer.data.attachedIdentity = identity
    if (!screen) return
    for (let offset = 0; offset < screen.length; offset += 12_000) {
      sendTerminal(peer, { type: 'terminal-output', sessionId: identity.sessionId, data: screen.slice(offset, offset + 12_000) })
    }
  }

  private ready(peer: TerminalPeer, session: TerminalSession, started: number, reused: boolean): void {
    peer.data.inputReady = true
    this.clipboard.start(peer, session)
    sendTerminal(peer, { type: 'terminal-ready', sessionId: session.id })
    logger.info('terminal_attach_profile', {
      sessionId: session.id, target: session.tmuxWindow, effectiveTarget: peer.data.currentTmuxTarget,
      totalMs: Math.round(performance.now() - started), connectionId: peer.data.connectionId, relay: true, reused,
    })
  }

  private invalid(peer: TerminalPeer, sessionId: string, message: string): void {
    this.error(peer, sessionId, new TerminalProxyError('ERR_INVALID_WINDOW', message, false), 'ERR_INVALID_WINDOW')
  }

  private error(peer: TerminalPeer, sessionId: string | null, error: unknown, fallback: TerminalErrorCode): void {
    peer.data.inputReady = false
    sendTerminal(peer, {
      type: 'terminal-error', sessionId,
      code: error instanceof TerminalProxyError ? error.code : fallback,
      message: error instanceof Error ? error.message : 'Terminal operation failed',
      retryable: error instanceof TerminalProxyError ? error.retryable : true,
    })
  }
}
