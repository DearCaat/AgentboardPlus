import { codexFooterSessionId, codexFooterShortId } from './codexStatus'
import { inferAgentType, normalizePaneStartCommand } from './agentDetection'
import { config } from './config'
import { resolveExternalDisplayName } from './displayName'
import { remoteTmuxIdentity } from './tmuxClose'
import { applyRemoteHarnessMetadata, remoteHarnessProbeCommand } from './remoteHarnessMetadata'
import { logger } from './logger'
import { shellQuote } from './shellQuote'
import { remoteSshOptions, resetRemoteSshControlMaster, splitSshOptions } from './sshOptions'
import {
  buildTmuxFormat,
  splitTmuxFields,
  splitTmuxLines,
} from './tmuxFormat'
import {
  inferSessionStatus,
  type PaneCacheState,
  type PaneSnapshot,
} from './statusInference'
import type { HostStatus, Session } from '../shared/types'

/**
 * Replace characters that are not safe for use in session IDs.
 * Only allows alphanumeric, underscore, dot, colon, at-sign, and hyphen.
 */
function sanitizeForId(s: string): string {
  return s.replace(/[^A-Za-z0-9_.:@-]/g, '_')
}

const TMUX_LIST_FORMAT = buildTmuxFormat([
  '#{session_name}',
  '#{window_index}',
  '#{window_id}',
  '#{window_name}',
  '#{pane_current_path}',
  '#{window_activity}',
  '#{window_creation_time}',
  '#{pane_start_command}',
  '#{session_id}',
  '#{pid}',
  '#{session_created}',
  '#{pane_current_command}',
  '#{pane_pid}',
  '#{session_attached}',
])
const PANE_DIMENSIONS_FORMAT = buildTmuxFormat([
  '#{pane_width}',
  '#{pane_height}',
])

// Cache of remote pane content for change detection (mirrors paneContentCache in SessionManager)
const remoteContentCache = new Map<string, PaneCacheState>()

interface RemoteHostCatalog {
  sessions: Session[]
  updatedAt: number
}

interface RemoteHostSnapshot extends RemoteHostCatalog {
  host: string
  ok: boolean
  error?: string
  sshError?: boolean
  captureFailed?: boolean
  detachedWsSessions?: Set<string>
}

const RECENT_FAILURE_WINDOW_MS = 10 * 60_000

interface RemoteHostState {
  latest?: RemoteHostSnapshot
  lastSuccessful?: RemoteHostCatalog
  consecutiveSshErrors?: number
  consecutiveFailures?: number
  recentFailureTimestamps?: number[]
  lastError?: string
  lastErrorAt?: number
  detachedWsSessions?: Set<string>
}

export interface RemoteSessionPollerOptions {
  hosts: string[]
  pollIntervalMs: number
  timeoutMs: number
  staleAfterMs: number
  sshOptions?: string
  tmuxSessionPrefix: string
  discoverPrefixes: string[]
  sshResetThreshold?: number
  orphanMinAgeSeconds?: number
  onUpdate?: (hosts: HostStatus[]) => void
  loadSnapshot?: (host: string) => RemoteHostCatalog | undefined
  saveSnapshot?: (host: string, snapshot: RemoteHostCatalog) => void
  boundCodexId?: (session: Session) => string | undefined
}

export class RemoteSessionPoller {
  private readonly hosts: string[]
  private readonly pollIntervalMs: number
  private readonly timeoutMs: number
  private readonly staleAfterMs: number
  private readonly sshOptions: string[]
  private readonly tmuxSessionPrefix: string
  private readonly discoverPrefixes: string[]
  private readonly sshResetThreshold: number
  private readonly orphanMinAgeSeconds: number
  private readonly onUpdate?: (hosts: HostStatus[]) => void
  private readonly saveSnapshot?: RemoteSessionPollerOptions['saveSnapshot']
  private readonly boundCodexId: RemoteSessionPollerOptions['boundCodexId']
  private timer: Timer | null = null
  private inFlight = false
  private lastStatusSnapshot = ''
  private hostStates = new Map<string, RemoteHostState>()

  constructor(options: RemoteSessionPollerOptions) {
    this.hosts = options.hosts
    this.pollIntervalMs = options.pollIntervalMs
    this.timeoutMs = options.timeoutMs
    this.staleAfterMs = options.staleAfterMs
    this.sshOptions = splitSshOptions(options.sshOptions ?? '')
    this.tmuxSessionPrefix = options.tmuxSessionPrefix
    this.discoverPrefixes = options.discoverPrefixes
    this.sshResetThreshold = options.sshResetThreshold ?? 2
    this.orphanMinAgeSeconds = options.orphanMinAgeSeconds ?? 15
    this.onUpdate = options.onUpdate
    this.saveSnapshot = options.saveSnapshot
    this.boundCodexId = options.boundCodexId
    for (const host of this.hosts) {
      const lastSuccessful = options.loadSnapshot?.(host)
      if (lastSuccessful) this.hostStates.set(host, { lastSuccessful })
    }
  }

