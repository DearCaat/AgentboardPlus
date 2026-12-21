import type {
  AgentType,
  RetainedRemoteSessionView,
  RetainedRemoteStatus,
  Session,
} from '../shared/types'
import { normalizePaneStartCommand } from './agentDetection'
import { shellQuote } from './shellQuote'
import { validPresetConversationId } from './workspacePresets'

export const MAX_AUTO_RESUME_ATTEMPTS = 3
export const AUTO_RESUME_BACKOFF_MS = [30_000, 120_000, 600_000] as const
export const DEFAULT_HOST_RECOVERY_WINDOW_MS = 180_000

export type RetainedRecordStatus = 'live' | RetainedRemoteStatus

export interface RetainedRemoteRecord {
  sessionId: string
  workspaceId: string
  host: string
  tmuxName: string
  windowName: string
  tmuxWindow: string
  projectPath: string
  agentType?: AgentType
  agentSessionId?: string
  command?: string
  harnessLaunchFlags?: string[]
  remoteTmuxIdentity?: string
  lastSeenAt: string
  missingSince?: string
  status: RetainedRecordStatus
  statusMessage?: string
  autoResumeAttempts: number
  nextRetryAt?: number
}

export interface HostRecoveryState {
  lastOk: boolean
  knownServerPids: Set<string>
  lastLiveCount: number
  recoveredUntil: number
}

export function extractTmuxServerPid(remoteTmuxIdentity: string | undefined): string | null {
  if (!remoteTmuxIdentity) return null
  const parts = remoteTmuxIdentity.split(':')
  const pid = parts[1]?.trim()
  return pid && /^\d+$/.test(pid) ? pid : null
}

export function tmuxSessionNameFromWindow(tmuxWindow: string, fallback: string): string {
  const idx = tmuxWindow.indexOf(':')
  const candidate = idx > 0 ? tmuxWindow.slice(0, idx).trim() : fallback.trim()
  return candidate || fallback
}

export function tmuxWindowIdFromTarget(tmuxWindow: string): string | null {
  const idx = tmuxWindow.lastIndexOf(':')
  if (idx < 0) return null
  const winId = tmuxWindow.slice(idx + 1).trim()
  return winId || null
}

export function isValidRecreateTmuxName(name: string, baseTmuxSession: string): boolean {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(name)) return false
  if (name === baseTmuxSession || name.startsWith(baseTmuxSession + '-ws-')) return false
  return true
}

export class HostRecoveryTracker {
  private readonly states = new Map<string, HostRecoveryState>()

  constructor(private readonly recoveryWindowMs = DEFAULT_HOST_RECOVERY_WINDOW_MS) {}

  observe(
    host: string,
    ok: boolean,
    liveHostSessions: readonly Session[],
    now = Date.now(),
  ): { recovered: boolean } {
    const currentPids = new Set<string>()
    for (const session of liveHostSessions) {
      const pid = extractTmuxServerPid(session.remoteTmuxIdentity)
      if (pid) currentPids.add(pid)
    }

    const previous = this.states.get(host)
    if (!previous) {
      this.states.set(host, {
        lastOk: ok,
        knownServerPids: currentPids,
        lastLiveCount: liveHostSessions.length,
        recoveredUntil: 0,
      })
      return { recovered: false }
    }

    let triggerRecovery = false
    if (!previous.lastOk && ok) {
      triggerRecovery = true
    } else if (ok && previous.lastLiveCount >= 2 && liveHostSessions.length === 0) {
      triggerRecovery = true
    } else if (ok && previous.knownServerPids.size > 0 && currentPids.size > 0) {
      let overlaps = false
      for (const pid of currentPids) {
        if (previous.knownServerPids.has(pid)) {
          overlaps = true
          break
        }
      }
      if (!overlaps) {
        triggerRecovery = true
      }
    }

    const recoveredUntil = triggerRecovery
      ? now + this.recoveryWindowMs
      : ok
        ? previous.recoveredUntil
        : 0

    const nextKnownPids = ok
      ? (currentPids.size > 0 ? currentPids : previous.knownServerPids)
      : previous.knownServerPids

    this.states.set(host, {
      lastOk: ok,
      knownServerPids: nextKnownPids,
      lastLiveCount: ok ? liveHostSessions.length : previous.lastLiveCount,
      recoveredUntil,
    })

    return { recovered: ok && now <= recoveredUntil }
  }