  start(): void {
    if (this.timer || this.hosts.length === 0) {
      return
    }
    void this.poll()
    this.timer = setInterval(() => {
      void this.poll()
    }, this.pollIntervalMs)
  }

  hostAdded(host: string): void {
    if (!this.timer) {
      this.start()
    } else {
      void this.pollOne(host)
    }
  }

  private async pollOne(host: string): Promise<void> {
    try {
      const prev = this.hostStates.get(host)
      const snapshot = await pollHost(
        host,
        remoteSshOptions(host, this.sshOptions, 'control'),
        this.timeoutMs,
        this.tmuxSessionPrefix,
        this.discoverPrefixes,
        this.boundCodexId,
        prev?.lastSuccessful?.sessions,
        prev?.detachedWsSessions,
        this.orphanMinAgeSeconds,
      )
      await this.recordSnapshotAndHeal(snapshot)
      this.onUpdate?.(this.getHostStatuses())
    } catch {
      // The scheduled poll reports the host state on its next pass.
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  getSessions(): Session[] {
    const sessions: Session[] = []
    for (const { lastSuccessful } of this.hostStates.values()) {
      if (lastSuccessful) sessions.push(...lastSuccessful.sessions)
    }
    return sessions
  }

  getHostStatus(host: string): HostStatus {
    const state = this.hostStates.get(host)
    const snapshot = state?.latest
    if (!snapshot) {
      return {
        host,
        ok: false,
        lastUpdated: new Date(state?.lastSuccessful?.updatedAt ?? 0).toISOString(),
      }
    }
    const now = Date.now()
    const stale = now - snapshot.updatedAt > this.staleAfterMs
    const ok = snapshot.ok && !stale
    const cutoff = now - RECENT_FAILURE_WINDOW_MS
    const recentFailures = (state.recentFailureTimestamps ?? []).filter((ts) => ts >= cutoff).length
    const consecutiveFailures = state.consecutiveFailures ?? 0
    return {
      host,
      ok,
      lastUpdated: new Date(snapshot.updatedAt).toISOString(),
      error: ok ? undefined : snapshot.error ?? (stale ? 'stale' : undefined),
      ...(consecutiveFailures > 0 ? { consecutiveFailures } : {}),
      ...(recentFailures > 0 ? { recentFailures } : {}),
      ...(recentFailures > 0 && state.lastError ? { lastError: state.lastError } : {}),
      ...(recentFailures > 0 && state.lastErrorAt ? { lastErrorAt: new Date(state.lastErrorAt).toISOString() } : {}),
    }
  }

  getHostStatuses(): HostStatus[] {
    return this.hosts.map((host) => this.getHostStatus(host))
  }

  getLastSuccessfulPollAt(host: string): number {
    return this.hostStates.get(host)?.lastSuccessful?.updatedAt ?? 0
  }

  private async recordSnapshotAndHeal(snapshot: RemoteHostSnapshot): Promise<void> {
    const previous = this.hostStates.get(snapshot.host)
    if (previous?.latest && previous.latest.updatedAt > snapshot.updatedAt) return
    if (snapshot.ok && previous?.lastSuccessful) {
      const previousById = new Map(previous.lastSuccessful.sessions.map(session => [session.id, session]))
      for (const session of snapshot.sessions) {
        const last = previousById.get(session.id)
        if (!last || last.remoteTmuxIdentity !== session.remoteTmuxIdentity || last.createdAt !== session.createdAt) {
          continue
        }
        if (snapshot.captureFailed) {
          if (!session.agentType && last.agentType) session.agentType = last.agentType
          if (!session.agentSessionId && last.agentSessionId) session.agentSessionId = last.agentSessionId
          if (!session.liveAgentSessionId && last.liveAgentSessionId) session.liveAgentSessionId = last.liveAgentSessionId
          if (!session.codexFooterSessionId && last.codexFooterSessionId) session.codexFooterSessionId = last.codexFooterSessionId
          if (!session.codexFooterShortId && last.codexFooterShortId) session.codexFooterShortId = last.codexFooterShortId
          if (!session.codexIdentityPane && last.codexIdentityPane) session.codexIdentityPane = last.codexIdentityPane
          if (!session.harnessLaunchFlags && last.harnessLaunchFlags) session.harnessLaunchFlags = last.harnessLaunchFlags
          if (!session.lastResponseAt && last.lastResponseAt &&
              (!session.agentSessionId || last.agentSessionId === session.agentSessionId)) {
            session.lastResponseAt = last.lastResponseAt
          }
          continue
        }
        if (!session.lastResponseAt && session.agentSessionId && last.agentSessionId === session.agentSessionId) {
          session.lastResponseAt = last.lastResponseAt
        }
      }
    }

    let consecutiveSshErrors = 0
    let shouldHeal = false
    if (!snapshot.ok && snapshot.sshError) {
      consecutiveSshErrors = (previous?.consecutiveSshErrors ?? 0) + 1
      if (consecutiveSshErrors >= this.sshResetThreshold) {
        consecutiveSshErrors = 0
        shouldHeal = true
      }
    }

    const cutoff = snapshot.updatedAt - RECENT_FAILURE_WINDOW_MS
    const recentFailureTimestamps = (previous?.recentFailureTimestamps ?? []).filter((ts) => ts >= cutoff)
    let consecutiveFailures = 0
    let lastError = recentFailureTimestamps.length > 0 ? previous?.lastError : undefined
    let lastErrorAt = recentFailureTimestamps.length > 0 ? previous?.lastErrorAt : undefined
    if (!snapshot.ok) {
      consecutiveFailures = (previous?.consecutiveFailures ?? 0) + 1
      recentFailureTimestamps.push(snapshot.updatedAt)
      lastError = snapshot.error ?? previous?.lastError ?? 'Poll failed'
      lastErrorAt = snapshot.updatedAt
    }

    this.hostStates.set(snapshot.host, {
      latest: snapshot,
      lastSuccessful: snapshot.ok ? snapshot : previous?.lastSuccessful,
      consecutiveSshErrors,
      consecutiveFailures,
      recentFailureTimestamps,
      lastError,
      lastErrorAt,
      detachedWsSessions: snapshot.ok ? snapshot.detachedWsSessions : previous?.detachedWsSessions,
    })
    if (snapshot.ok) this.saveCatalog(snapshot.host, snapshot, previous?.lastSuccessful)
    if (shouldHeal) {
      await resetRemoteSshControlMaster(snapshot.host, this.sshOptions)
    }
  }

  private saveCatalog(host: string, catalog: RemoteHostCatalog, previous: RemoteHostCatalog | undefined): void {
    if (!this.saveSnapshot || JSON.stringify(catalog.sessions) === JSON.stringify(previous?.sessions)) return
    try {
      this.saveSnapshot(host, { sessions: catalog.sessions, updatedAt: catalog.updatedAt })
    } catch (error) {
      logger.warn('remote_snapshot_save_failed', { host, error: String(error) })
    }
  }

  private async poll(): Promise<void> {
    if (this.inFlight) {
      return
    }
    this.inFlight = true
    try {
      const results = await Promise.allSettled(
        this.hosts.map((host) => {
          const prev = this.hostStates.get(host)
          return pollHost(
            host,
            remoteSshOptions(host, this.sshOptions, 'control'),
            this.timeoutMs,
            this.tmuxSessionPrefix,
            this.discoverPrefixes,
            this.boundCodexId,
            prev?.lastSuccessful?.sessions,
            prev?.detachedWsSessions,
            this.orphanMinAgeSeconds,
          )
        })
      )

      for (let index = 0; index < results.length; index++) {
        const host = this.hosts[index]
        const result = results[index]
        if (!host || !result) continue
        if (result.status === 'fulfilled') {
          await this.recordSnapshotAndHeal(result.value)
        } else {
          await this.recordSnapshotAndHeal({
            host,
            sessions: [],
            ok: false,
            sshError: true,
            error: result.reason instanceof Error ? result.reason.message : String(result.reason),
            updatedAt: Date.now(),
          })
        }
      }

      // Clean up stale remote content cache entries
      cleanupRemoteContentCache(this.getSessions())

      const statuses = this.getHostStatuses()
      const nextSnapshot = JSON.stringify(statuses)
      if (nextSnapshot !== this.lastStatusSnapshot) {
        this.lastStatusSnapshot = nextSnapshot
        this.onUpdate?.(statuses)
      }
    } finally {
      this.inFlight = false
    }
  }
}

/**
 * Identify detached (`#{session_attached} == 0`) internal `*-ws-*` temporary view
 * sessions on a remote host. Never matches user sessions outside `${tmuxSessionPrefix}-ws-*`.
 */
function findOrphanWsSessions(
  output: string,
  tmuxSessionPrefix: string,
  previouslyDetached: ReadonlySet<string> = new Set(),
  nowSeconds = Math.floor(Date.now() / 1000),
  minAgeSeconds = 15,
): { orphans: string[]; detached: Set<string> } {
  const prefix = tmuxSessionPrefix.trim()
  if (!prefix) return { orphans: [], detached: new Set() }
  const wsPrefix = `${prefix}-ws-`
  const detached = new Set<string>()
  const orphans = new Set<string>()

  for (const line of splitTmuxLines(output)) {
    const parts = splitTmuxFields(line, 14)
    if (!parts) continue
    const sessionName = parts[0]?.trim() ?? ''
    const sessionCreatedRaw = parts[10]?.trim() ?? ''
    const sessionAttached = parts[13]?.trim() ?? ''

    if (!sessionName.startsWith(wsPrefix) || sessionName.length <= wsPrefix.length) continue
    if (!/^[A-Za-z0-9_.-]+$/.test(sessionName)) continue
    if (sessionAttached !== '0') continue

    detached.add(sessionName)
    const createdSec = Number.parseInt(sessionCreatedRaw, 10)
    const oldEnough = Number.isFinite(createdSec) && createdSec > 0 && nowSeconds - createdSec >= minAgeSeconds
    if (oldEnough || previouslyDetached.has(sessionName)) {
      orphans.add(sessionName)
    }
  }

  return { orphans: [...orphans], detached }
}

/**
 * Build a safe remote shell command to reap detached `${tmuxSessionPrefix}-ws-*`
 * view sessions using exact tmux session matching (`=name:` for display-message
 * target-pane resolution across tmux 3.2a-3.8, `=name` for kill-session) and an
 * atomic `#{session_attached} = 0` re-check right before killing. Echoes only
 * the session names that were actually killed.
 */
function buildReapOrphanWsCommand(orphans: string[], tmuxSessionPrefix: string): string {
  const prefix = tmuxSessionPrefix.trim()
  if (!prefix || orphans.length === 0) return ''
  const wsPrefix = `${prefix}-ws-`
  const clauses: string[] = []
  for (const name of orphans) {
    if (!name.startsWith(wsPrefix) || name.length <= wsPrefix.length || !/^[A-Za-z0-9_.-]+$/.test(name)) continue
    const paneTarget = shellQuote(`=${name}:`)
    const sessionTarget = shellQuote(`=${name}`)
    clauses.push(
      `{ [ "$(tmux -u display-message -p -t ${paneTarget} '#{session_attached}' 2>/dev/null)" = "0" ] && tmux -u kill-session -t ${sessionTarget} 2>/dev/null && printf '%s\\n' ${shellQuote(name)}; } || true;`
    )
  }
  return clauses.join(' ')
}

async function reapOrphanWsSessions(
  host: string,
  sshOptions: string[],
  timeoutMs: number,
  tmuxSessionPrefix: string,
  orphans: string[],
): Promise<string[]> {
  const cmd = buildReapOrphanWsCommand(orphans, tmuxSessionPrefix)
  if (!cmd) return []
  const allowed = new Set(orphans)
  try {
    const proc = Bun.spawn(['ssh', ...sshOptions, host, cmd], {
      stdout: 'pipe',
      stderr: 'ignore',
      env: { ...process.env },
    })
    const timer = setTimeout(() => {
      try { proc.kill?.() } catch { /* ignore */ }
    }, timeoutMs)
    try {
      const [exitCode, stdout] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
      ])
      if (exitCode === 0) {
        const reaped = stdout.split('\n').map((line) => line.trim()).filter((name) => allowed.has(name))
        if (reaped.length > 0) {
          logger.info('remote_orphan_ws_sessions_reaped', { host, count: reaped.length, sessions: reaped })
        }
        return reaped
      }
      return []
    } finally {
      clearTimeout(timer)
    }
  } catch (error) {
    logger.warn('remote_orphan_ws_reap_failed', { host, error: String(error) })
    return []
  }
}