  isInRecoveryWindow(host: string, now = Date.now()): boolean {
    const state = this.states.get(host)
    return Boolean(state && state.lastOk && now <= state.recoveredUntil)
  }

  getState(host: string): HostRecoveryState | undefined {
    return this.states.get(host)
  }
}

const HARNESS_EXECUTABLES: Record<AgentType, Set<string>> = {
  claude: new Set(['claude']),
  'claude-rp': new Set(['claude', 'claude-rp']),
  codex: new Set(['codex']),
  pi: new Set(['pi']),
  devin: new Set(['devin']),
  grok: new Set(['grok']),
  omp: new Set(['omp']),
  antigravity: new Set(['agy', 'antigravity']),
  gemini: new Set(['gemini', 'cpa-gemini']),
}

function commandExecutableBasename(normalized: string): string {
  const firstToken = normalized.split(/\s+/, 1)[0] ?? ''
  const stripped = firstToken.replace(/^['"]|['"]$/g, '')
  const slash = stripped.lastIndexOf('/')
  return (slash >= 0 ? stripped.slice(slash + 1) : stripped).toLowerCase()
}

export function canAutoResumeRecord(
  record: Pick<RetainedRemoteRecord, 'agentType' | 'agentSessionId' | 'tmuxName'>,
  getTemplate: (agentType: AgentType) => string,
  baseTmuxSession: string,
): boolean {
  if (!record.agentType || !validPresetConversationId(record.agentSessionId)) return false
  if (!isValidRecreateTmuxName(record.tmuxName, baseTmuxSession)) return false
  const template = getTemplate(record.agentType)
  if (!template.includes('{sessionId}') || template.includes('{logFilePath}')) return false
  return true
}

function formatLaunchFlags(tokens: readonly string[]): string {
  return tokens
    .map((token) => (/^[A-Za-z0-9._:=/-]+$/.test(token) ? token : shellQuote(token)))
    .join(' ')
    .trim()
}

function stripTrailingShellFallback(command: string): string {
  const withoutTail = command.replace(/;\s*exec\s+.*$/, '').trim()
  return normalizePaneStartCommand(withoutTail)
}

function wrapResumeWithShellFallback(resumeCmd: string, fallbackShell: string): string {
  // Run inside an interactive login shell so user RC files (~/.zshrc, ~/.bashrc)
  // and shell wrapper functions (e.g. agy) are loaded. Prepend common user PATHs
  // INSIDE -lic (after /etc/profile runs so it cannot clobber PATH), wait up to
  // 180s for the harness executable to appear, and retry fast startup failures
  // (e.g. runtime-init wrapper hydration races) within the same 180s budget.
  const pathExport = 'PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"'
  const firstToken = resumeCmd.trim().split(/\s+/, 1)[0] ?? ''
  const safeExe = /^[A-Za-z0-9._/@-]+$/.test(firstToken) ? firstToken : ''
  const innerScript = safeExe
    ? `${pathExport}; _ab_run() { ${resumeCmd}; }; _t0=$(date +%s); _dl=$((_t0+180)); while ! command -v ${shellQuote(safeExe)} >/dev/null 2>&1 && [ "$(date +%s)" -lt "$_dl" ]; do [ -z "\${_w:-}" ] && { printf "[agentboard] Waiting for %s...\\n" ${shellQuote(safeExe)}; _w=1; }; sleep 2 || exit 130; hash -r 2>/dev/null || true; done; _a=0; while :; do _s=$(date +%s); _rc=0; _ab_run || _rc=$?; [ "$_rc" -eq 0 ] || [ "$_rc" -eq 130 ] || [ "$_rc" -eq 143 ] && break; _n=$(date +%s); [ $((_n-_s)) -ge 15 ] && [ "$_rc" -ne 78 ] && break; _a=$((_a+1)); [ "$_a" -ge 30 ] || [ "$_n" -ge "$_dl" ] && break; printf "[agentboard] %s exited (%s) during startup; retrying (%s/30)...\\n" ${shellQuote(safeExe)} "$_rc" "$_a"; sleep 3 || exit 130; hash -r 2>/dev/null || true; done; exit "$_rc"`
    : `${pathExport}; ${resumeCmd}`
  const launched = `"\${SHELL:-/bin/sh}" -lic ${shellQuote(innerScript)}`
  const shellTail = fallbackShell.trim()
  if (!shellTail) return launched
  return `${launched}; ${shellTail}`
}

export function buildRemoteResumeCommand(
  record: Pick<RetainedRemoteRecord, 'agentType' | 'agentSessionId' | 'command' | 'harnessLaunchFlags' | 'tmuxName'>,
  getTemplate: (agentType: AgentType) => string,
  fallbackShell: string,
  baseTmuxSession: string,
): { command: string; isResume: boolean } {
  if (!canAutoResumeRecord(record, getTemplate, baseTmuxSession)) {
    return { command: fallbackShell, isResume: false }
  }

  const agentType = record.agentType!
  const sessionId = record.agentSessionId!
  const template = getTemplate(agentType)
  const baseResumeCmd = template.replace(/\{sessionId\}/g, shellQuote(sessionId))

  let flags = ''
  if (record.harnessLaunchFlags && record.harnessLaunchFlags.length > 0) {
    flags = formatLaunchFlags(record.harnessLaunchFlags)
  } else if (record.command?.trim()) {
    const stripped = stripTrailingShellFallback(record.command)
    const normalized = normalizePaneStartCommand(stripped)
    const exeName = commandExecutableBasename(normalized)
    const allowedExes = HARNESS_EXECUTABLES[agentType]
    if (allowedExes?.has(exeName)) {
      const resumableArg = /(?:"[^"]*"|'[^']*'|\S+)/
      let parsed = normalized
        .replace(/^\S+\s*/, '')
        .replace(new RegExp(`--resume(?:\\s+|=)${resumableArg.source}`, 'g'), '')
        .replace(new RegExp(`\\bresume\\s+${resumableArg.source}`, 'g'), '')
        .replace(new RegExp(`--session(?:\\s+|=)${resumableArg.source}`, 'g'), '')

      if (agentType === 'antigravity') {
        parsed = parsed
          .replace(new RegExp(`(?:^|\\s)(?:--conversation|-r)(?:\\s+|=)${resumableArg.source}`, 'g'), ' ')
          .replace(/(?:^|\s)(?:-c|--continue)(?=\s|$)/g, ' ')
      }

      flags = parsed.replace(/\s+/g, ' ').trim()
    }
  }

  let resumeCmd = baseResumeCmd
  if (flags) {
    const firstSpace = baseResumeCmd.indexOf(' ')
    if (firstSpace === -1) {
      resumeCmd = `${baseResumeCmd} ${flags}`
    } else {
      const exe = baseResumeCmd.slice(0, firstSpace)
      const rest = baseResumeCmd.slice(firstSpace + 1)
      resumeCmd = `${exe} ${flags} ${rest}`
    }
  }

  return { command: wrapResumeWithShellFallback(resumeCmd, fallbackShell), isResume: true }
}

export function parseRetainedRemoteRecords(raw: string | null | undefined): RetainedRemoteRecord[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const valid: RetainedRemoteRecord[] = []
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue
      const item = entry as Record<string, unknown>
      if (
        typeof item.sessionId !== 'string' || !item.sessionId ||
        typeof item.workspaceId !== 'string' || !item.workspaceId ||
        typeof item.host !== 'string' || !item.host ||
        typeof item.tmuxName !== 'string' || !item.tmuxName ||
        typeof item.tmuxWindow !== 'string' || !item.tmuxWindow ||
        typeof item.projectPath !== 'string'
      ) {
        continue
      }
      const status = item.status
      const normalizedStatus: RetainedRecordStatus =
        status === 'live' || status === 'offline' || status === 'resuming' || status === 'needs-manual' || status === 'failed'
          ? (status === 'resuming' ? 'offline' : status) // never remain stuck in resuming across server restarts
          : 'offline'
      valid.push({
        sessionId: item.sessionId,
        workspaceId: item.workspaceId,
        host: item.host,
        tmuxName: item.tmuxName,
        windowName: typeof item.windowName === 'string' && item.windowName ? item.windowName : item.tmuxName,
        tmuxWindow: item.tmuxWindow,
        projectPath: item.projectPath,
        agentType: typeof item.agentType === 'string' ? item.agentType as AgentType : undefined,
        agentSessionId: typeof item.agentSessionId === 'string' && item.agentSessionId ? item.agentSessionId : undefined,
        command: typeof item.command === 'string' && item.command ? item.command : undefined,
        harnessLaunchFlags: Array.isArray(item.harnessLaunchFlags)
          ? item.harnessLaunchFlags.filter((t): t is string => typeof t === 'string' && t.length > 0 && t.length <= 256).slice(0, 24)
          : undefined,
        remoteTmuxIdentity: typeof item.remoteTmuxIdentity === 'string' && item.remoteTmuxIdentity ? item.remoteTmuxIdentity : undefined,
        lastSeenAt: typeof item.lastSeenAt === 'string' && item.lastSeenAt ? item.lastSeenAt : new Date().toISOString(),
        missingSince: typeof item.missingSince === 'string' ? item.missingSince : undefined,
        status: normalizedStatus,
        statusMessage: typeof item.statusMessage === 'string' ? item.statusMessage : undefined,
        autoResumeAttempts: typeof item.autoResumeAttempts === 'number' && Number.isFinite(item.autoResumeAttempts)
          ? Math.max(0, Math.floor(item.autoResumeAttempts))
          : 0,
        nextRetryAt: typeof item.nextRetryAt === 'number' && Number.isFinite(item.nextRetryAt)
          ? item.nextRetryAt
          : undefined,
      })
    }
    return valid
  } catch {
    return []
  }
}

export function toRetainedView(
  record: RetainedRemoteRecord,
  getTemplate: (agentType: AgentType) => string,
  baseTmuxSession: string,
): RetainedRemoteSessionView | null {
  if (record.status === 'live') return null
  return {
    sessionId: record.sessionId,
    workspaceId: record.workspaceId,
    host: record.host,
    tmuxName: record.tmuxName,
    windowName: record.windowName,
    tmuxWindow: record.tmuxWindow,
    projectPath: record.projectPath,
    agentType: record.agentType,
    agentSessionId: record.agentSessionId,
    canAutoResume: canAutoResumeRecord(record, getTemplate, baseTmuxSession),
    status: record.status,
    statusMessage: record.statusMessage,
    lastSeenAt: record.lastSeenAt,
  }
}

export interface RetainedRemap {
  workspaceId: string
  oldSessionId: string
  newSession: Session
}

export interface ReconcileRetainedInput {
  existing: readonly RetainedRemoteRecord[]
  /** workspaceId -> Set of sessionIds explicitly belonging to that workspace. */
  workspaceMembership: ReadonlyMap<string, ReadonlySet<string>>
  liveSessions: readonly Session[]
  hostOk: ReadonlyMap<string, boolean>
  hostRecovered: ReadonlySet<string>
  explicitlyRemovedIds: ReadonlySet<string>
  inFlightKeys: ReadonlySet<string>
  /** Optional per-host count of currently running auto-resumes. */
  inFlightByHost?: ReadonlyMap<string, number>
  /** Optional set of `${host}\0${tmuxName}` keys currently being resumed (serializes same-session new-session/new-window). */
  inFlightByTmuxTarget?: ReadonlySet<string>
  /** Optional max concurrent auto-resumes per host. */
  maxConcurrentPerHost?: number
  getTemplate: (agentType: AgentType) => string
  baseTmuxSession: string
  now: number
}