/**
 * Build a single shell command that captures pane dimensions + content
 * for all sessions, separated by a known marker.
 */
function buildBatchCaptureCommand(sessions: Session[], separator: string): string {
  if (sessions.length === 0) return ''
  return sessions
    .map((s) => {
      const target = shellQuote(s.tmuxWindow)
      // Group dims + capture; suppress stderr so failures produce empty segments
      return (
        `{ tmux -u display-message -t ${target} -p ${shellQuote(PANE_DIMENSIONS_FORMAT)}` +
        ` && tmux -u capture-pane -t ${target} -p -J; } 2>/dev/null; echo ${shellQuote(separator)};`
      )
    })
    .join(' ')
}

/**
 * Parse the batched SSH capture output into per-session pane snapshots.
 * Each segment between separators contains: first line = "WIDTH HEIGHT", rest = pane content.
 */
function parseBatchCaptureOutput(
  output: string,
  sessions: Session[],
  separator: string
): Map<string, PaneSnapshot> {
  const result = new Map<string, PaneSnapshot>()
  const segments = output.split(separator)

  for (let i = 0; i < sessions.length && i < segments.length; i++) {
    const segment = segments[i]!.trim()
    if (!segment) continue

    const lines = segment.split('\n')
    const dimsLine = lines[0]?.trim()
    if (!dimsLine) continue

    const dimsParts = splitTmuxFields(dimsLine, 2)
    if (!dimsParts) continue

    const width = Number.parseInt(dimsParts[0] ?? '', 10) || 80
    const height = Number.parseInt(dimsParts[1] ?? '', 10) || 24

    // Rest is pane content — strip trailing empty lines, take last 30 (matches local behavior)
    const contentLines = lines.slice(1)
    while (
      contentLines.length > 0 &&
      contentLines[contentLines.length - 1]!.trim() === ''
    ) {
      contentLines.pop()
    }
    const content = contentLines.slice(-30).join('\n')

    result.set(sessions[i]!.id, { content, width, height })
  }

  return result
}

/**
 * Enrich sessions with inferred status from captured pane content.
 * Maintains remoteContentCache for change detection across poll cycles.
 */
function enrichSessionsWithStatus(
  sessions: Session[],
  captures: Map<string, PaneSnapshot>,
  now: number,
  workingGracePeriodMs: number
): void {
  for (const session of sessions) {
    const pane = captures.get(session.id)
    if (!pane) continue

    const prev = remoteContentCache.get(session.id)
    const result = inferSessionStatus({
      prev,
      next: pane,
      now,
      workingGracePeriodMs,
    })

    session.status = result.status
    remoteContentCache.set(session.id, result.nextCache)
  }
}

/** Remove cache entries for sessions that no longer exist. */
function cleanupRemoteContentCache(activeSessions: Session[]): void {
  const activeIds = new Set(activeSessions.map((s) => s.id))
  for (const key of remoteContentCache.keys()) {
    if (!activeIds.has(key)) {
      remoteContentCache.delete(key)
    }
  }
}

/**
 * Capture pane content for all sessions on a host via a single batched SSH call,
 * then enrich each session's status via inferSessionStatus.
 */
async function captureRemotePaneStatus(
  sessions: Session[],
  paneKeys: Map<string, string>,
  host: string,
  sshOptions: string[],
  timeoutMs: number,
  codexIds: Record<string, string>,
  agyIds: Record<string, string> = {},
  codexPrefixes: Record<string, string> = {},
): Promise<boolean> {
  const separator = crypto.randomUUID()
  let cmd = buildBatchCaptureCommand(sessions, separator)
  if (!cmd) return true
  const probeMarker = separator + ':harness'
  const probeKeys = sessions.flatMap(session => {
    const key = paneKeys.get(session.id)
    return key && (session.agentType !== 'codex' || codexIds[key] || codexPrefixes[key]) ? [key] : []
  })
  if (probeKeys.length) cmd += ' ' + remoteHarnessProbeCommand(probeMarker, probeKeys, codexIds, agyIds, codexPrefixes)

  const args = ['ssh', ...sshOptions, host, cmd]
  const proc = Bun.spawn(args, { stdout: 'pipe', stderr: 'pipe', env: { ...process.env } })

  const timeout = setTimeout(() => {
    try {
      proc.kill?.()
    } catch {
      // ignore
    }
  }, timeoutMs)

  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])

  clearTimeout(timeout)

  // Don't fail the whole poll if capture fails — sessions keep 'unknown' status
  if (exitCode !== 0) {
    logger.warn('remote_pane_capture_failed', {
      host,
      exitCode,
      stderr: stderr.slice(0, 500),
    })
    return false
  }

  const probeIndex = stdout.lastIndexOf(probeMarker + '\n')
  if (probeIndex >= 0) {
    applyRemoteHarnessMetadata(sessions, paneKeys, stdout.slice(probeIndex + probeMarker.length + 1), codexIds)
  }
  const screen = probeIndex >= 0 ? stdout.slice(0, probeIndex) : stdout
  const captures = parseBatchCaptureOutput(screen, sessions, separator)
  const visibleIds: Record<string, string> = {}
  const visiblePrefixes: Record<string, string> = {}
  const segments = screen.split(separator)
  for (const [index, session] of sessions.entries()) {
    if (session.agentType !== 'codex') continue
    const pane = paneKeys.get(session.id)
    if (!pane) continue
    const segment = segments[index] ?? ''
    const thread = codexFooterSessionId(segment)
    if (thread) {
      session.codexFooterShortId = undefined
      session.codexFooterSessionId = thread
      session.liveAgentSessionId = thread
      if (thread === codexIds[pane]) continue
      session.agentSessionId = thread
      session.lastResponseAt = undefined
      visibleIds[pane] = thread
      continue
    }
    const shortId = codexFooterShortId(segment)
    session.codexFooterShortId = shortId
    if (!shortId) continue
    const currentId = session.agentSessionId ?? codexIds[pane]
    if (currentId && currentId.toLowerCase().startsWith(shortId.toLowerCase() + '-')) {
      session.codexFooterSessionId = currentId
      session.liveAgentSessionId = currentId
      continue
    }
    session.codexFooterSessionId = undefined
    session.liveAgentSessionId = undefined
    session.lastResponseAt = undefined
    if (session.agentSessionId && !session.agentSessionId.toLowerCase().startsWith(shortId.toLowerCase() + '-')) {
      session.agentSessionId = undefined
    }
    visiblePrefixes[pane] = shortId
  }
  const followUpPanes = [...new Set([...Object.keys(visibleIds), ...Object.keys(visiblePrefixes)])]
  if (followUpPanes.length) {
    const cmd = remoteHarnessProbeCommand(probeMarker, followUpPanes, visibleIds, {}, visiblePrefixes)
    const result = Bun.spawn(['ssh', ...sshOptions, host, cmd], { stdout: 'pipe', stderr: 'pipe' })
    const timer = setTimeout(() => { try { result.kill?.() } catch {} }, timeoutMs)
    try {
      const [exit, payload, stderr] = await Promise.all([
        result.exited,
        new Response(result.stdout).text(),
        new Response(result.stderr).text(),
      ])
      const markerIndex = payload.lastIndexOf(probeMarker + '\n')
      if (exit === 0 && markerIndex >= 0) {
        applyRemoteHarnessMetadata(sessions, paneKeys, payload.slice(markerIndex + probeMarker.length + 1))
      } else {
        logger.warn('remote_harness_followup_probe_failed', {
          host,
          exitCode: exit,
          panes: followUpPanes.length,
          stderr: stderr.slice(0, 500),
        })
      }
    } finally {
      clearTimeout(timer)
    }
  }
  enrichSessionsWithStatus(
    sessions,
    captures,
    Date.now(),
    config.workingGracePeriodMs
  )
  return true
}