export interface ReconcileRetainedOutput {
  records: RetainedRemoteRecord[]
  changed: boolean
  remaps: RetainedRemap[]
  toAutoResume: RetainedRemoteRecord[]
}

export function retainedKey(workspaceId: string, sessionId: string): string {
  return `${workspaceId}\0${sessionId}`
}

export function tmuxTargetKey(host: string, tmuxName: string): string {
  return `${host}\0${tmuxName}`
}

export function tmuxWindowNumericOrder(tmuxWindow: string): number {
  const match = tmuxWindow.match(/:@?(\d+)$/)
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER
}

export function parkDisplacedRetainedId(sessionId: string, existingIds: ReadonlySet<string>): string {
  const base = sessionId.startsWith('retained:') ? sessionId : `retained:${sessionId}`
  for (let i = 1; i <= 10_000; i += 1) {
    const candidate = `${base}#${i}`
    if (!existingIds.has(candidate)) return candidate
  }
  return `${base}#${Date.now()}`
}

function recordFromLiveSession(
  workspaceId: string,
  session: Session,
  previous: RetainedRemoteRecord | undefined,
  nowIso: string,
): RetainedRemoteRecord {
  const previousAgentSessionId =
    session.codexFooterShortId &&
    previous?.agentSessionId &&
    !previous.agentSessionId.toLowerCase().startsWith(`${session.codexFooterShortId.toLowerCase()}-`)
      ? undefined
      : previous?.agentSessionId
  return {
    sessionId: session.id,
    workspaceId,
    host: session.host!,
    tmuxName: tmuxSessionNameFromWindow(session.tmuxWindow, session.name),
    windowName: session.name || previous?.windowName || session.id,
    tmuxWindow: session.tmuxWindow,
    projectPath: session.projectPath || previous?.projectPath || '',
    agentType: session.agentType ?? previous?.agentType,
    agentSessionId: session.agentSessionId ?? previousAgentSessionId,
    command: session.command ?? previous?.command,
    harnessLaunchFlags: session.harnessLaunchFlags !== undefined ? session.harnessLaunchFlags : previous?.harnessLaunchFlags,
    remoteTmuxIdentity: session.remoteTmuxIdentity ?? previous?.remoteTmuxIdentity,
    lastSeenAt: nowIso,
    missingSince: undefined,
    status: 'live',
    statusMessage: undefined,
    autoResumeAttempts: 0,
    nextRetryAt: undefined,
  }
}