async function pollHost(
  host: string,
  sshOptions: string[],
  timeoutMs: number,
  tmuxSessionPrefix: string,
  discoverPrefixes: string[],
  boundCodexId?: RemoteSessionPollerOptions['boundCodexId'],
  previousSessions: Session[] = [],
  previousDetachedWsSessions: ReadonlySet<string> = new Set(),
  orphanMinAgeSeconds = 15,
): Promise<RemoteHostSnapshot> {
  const args = ['ssh', ...sshOptions, host, `tmux -u list-windows -a -F ${shellQuote(TMUX_LIST_FORMAT)}`]
  const proc = Bun.spawn(args, { stdout: 'pipe', stderr: 'pipe', env: { ...process.env } })

  let timedOut = false
  const timeout = setTimeout(() => {
    timedOut = true
    try {
      proc.kill?.()
    } catch {
      // ignore
    }
  }, timeoutMs)

  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])

  clearTimeout(timeout)

  if (exitCode !== 0 && !(exitCode === 1 && isEmptyRemoteTmux(stderr))) {
    const message = stderr.trim() || (timedOut ? `ssh timed out after ${timeoutMs}ms` : `ssh exited with code ${exitCode}`)
    const sshError =
      timedOut ||
      exitCode === 255 ||
      exitCode === null ||
      /ControlSocket|mux_client|Connection timed out|Broken pipe|Connection reset|kex_exchange/i.test(stderr)
    logger.warn('remote_host_poll_failed', { host, message, sshError })
    return {
      host,
      sessions: [],
      ok: false,
      error: message,
      sshError,
      updatedAt: Date.now(),
    }
  }

  let detachedWsSessions = new Set<string>()
  if (exitCode === 0) {
    const orphanScan = findOrphanWsSessions(
      stdout,
      tmuxSessionPrefix,
      previousDetachedWsSessions,
      Math.floor(Date.now() / 1000),
      orphanMinAgeSeconds,
    )
    detachedWsSessions = orphanScan.detached
    if (orphanScan.orphans.length > 0) {
      const reapedList = await reapOrphanWsSessions(host, sshOptions, timeoutMs, tmuxSessionPrefix, orphanScan.orphans)
      for (const reaped of reapedList) detachedWsSessions.delete(reaped)
    }
  }

  const paneKeys = new Map<string, string>()
  const sessions = parseTmuxWindows(host, stdout, tmuxSessionPrefix, discoverPrefixes, paneKeys)

  // Capture pane content and enrich with inferred status
  let captureFailed = false
  if (sessions.length > 0) {
    const codexIds: Record<string, string> = {}
    const codexPrefixes: Record<string, string> = {}
    const agyIds: Record<string, string> = {}
    const previousById = new Map(previousSessions.map(session => [session.id, session]))
    for (const session of sessions) {
      const pane = paneKeys.get(session.id)
      const previous = previousById.get(session.id)
      const sameIdentity = Boolean(
        previous &&
        previous.remoteTmuxIdentity === session.remoteTmuxIdentity &&
        previous.createdAt === session.createdAt &&
        (!previous.codexIdentityPane || previous.codexIdentityPane === pane)
      )
      if (session.agentType === 'codex') {
        const observed = sameIdentity ? previous?.codexFooterSessionId : undefined
        const observedShort = sameIdentity ? previous?.codexFooterShortId : undefined
        session.codexIdentityPane = pane
        session.codexFooterSessionId = observed
        session.codexFooterShortId = observedShort
        const rawCandidate = observed ?? boundCodexId?.(session) ?? session.agentSessionId
        const contradictsShort = Boolean(
          observedShort &&
          rawCandidate &&
          !rawCandidate.toLowerCase().startsWith(observedShort.toLowerCase() + '-')
        )
        if (contradictsShort) {
          session.agentSessionId = undefined
        }
        const id = contradictsShort ? undefined : rawCandidate
        if (pane && id && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
          session.agentSessionId = id
          codexIds[pane] = id
        } else if (pane && observedShort) {
          codexPrefixes[pane] = observedShort
        }
      } else if (!session.agentType && previous?.agentType === 'codex' && sameIdentity) {
        const observed = previous.codexFooterSessionId
        if (pane && observed && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(observed)) {
          session.codexIdentityPane = pane
          codexIds[pane] = observed
        }
      } else if (session.agentType === 'antigravity') {
        const id = session.agentSessionId ?? boundCodexId?.(session)
        if (pane && id && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
          agyIds[pane] = id
        }
      }
    }
    captureFailed = !(await captureRemotePaneStatus(
      sessions,
      paneKeys,
      host,
      sshOptions,
      timeoutMs,
      codexIds,
      agyIds,
      codexPrefixes,
    ))
  }

  return {
    host,
    sessions,
    ok: true,
    captureFailed,
    detachedWsSessions,
    updatedAt: Date.now(),
  }
}