export function reconcileRetainedRecords(input: ReconcileRetainedInput): ReconcileRetainedOutput {
  const {
    existing,
    workspaceMembership,
    liveSessions,
    hostOk,
    hostRecovered,
    explicitlyRemovedIds,
    inFlightKeys,
    inFlightByHost,
    inFlightByTmuxTarget,
    maxConcurrentPerHost,
    getTemplate,
    baseTmuxSession,
    now,
  } = input
  const nowIso = new Date(now).toISOString()

  const liveRemoteById = new Map<string, Session>()
  const liveRemoteByTmuxIdentity = new Map<string, Session[]>()
  const liveRemoteByConversation = new Map<string, Session[]>()
  for (const session of liveSessions) {
    if (!session.remote || !session.host) continue
    liveRemoteById.set(session.id, session)
    if (session.remoteTmuxIdentity) {
      const winId = tmuxWindowIdFromTarget(session.tmuxWindow)
      if (winId) {
        const identityKey = `${session.host}\0${session.remoteTmuxIdentity}\0${winId}`
        const list = liveRemoteByTmuxIdentity.get(identityKey)
        if (list) list.push(session)
        else liveRemoteByTmuxIdentity.set(identityKey, [session])
      }
    }
    if (session.agentType && session.agentSessionId) {
      const convKey = `${session.host}\0${session.agentType}\0${session.agentSessionId}`
      const list = liveRemoteByConversation.get(convKey)
      if (list) list.push(session)
      else liveRemoteByConversation.set(convKey, [session])
    }
  }

  const prevByKey = new Map<string, RetainedRemoteRecord>()
  for (const rec of existing) {
    prevByKey.set(retainedKey(rec.workspaceId, rec.sessionId), rec)
  }

  const nextByKey = new Map<string, RetainedRemoteRecord>()
  const remaps: RetainedRemap[] = []
  const toAutoResume: RetainedRemoteRecord[] = []

  // 1. Upsert all currently live remote sessions that belong to any workspace
  for (const [workspaceId, memberIds] of workspaceMembership) {
    for (const sessionId of memberIds) {
      if (explicitlyRemovedIds.has(sessionId)) continue
      const live = liveRemoteById.get(sessionId)
      if (!live) continue
      const key = retainedKey(workspaceId, sessionId)
      const prev = prevByKey.get(key)
      // Guard against recycled tmux window IDs (@0/@1) overwriting an unrelated
      // retained conversation that has not resumed yet.
      if (
        prev &&
        prev.status !== 'live' &&
        prev.agentSessionId &&
        live.agentSessionId &&
        prev.agentSessionId !== live.agentSessionId
      ) {
        continue
      }
      nextByKey.set(key, recordFromLiveSession(workspaceId, live, prev, nowIso))
    }
  }

  // 2. Reconcile previously tracked records whose sessionId is no longer live
  const autoResumeCandidates: Array<{ key: string; prev: RetainedRemoteRecord }> = []

  for (const prev of existing) {
    if (explicitlyRemovedIds.has(prev.sessionId)) continue
    const memberIds = workspaceMembership.get(prev.workspaceId)
    if (!memberIds || !memberIds.has(prev.sessionId)) continue
    const key = retainedKey(prev.workspaceId, prev.sessionId)
    if (nextByKey.has(key)) continue // already live

    // 2a-0. Remote tmux rename: same (host, remoteTmuxIdentity, windowId) means
    // the exact same live tmux window was renamed (e.g. `tmux rename-session`),
    // so remap workspace org/retention metadata to the new sessionId & tmuxName.
    if (prev.remoteTmuxIdentity) {
      const prevWinId = tmuxWindowIdFromTarget(prev.tmuxWindow)
      if (prevWinId) {
        const identityKey = `${prev.host}\0${prev.remoteTmuxIdentity}\0${prevWinId}`
        const candidates = liveRemoteByTmuxIdentity.get(identityKey) ?? []
        const renamedMatch = candidates.find(
          (candidate) =>
            !nextByKey.has(retainedKey(prev.workspaceId, candidate.id)) &&
            !(prev.agentSessionId && candidate.agentSessionId && prev.agentSessionId !== candidate.agentSessionId),
        )
        if (renamedMatch) {
          const mapped = recordFromLiveSession(prev.workspaceId, renamedMatch, prev, nowIso)
          nextByKey.set(retainedKey(prev.workspaceId, renamedMatch.id), mapped)
          remaps.push({ workspaceId: prev.workspaceId, oldSessionId: prev.sessionId, newSession: renamedMatch })
          continue
        }
      }
    }

    // 2a. Dedup: check if a live session on the same host already has this conversation
    if (prev.agentType && prev.agentSessionId) {
      const convKey = `${prev.host}\0${prev.agentType}\0${prev.agentSessionId}`
      const candidates = liveRemoteByConversation.get(convKey) ?? []
      const match = candidates.find(candidate => !nextByKey.has(retainedKey(prev.workspaceId, candidate.id)))
      if (match) {
        const mapped = recordFromLiveSession(prev.workspaceId, match, prev, nowIso)
        nextByKey.set(retainedKey(prev.workspaceId, match.id), mapped)
        remaps.push({ workspaceId: prev.workspaceId, oldSessionId: prev.sessionId, newSession: match })
        continue
      }
    }

    const isHostUp = hostOk.get(prev.host) ?? false
    const inFlight = inFlightKeys.has(key)

    if (inFlight) {
      nextByKey.set(key, {
        ...prev,
        status: 'resuming',
        missingSince: prev.missingSince ?? nowIso,
      })
      continue
    }

    if (!isHostUp) {
      nextByKey.set(key, {
        ...prev,
        status: 'offline',
        statusMessage: undefined,
        missingSince: prev.missingSince ?? nowIso,
      })
      continue
    }

    // Host is online while session is missing from live tmux.
    // Auto-resume ONLY if host recovered (offline->online or tmux serverPid changed)
    // OR this record was already waiting in 'offline' state for host recovery.
    const hostJustRecovered = hostRecovered.has(prev.host) || prev.status === 'offline'
    const autoResumable = canAutoResumeRecord(prev, getTemplate, baseTmuxSession)

    if (hostJustRecovered) {
      if (!autoResumable) {
        nextByKey.set(key, {
          ...prev,
          status: 'needs-manual',
          statusMessage: 'Host restarted — click Reopen to restart',
          missingSince: prev.missingSince ?? nowIso,
        })
        continue
      }

      if (prev.autoResumeAttempts >= MAX_AUTO_RESUME_ATTEMPTS) {
        nextByKey.set(key, {
          ...prev,
          status: 'failed',
          statusMessage: prev.statusMessage ?? 'Auto-resume failed after retries',
          missingSince: prev.missingSince ?? nowIso,
        })
        continue
      }

      if (prev.nextRetryAt && now < prev.nextRetryAt) {
        nextByKey.set(key, {
          ...prev,
          status: 'offline',
          missingSince: prev.missingSince ?? nowIso,
        })
        continue
      }

      autoResumeCandidates.push({ key, prev })
      continue
    }

    // Host stayed online and same tmux server PID — do NOT auto-resurrect a
    // session the user exited manually; keep a dismissible placeholder card.
    nextByKey.set(key, {
      ...prev,
      status: prev.status === 'failed' ? 'failed' : 'needs-manual',
      statusMessage: prev.status === 'failed' ? prev.statusMessage : 'Session exited',
      missingSince: prev.missingSince ?? nowIso,
    })
  }

  // 2b. Deterministically schedule auto-resume candidates:
  // - Sort by (host, tmuxName, numericWindowId) so @0 resumes before @1
  // - Serialize per (host, tmuxName) to avoid concurrent `tmux new-session` races
  // - Respect maxConcurrentPerHost while keeping throttled records in 'offline' so
  //   they remain eligible for subsequent waves even beyond the recovery window.
  autoResumeCandidates.sort((a, b) => {
    const hostCmp = a.prev.host.localeCompare(b.prev.host)
    if (hostCmp !== 0) return hostCmp
    const tmuxCmp = a.prev.tmuxName.localeCompare(b.prev.tmuxName)
    if (tmuxCmp !== 0) return tmuxCmp
    const winCmp = tmuxWindowNumericOrder(a.prev.tmuxWindow) - tmuxWindowNumericOrder(b.prev.tmuxWindow)
    if (winCmp !== 0) return winCmp
    return a.prev.sessionId.localeCompare(b.prev.sessionId)
  })

  const activeHostCount = new Map<string, number>(inFlightByHost ?? [])
  const activeTmuxTargets = new Set<string>(inFlightByTmuxTarget ?? [])
  const enforceHostCap = typeof maxConcurrentPerHost === 'number' && maxConcurrentPerHost > 0

  for (const { key, prev } of autoResumeCandidates) {
    const hostCount = activeHostCount.get(prev.host) ?? 0
    const targetKey = tmuxTargetKey(prev.host, prev.tmuxName)
    if ((enforceHostCap && hostCount >= maxConcurrentPerHost) || activeTmuxTargets.has(targetKey)) {
      nextByKey.set(key, {
        ...prev,
        status: 'offline',
        statusMessage: undefined,
        missingSince: prev.missingSince ?? nowIso,
      })
      continue
    }

    activeHostCount.set(prev.host, hostCount + 1)
    activeTmuxTargets.add(targetKey)
    const queued: RetainedRemoteRecord = {
      ...prev,
      status: 'resuming',
      statusMessage: undefined,
      missingSince: prev.missingSince ?? nowIso,
    }
    nextByKey.set(key, queued)
    toAutoResume.push(queued)
  }

  const records = Array.from(nextByKey.values())
  const changed = !recordsEqual(existing, records)
  return { records, changed, remaps, toAutoResume }
}

function recordsEqual(a: readonly RetainedRemoteRecord[], b: readonly RetainedRemoteRecord[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!
    const right = b[i]!
    if (
      left.sessionId !== right.sessionId ||
      left.workspaceId !== right.workspaceId ||
      left.host !== right.host ||
      left.tmuxName !== right.tmuxName ||
      left.windowName !== right.windowName ||
      left.tmuxWindow !== right.tmuxWindow ||
      left.projectPath !== right.projectPath ||
      left.agentType !== right.agentType ||
      left.agentSessionId !== right.agentSessionId ||
      left.command !== right.command ||
      !stringArraysEqual(left.harnessLaunchFlags, right.harnessLaunchFlags) ||
      left.remoteTmuxIdentity !== right.remoteTmuxIdentity ||
      left.status !== right.status ||
      left.statusMessage !== right.statusMessage ||
      left.autoResumeAttempts !== right.autoResumeAttempts ||
      left.nextRetryAt !== right.nextRetryAt
    ) {
      return false
    }
  }
  return true
}

function stringArraysEqual(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}