const PLAIN_SHELL_NAMES = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'tcsh', 'csh'])
const SHELL_FALLBACK_TAIL_RE = /;\s*exec\s+(?:\\*"\\*\$\{SHELL:-[^"]*\}\\*"(?=\s|$|['"])|(?:\/\S+\/)?(?:sh|bash|zsh|fish|dash|ksh|tcsh|csh)\b)/i

function isPlainShellCommand(command: string): boolean {
  const trimmed = command.trim()
  if (!trimmed) return false
  const base = (trimmed.split(/\s+/)[0] ?? '').replace(/^-+/, '').split('/').pop()?.toLowerCase() ?? ''
  return PLAIN_SHELL_NAMES.has(base)
}

function hasShellFallbackTail(command: string): boolean {
  return SHELL_FALLBACK_TAIL_RE.test(command)
}

function parseTmuxWindows(
  host: string,
  output: string,
  tmuxSessionPrefix: string,
  discoverPrefixes: string[],
  paneKeys?: Map<string, string>,
): Session[] {
  const lines = splitTmuxLines(output)
  const now = Date.now()
  const sessions: Session[] = []
  const wsPrefix = `${tmuxSessionPrefix}-ws-`

  for (const line of lines) {
    const parts =
      splitTmuxFields(line, 14) ??
      splitTmuxFields(line, 13) ??
      splitTmuxFields(line, 12) ??
      splitTmuxFields(line, 11)
    if (!parts) {
      continue
    }
    const [
      sessionName,
      windowIndex,
      windowId,
      windowName,
      cwd,
      activityRaw,
      createdRaw,
      command,
      sessionId,
      serverPid,
      sessionCreated,
      currentCommand,
      panePid,
    ] = parts

    if (!sessionName || !windowIndex) {
      continue
    }

    // Skip internal proxy sessions (created by SshTerminalProxy)
    if (sessionName.startsWith(wsPrefix)) {
      continue
    }

    // Apply discover prefix filtering (same logic as SessionManager.listExternalWindows)
    if (sessionName !== tmuxSessionPrefix && discoverPrefixes.length > 0) {
      if (!discoverPrefixes.some((prefix) => sessionName.startsWith(prefix))) {
        continue
      }
    }

    const stableId = windowId?.trim() || windowIndex
    const tmuxWindow = `${sessionName}:${stableId}`
    const createdAt = toIsoFromSeconds(createdRaw?.trim() ? createdRaw : sessionCreated, now)
    const lastActivity = toIsoFromSeconds(activityRaw, now)
    const rawStartCommand = command || ''
    const normalizedCommand = normalizePaneStartCommand(rawStartCommand)
    const liveAgentType = inferAgentType(currentCommand ?? '')
    const exitedToFallbackShell =
      !liveAgentType &&
      hasShellFallbackTail(rawStartCommand) &&
      isPlainShellCommand(currentCommand ?? '')
    const launchedAgentType = exitedToFallbackShell ? undefined : inferAgentType(normalizedCommand)
    const agentType = liveAgentType ?? launchedAgentType
    const agentSessionId = agentType && agentType === launchedAgentType
      ? (agentType === 'antigravity'
          ? normalizedCommand.match(/(?:^|\s)--conversation(?:\s+|=)['"]?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:['"]|\s|$)/i)?.[1]
          : agentType === 'gemini'
            ? normalizedCommand.match(/(?:^|\s)--resume(?:\s+|=)['"]?([0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:['"]|\s|$)/i)?.[1]
            : normalizedCommand.match(/^(?:exec\s+)?(?:[^\s]*\/)?(?:codex\s+resume|claude\s+--resume)\s+['"]?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:['"]|\s|$)/i)?.[1])
      : undefined
    const id = buildRemoteSessionId(host, sessionName, windowIndex, windowId)
    if (paneKeys && (!agentType || agentType === 'claude' || agentType === 'claude-rp' || agentType === 'codex' || agentType === 'antigravity') &&
        /^[0-9]+:@[0-9]+:[0-9]+$/.test(`${serverPid}:${windowId}:${panePid}`)) {
      paneKeys.set(id, `${serverPid}:${windowId}:${panePid}`)
    }
    const isManagedSession = sessionName === tmuxSessionPrefix
    const displayName = isManagedSession
      ? (windowName || tmuxWindow)
      : (resolveExternalDisplayName(sessionName, windowName, config.preferWindowName) || tmuxWindow)

    sessions.push({
      id,
      name: displayName,
      tmuxWindow,
      projectPath: (cwd || '').trim(),
      status: 'unknown',
      lastActivity,
      createdAt,
      agentType,
      agentSessionId,
      source: isManagedSession ? 'managed' : 'external',
      host,
      remote: true,
      remoteTmuxIdentity: remoteTmuxIdentity(sessionId, serverPid, sessionCreated),
      command: normalizedCommand || undefined,
    })
  }

  return sessions
}

/** tmux exits 1 when a reachable account has no sessions yet. */
export function isEmptyRemoteTmux(stderr: string): boolean {
  return /^(?:no server running on |no sessions(?:\s|$)|error connecting to .+ \(No such file or directory\))/m.test(stderr)
}

function buildRemoteSessionId(
  host: string,
  sessionName: string,
  windowIndex: string,
  windowId?: string
): string {
  const suffix = windowId?.trim() ? windowId.trim() : windowIndex.trim()
  return `remote:${host}:${sanitizeForId(sessionName)}:${sanitizeForId(suffix)}`
}

function toIsoFromSeconds(value: string | undefined, fallbackMs: number): string {
  const parsed = Number.parseInt(value ?? '', 10)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return new Date(fallbackMs).toISOString()
  }
  return new Date(parsed * 1000).toISOString()
}

// Export for testing
export {
  sanitizeForId,
  parseTmuxWindows,
  buildRemoteSessionId,
  toIsoFromSeconds,
  splitSshOptions,
  buildBatchCaptureCommand,
  parseBatchCaptureOutput,
  enrichSessionsWithStatus,
  cleanupRemoteContentCache,
  remoteContentCache,
  findOrphanWsSessions,
  buildReapOrphanWsCommand,
}
