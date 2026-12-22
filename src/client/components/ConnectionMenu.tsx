import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  HostStatus,
  RemoteChannelProbe,
  SendClientMessage,
  Session,
  SubscribeServerMessage,
  TerminalDiagnostics,
  TerminalReconnectScope,
} from '@shared/types'
import { useSessionStore, type ConnectionStatus } from '../stores/sessionStore'
import {
  getSessionDisplayName,
  useSessionOrganizationStore,
} from '../stores/sessionOrganizationStore'
import { useOnClickOutside } from '../hooks/useOnClickOutside'
import { useEscapeToClose } from '../hooks/useEscapeToClose'
import { getWebSocketHealthSnapshot } from '../hooks/useWebSocket'
import { useBrowserPerf } from '../utils/browserPerfMonitor'
import {
  classifyBottleneck,
  getProbeSeverity,
  isProbeFresh,
  WS_RTT_WARN_MS,
} from '../utils/bottleneckDiagnosis'
import { getConnectionStatusText } from '../utils/sessionStatus'
import {
  AlertTriangleIcon,
  RefreshCcw01Icon,
  SpinnerIcon,
  XCloseIcon,
} from './icons'
import { ICON_SIZE } from './controlStyles'
import { useTranslation } from '../locale'

const AUTO_PROBE_DELAY_MS = 150
const PROBE_AUTO_REFRESH_MS = 60_000

interface ConnectionMenuProps {
  session: Session | null
  sessions: Session[]
  connectionStatus: ConnectionStatus
  sendMessage: SendClientMessage
  subscribe: SubscribeServerMessage
  onRefreshView: () => void
  placement?: 'up' | 'down'
  compact?: boolean
  hostStatus?: HostStatus | null
}

function formatRate(bytesPerSec: number | undefined): string {
  const value = bytesPerSec ?? 0
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB/s`
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB/s`
  return `${value} B/s`
}

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—'
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${Math.round(bytes)} B`
}

function formatProbe(probe: RemoteChannelProbe | undefined, t: ReturnType<typeof useTranslation>): string {
  if (!probe) return t('Not tested')
  if (probe.ok && probe.rttMs !== null) {
    if (probe.mode === 'dedicated' && probe.connectMs !== null && probe.connectMs !== undefined) {
      return t('{rtt} ms · connect {sec}s', {
        rtt: probe.rttMs,
        sec: (probe.connectMs / 1000).toFixed(1),
      })
    }
    return `${probe.rttMs} ms`
  }
  if (probe.state === 'timeout') return probe.rttMs !== null ? t('Timeout ({ms} ms)', { ms: probe.rttMs }) : t('Timeout')
  if (probe.state === 'no-socket') return t('No active socket')
  return probe.error ?? t('Failed')
}

const SEVERITY_RANK: Record<'neutral' | 'good' | 'warn' | 'bad', number> = {
  neutral: 0,
  good: 1,
  warn: 2,
  bad: 3,
}

function pickWorstSshProbe(
  controlProbe: RemoteChannelProbe | undefined,
  ptyProbe: RemoteChannelProbe | undefined,
): RemoteChannelProbe | undefined {
  const activeCtl = controlProbe && controlProbe.state !== 'no-socket' ? controlProbe : undefined
  const activePty = ptyProbe && ptyProbe.state !== 'no-socket' ? ptyProbe : undefined
  if (!activeCtl) return activePty
  if (!activePty) return activeCtl
  const ctlRank = SEVERITY_RANK[getProbeSeverity(activeCtl)]
  const ptyRank = SEVERITY_RANK[getProbeSeverity(activePty)]
  if (ptyRank !== ctlRank) return ptyRank > ctlRank ? activePty : activeCtl
  const ctlRtt = activeCtl.rttMs ?? -1
  const ptyRtt = activePty.rttMs ?? -1
  return ptyRtt >= ctlRtt ? activePty : activeCtl
}

function translateVerdictTitle(title: string, t: ReturnType<typeof useTranslation>): string {
  switch (title) {
    case 'Browser rendering stalled': return t('Browser rendering stalled')
    case 'Browser rendering lag': return t('Browser rendering lag')
    case 'WebSocket disconnected': return t('WebSocket disconnected')
    case 'SSH channel unreachable': return t('SSH channel unreachable')
    case 'Remote host polling failing': return t('Remote host polling failing')
    case 'Intermittent remote SSH failures': return t('Intermittent remote SSH failures')
    case 'SSH latency very high': return t('SSH latency very high')
    case 'High network / SSH latency': return t('High network / SSH latency')
    case 'Terminal output congested': return t('Terminal output congested')
    case 'Heavy terminal output': return t('Heavy terminal output')
    case 'AgentBoard server overloaded': return t('AgentBoard server overloaded')
    case 'AgentBoard server busy': return t('AgentBoard server busy')
    case 'Remote host resource critical': return t('Remote host resource critical')
    case 'Remote host under load': return t('Remote host under load')
    default: return t('Healthy — no bottleneck detected')
  }
}

export default function ConnectionMenu({
  session,
  sessions,
  connectionStatus,
  sendMessage,
  subscribe,
  onRefreshView,
  placement = 'up',
  compact = false,
  hostStatus: hostStatusProp,
}: ConnectionMenuProps) {
  const t = useTranslation()
  const tRef = useRef(t)
  tRef.current = t
  const sessionId = session?.id ?? null
  const wsRttMs = useSessionStore((state) => state.wsRttMs)
  const setWsRttMs = useSessionStore((state) => state.setWsRttMs)
  const storeHostStatus = useSessionStore((state) =>
    session?.remote && session.host
      ? state.hostStatuses.find((h) => h.host === session.host)
      : undefined
  )
  const hostStatus = hostStatusProp !== undefined ? hostStatusProp : storeHostStatus
  const sessionOrgMap = useSessionOrganizationStore((state) => state.organization.sessions)

  const [open, setOpen] = useState(false)
  const [diagnostics, setDiagnostics] = useState<TerminalDiagnostics | null>(null)
  const [probing, setProbing] = useState(false)
  const [reconnecting, setReconnecting] = useState<TerminalReconnectScope | null>(null)
  const [confirmHostReset, setConfirmHostReset] = useState(false)
  const [actionMessage, setActionMessage] = useState<string | null>(null)

  const browserPerf = useBrowserPerf(open)

  const containerRef = useRef<HTMLDivElement>(null)
  const nextReqIdRef = useRef(0)
  const pendingDiagRef = useRef<{ requestId: number; startedAt: number; probe: boolean } | null>(null)
  const pendingReconnectRef = useRef<{ requestId: number; scope: TerminalReconnectScope } | null>(null)
  const diagTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearTimers = useCallback(() => {
    if (diagTimerRef.current) {
      clearTimeout(diagTimerRef.current)
      diagTimerRef.current = null
    }
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }
  }, [])

  useEffect(() => clearTimers, [clearTimers])

  // Clear per-session diagnostics when switching windows
  useEffect(() => {
    setDiagnostics(null)
    setProbing(false)
    setReconnecting(null)
    setConfirmHostReset(false)
    setActionMessage(null)
    pendingDiagRef.current = null
    pendingReconnectRef.current = null
    clearTimers()
  }, [session?.id, clearTimers])

  const handleClosePopover = useCallback(() => {
    setOpen(false)
    setConfirmHostReset(false)
  }, [])

  const handleEscape = useCallback(() => {
    if (confirmHostReset) {
      setConfirmHostReset(false)
    } else {
      setOpen(false)
    }
  }, [confirmHostReset])

  useOnClickOutside(containerRef, open, handleClosePopover)

  useEscapeToClose(open, handleEscape)

  const requestDiagnostics = useCallback((probe: boolean) => {
    if (!sessionId || connectionStatus !== 'connected') return
    if (!probe && pendingDiagRef.current?.probe) return
    const requestId = ++nextReqIdRef.current
    pendingDiagRef.current = { requestId, startedAt: performance.now(), probe }
    if (probe) {
      setProbing(true)
      setActionMessage(null)
    }
    if (diagTimerRef.current) clearTimeout(diagTimerRef.current)
    diagTimerRef.current = setTimeout(() => {
      if (pendingDiagRef.current?.requestId === requestId) {
        pendingDiagRef.current = null
        setProbing(false)
        setActionMessage(tRef.current('Latency check timed out'))
      }
    }, probe ? 16_000 : 5_000)

    const sent = sendMessage({
      type: 'terminal-diagnostics-request',
      sessionId,
      requestId,
      probe,
    })
    if (sent === false) {
      pendingDiagRef.current = null
      if (diagTimerRef.current) clearTimeout(diagTimerRef.current)
      setProbing(false)
    }
  }, [sessionId, connectionStatus, sendMessage])

  const active = open || probing || reconnecting !== null

  useEffect(() => {
    if (!active) return
    return subscribe((message) => {
      if (message.type === 'terminal-diagnostics') {
        const pending = pendingDiagRef.current
        if (!pending || pending.requestId !== message.requestId) return
        pendingDiagRef.current = null
        if (diagTimerRef.current) {
          clearTimeout(diagTimerRef.current)
          diagTimerRef.current = null
        }
        if (!pending.probe) {
          const rtt = Math.max(0, Math.round(performance.now() - pending.startedAt))
          setWsRttMs(rtt)
        }
        setDiagnostics((prev) => {
          const incoming = message.diagnostics
          const sameSession = prev && prev.sessionId === incoming.sessionId
          const hasIncomingProbe = Boolean(incoming.controlProbe || incoming.ptyProbe || incoming.remoteHost)
          return {
            ...incoming,
            controlProbe: incoming.controlProbe ?? (sameSession ? prev.controlProbe : undefined),
            ptyProbe: incoming.ptyProbe ?? (sameSession ? prev.ptyProbe : undefined),
            remoteHost: incoming.remoteHost ?? (sameSession ? prev.remoteHost : undefined),
            probedAt: hasIncomingProbe
              ? (incoming.probedAt ?? incoming.measuredAt ?? Date.now())
              : (sameSession ? prev.probedAt : undefined),
          }
        })
        setProbing(false)
        return
      }
      if (message.type === 'terminal-reconnect-result') {
        const pending = pendingReconnectRef.current
        if (!pending || pending.requestId !== message.requestId) return
        pendingReconnectRef.current = null
        if (reconnectTimerRef.current) {
          clearTimeout(reconnectTimerRef.current)
          reconnectTimerRef.current = null
        }
        setReconnecting(null)
        setConfirmHostReset(false)
        if (message.ok) {
          onRefreshView()
          setActionMessage(
            message.scope === 'host'
              ? tRef.current('SSH master reset; reconnecting…')
              : tRef.current('Rebuilding terminal connection…')
          )
        } else {
          setActionMessage(message.error ?? tRef.current('Reconnect failed'))
        }
      }
    })
  }, [active, subscribe, onRefreshView, setWsRttMs])

  // Refresh lightweight stats when opening the popover, and poll every 2s while open
  useEffect(() => {
    if (!open || !sessionId || connectionStatus !== 'connected') return
    requestDiagnostics(false)
    const timer = setInterval(() => {
      requestDiagnostics(false)
    }, 2_000)
    return () => clearInterval(timer)
  }, [open, sessionId, connectionStatus, requestDiagnostics])

  const probedAtRef = useRef<number | undefined>(undefined)
  probedAtRef.current = diagnostics?.probedAt

  // Auto-probe SSH & remote host shortly after opening popover on remote sessions when untested or stale (>60s)
  useEffect(() => {
    if (!open || !sessionId || !session?.remote || connectionStatus !== 'connected') return
    const timer = setTimeout(() => {
      if (pendingDiagRef.current?.probe) return
      const lastProbed = probedAtRef.current
      if (!lastProbed || Date.now() - lastProbed > PROBE_AUTO_REFRESH_MS) {
        requestDiagnostics(true)
      }
    }, AUTO_PROBE_DELAY_MS)
    return () => clearTimeout(timer)
  }, [open, sessionId, session?.remote, connectionStatus, requestDiagnostics])

  const triggerReconnect = useCallback((scope: TerminalReconnectScope) => {
    if (!sessionId || connectionStatus !== 'connected') return
    const requestId = ++nextReqIdRef.current
    pendingReconnectRef.current = { requestId, scope }
    setReconnecting(scope)
    setActionMessage(null)
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current)
    reconnectTimerRef.current = setTimeout(() => {
      if (pendingReconnectRef.current?.requestId === requestId) {
        pendingReconnectRef.current = null
        setReconnecting(null)
        setActionMessage(tRef.current('Reconnect timed out'))
      }
    }, 15_000)

    const sent = sendMessage({
      type: 'terminal-reconnect',
      sessionId,
      requestId,
      scope,
    })
    if (sent === false) {
      pendingReconnectRef.current = null
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current)
      setReconnecting(null)
    }
  }, [sessionId, connectionStatus, sendMessage])

  const sessionMap = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions])

  const isRemote = session?.remote === true
  const probeNow = diagnostics?.measuredAt ?? Date.now()
  const probesFresh = isProbeFresh(diagnostics, probeNow)
  const freshControlProbe = probesFresh ? diagnostics?.controlProbe : undefined
  const freshPtyProbe = probesFresh ? diagnostics?.ptyProbe : undefined
  const latestSshProbe = pickWorstSshProbe(freshControlProbe, freshPtyProbe)
  const hasFreshSshProbe = Boolean(latestSshProbe)
  const probeAgeSec = diagnostics?.probedAt
    ? Math.max(0, Math.round((probeNow - diagnostics.probedAt) / 1000))
    : null

  const wsHealth = getWebSocketHealthSnapshot()

  const verdict = useMemo(() => classifyBottleneck({
    connectionStatus,
    wsRttMs,
    wsOverloads: wsHealth.overloads,
    wsStalls: wsHealth.stalls,
    wsBufferedAmount: wsHealth.bufferedAmount,
    hostStatus: isRemote ? hostStatus : undefined,
    diagnostics,
    browser: browserPerf,
    now: probeNow,
  }), [connectionStatus, wsRttMs, wsHealth.overloads, wsHealth.stalls, wsHealth.bufferedAmount, isRemote, hostStatus, diagnostics, browserPerf, probeNow])

  const dotClass = useMemo(() => {
    if (connectionStatus === 'disconnected') return 'bg-red-400'
    if (connectionStatus !== 'connected') return 'bg-amber-400 animate-pulse'
    if (verdict.severity === 'bad') return 'bg-red-400'
    const sev = getProbeSeverity(latestSshProbe)
    if (sev === 'bad') return 'bg-red-400'
    if (verdict.severity === 'warn' || sev === 'warn' || (wsRttMs !== null && wsRttMs >= WS_RTT_WARN_MS)) return 'bg-amber-400'
    return 'bg-emerald-400'
  }, [connectionStatus, latestSshProbe, wsRttMs, verdict.severity])

  const chipLabel = useMemo(() => {
    if (connectionStatus !== 'connected') {
      return getConnectionStatusText(connectionStatus, t)
    }
    if (isRemote && latestSshProbe) {
      if (latestSshProbe.ok && latestSshProbe.rttMs !== null) {
        return `SSH ${latestSshProbe.rttMs}ms`
      }
      if (latestSshProbe.state === 'timeout') {
        return t('SSH timeout')
      }
    }
    if (isRemote && hostStatus && (!hostStatus.ok || (hostStatus.consecutiveFailures ?? 0) >= 1)) {
      const err = (hostStatus.error ?? hostStatus.lastError ?? '').toLowerCase()
      return err.includes('timed out') || err.includes('timeout') ? t('SSH timeout') : t('Host error')
    }
    if (wsRttMs !== null) {
      return `${wsRttMs}ms`
    }
    return compact ? '' : t('Connected')
  }, [connectionStatus, isRemote, latestSshProbe, hostStatus, wsRttMs, compact, t])

  const popoverPosition = placement === 'up'
    ? 'bottom-full right-0 mb-2'
    : 'top-full right-0 mt-1.5'

  const hostWindows = diagnostics?.hostWindows ?? []
  const serverHealth = diagnostics?.server
  const streamMetrics = diagnostics?.stream
  const remoteHost = diagnostics?.remoteHost

  const remoteSshUntested = isRemote && verdict.layer === 'ok' && !hasFreshSshProbe
  const verdictBadgeClass = verdict.severity === 'bad'
    ? 'border-red-500/40 bg-red-500/10 text-red-300'
    : verdict.severity === 'warn'
      ? 'border-amber-500/40 bg-amber-500/10 text-approval'
      : remoteSshUntested
        ? 'border-border bg-surface text-secondary'
        : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'

  const verdictDotClass = verdict.severity === 'bad'
    ? 'bg-red-400'
    : verdict.severity === 'warn'
      ? 'bg-amber-400'
      : remoteSshUntested
        ? 'bg-muted'
        : 'bg-emerald-400'

  const displayVerdictTitle = remoteSshUntested
    ? (probing ? t('Testing SSH & remote host…') : t('Local & hub healthy — SSH not tested'))
    : translateVerdictTitle(verdict.title, t)
  const displayVerdictDetail = remoteSshUntested && !probing
    ? t('Click Test latency to probe SSH and remote host')
    : verdict.detail

  return (
    <div ref={containerRef} className="relative flex shrink-0 items-center">
      <button
        type="button"
        data-testid="terminal-connection-chip"
        onClick={() => setOpen((prev) => !prev)}
        className={
          compact
            ? 'flex h-[32px] items-center gap-1.5 rounded-md border border-border bg-surface px-2 text-[11px] font-medium text-secondary transition-colors hover:bg-hover hover:text-primary'
            : 'flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-border bg-surface px-2 text-xs text-secondary transition-colors hover:bg-hover hover:text-primary'
        }
        title={t('Connection latency & refresh')}
        aria-label={t('Connection latency & refresh')}
        aria-expanded={open}
        aria-haspopup="dialog"
      >
        <span aria-hidden className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} />
        {chipLabel && <span className="tabular-nums whitespace-nowrap">{chipLabel}</span>}
      </button>

      {open && (
        <div
          role="dialog"
          aria-label={t('Connection diagnostics')}
          data-testid="terminal-connection-popover"
          className={`absolute ${popoverPosition} z-[80] max-h-[82vh] w-[340px] max-w-[calc(100vw-16px)] overflow-y-auto rounded-lg border border-border bg-elevated p-3 text-xs text-primary shadow-xl`}
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span aria-hidden className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`} />
              <span className="truncate font-medium text-primary">
                {isRemote && session?.host
                  ? t('SSH · {host}', { host: session.host })
                  : t('Local connection')}
              </span>
            </div>
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                setConfirmHostReset(false)
              }}
              className="flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-hover hover:text-primary"
              aria-label={t('Close')}
            >
              <XCloseIcon width={ICON_SIZE.pill} height={ICON_SIZE.pill} />
            </button>
          </div>

          {/* Auto bottleneck diagnosis banner */}
          <div
            data-testid="connection-bottleneck-verdict"
            data-bottleneck-layer={verdict.layer}
            className={`mb-2 rounded-md border px-2.5 py-1.5 text-[11px] ${verdictBadgeClass}`}
          >
            <div className="flex items-center gap-1.5 font-medium">
              <span aria-hidden className={`h-1.5 w-1.5 shrink-0 rounded-full ${verdictDotClass}`} />
              <span>{displayVerdictTitle}</span>
            </div>
            {displayVerdictDetail && (
              <div className="mt-0.5 pl-3 font-mono text-[10px] opacity-90">
                {displayVerdictDetail}
              </div>
            )}
          </div>

          {/* 1. Connection & Stream */}
          <div className="space-y-1.5 rounded-md border border-border bg-surface p-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-secondary">{t('Browser ↔ Server')}</span>
              <span className="font-mono tabular-nums text-primary" data-testid="diag-ws-rtt">
                {connectionStatus !== 'connected'
                  ? getConnectionStatusText(connectionStatus, t)
                  : wsRttMs !== null ? `${wsRttMs} ms` : '—'}
              </span>
            </div>

            {streamMetrics && (
              <div className="flex items-center justify-between gap-2">
                <span className="text-secondary">{t('Stream backlog')}</span>
                <span className="font-mono tabular-nums text-primary" data-testid="diag-stream-backlog">
                  {formatBytes(streamMetrics.unackedBytes)} / {formatBytes(streamMetrics.maxUnackedBytes)}
                </span>
              </div>
            )}

            {(wsHealth.overloads > 0 || wsHealth.stalls > 0 || wsHealth.bufferedAmount > 0) && (
              <div className="flex items-center justify-between gap-2">
                <span className="text-secondary">{t('WS overloads / stalls')}</span>
                <span className="font-mono tabular-nums text-approval" data-testid="diag-ws-health">
                  {wsHealth.overloads} / {wsHealth.stalls}
                  {wsHealth.bufferedAmount > 0 ? ` · ${formatBytes(wsHealth.bufferedAmount)}` : ''}
                </span>
              </div>
            )}

            {isRemote && (
              <>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-secondary">{t('SSH Control (ctl)')}</span>
                  <span
                    className={`font-mono tabular-nums ${
                      !probesFresh && diagnostics?.controlProbe
                        ? 'text-muted'
                        : getProbeSeverity(diagnostics?.controlProbe) === 'bad'
                          ? 'text-red-300'
                          : getProbeSeverity(diagnostics?.controlProbe) === 'warn'
                            ? 'text-approval'
                            : 'text-primary'
                    }`}
                    data-testid="diag-ctl-probe"
                  >
                    {probing ? t('Testing…') : formatProbe(diagnostics?.controlProbe, t)}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-secondary">{t('SSH Terminal (pty)')}</span>
                  <span
                    className={`font-mono tabular-nums ${
                      !probesFresh && diagnostics?.ptyProbe
                        ? 'text-muted'
                        : getProbeSeverity(diagnostics?.ptyProbe) === 'bad'
                          ? 'text-red-300'
                          : getProbeSeverity(diagnostics?.ptyProbe) === 'warn'
                            ? 'text-approval'
                            : 'text-primary'
                    }`}
                    data-testid="diag-pty-probe"
                  >
                    {probing ? t('Testing…') : formatProbe(diagnostics?.ptyProbe, t)}
                  </span>
                </div>
                {probeAgeSec !== null && !probing && (
                  <div className="flex items-center justify-between gap-2 text-[10px] text-muted" data-testid="diag-probe-age">
                    <span>{t('SSH probe age')}</span>
                    <span className="font-mono tabular-nums">
                      {!probesFresh
                        ? t('{sec}s ago (stale)', { sec: probeAgeSec })
                        : t('{sec}s ago', { sec: probeAgeSec })}
                    </span>
                  </div>
                )}
                {hostStatus && (!hostStatus.ok || (hostStatus.recentFailures ?? 0) > 0) && (
                  <div className="flex items-center justify-between gap-2" data-testid="diag-host-poll-health">
                    <span className="text-secondary">{t('Host poll status')}</span>
                    <span
                      className={`max-w-[190px] truncate font-mono tabular-nums ${
                        !hostStatus.ok || (hostStatus.consecutiveFailures ?? 0) >= 1
                          ? 'text-red-300'
                          : 'text-approval'
                      }`}
                      title={hostStatus.error ?? hostStatus.lastError ?? ''}
                    >
                      {!hostStatus.ok || (hostStatus.consecutiveFailures ?? 0) >= 1
                        ? t('{count}× failing', { count: Math.max(1, hostStatus.consecutiveFailures ?? 1) })
                        : t('{count} recent fails', { count: hostStatus.recentFailures ?? 0 })}
                    </span>
                  </div>
                )}
                {diagnostics?.remote && (
                  <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-1.5">
                    <span className="text-secondary">{t('Host active pool')}</span>
                    <span className="font-mono tabular-nums text-primary" data-testid="diag-host-pool">
                      {t('{count} windows · {rate}', {
                        count: diagnostics.hostPooledCount ?? 0,
                        rate: formatRate(diagnostics.hostOutputBytesPerSec),
                      })}
                    </span>
                  </div>
                )}
              </>
            )}
          </div>

          {/* 2. Browser & Render */}
          <div
            data-testid="diag-browser-section"
            className="mt-2 space-y-1 rounded-md border border-border/80 bg-surface p-2.5 text-[11px]"
          >
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-muted">
              {t('Browser & Render')}
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-secondary">{t('Frame rate')}</span>
              <span className="font-mono tabular-nums text-primary" data-testid="diag-browser-fps">
                {browserPerf.fps !== null ? `${browserPerf.fps} fps` : '—'}
                {browserPerf.maxFrameGapMs !== null ? ` · max ${browserPerf.maxFrameGapMs}ms` : ''}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-secondary">{t('Main-thread stalls (30s)')}</span>
              <span
                className={`font-mono tabular-nums ${browserPerf.maxLongTaskMs30s >= 300 ? 'text-approval' : 'text-primary'}`}
                data-testid="diag-browser-longtasks"
              >
                {browserPerf.longTaskCount30s > 0
                  ? `${browserPerf.longTaskCount30s}× (max ${browserPerf.maxLongTaskMs30s}ms)`
                  : '0'}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-secondary">{t('Renderer')}</span>
              <span className="font-mono tabular-nums text-primary" data-testid="diag-browser-renderer">
                {browserPerf.terminal.renderer === 'webgl'
                  ? 'WebGL'
                  : browserPerf.terminal.renderer === 'dom'
                    ? 'DOM'
                    : '—'}
                {browserPerf.terminal.cols && browserPerf.terminal.rows
                  ? ` · ${browserPerf.terminal.cols}×${browserPerf.terminal.rows}`
                  : ''}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-secondary">{t('xterm write')}</span>
              <span className="font-mono tabular-nums text-primary" data-testid="diag-xterm-write">
                {browserPerf.terminal.lastWriteLatencyMs}ms (max {browserPerf.terminal.maxWriteLatencyMs30s}ms) · {formatRate(browserPerf.terminal.rxBytesPerSec)}
              </span>
            </div>
            {browserPerf.jsHeapUsedBytes !== null && (
              <div className="flex items-center justify-between gap-2">
                <span className="text-secondary">{t('JS heap')}</span>
                <span className="font-mono tabular-nums text-primary" data-testid="diag-browser-heap">
                  {formatBytes(browserPerf.jsHeapUsedBytes)}
                  {browserPerf.jsHeapLimitBytes ? ` / ${formatBytes(browserPerf.jsHeapLimitBytes)}` : ''}
                </span>
              </div>
            )}
          </div>

          {/* 3. Hub Server Health */}
          {serverHealth && (
            <div
              data-testid="diag-server-section"
              className="mt-2 space-y-1 rounded-md border border-border/80 bg-surface p-2.5 text-[11px]"
            >
              <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-muted">
                {t('Server (Hub)')}
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-secondary">{t('Event-loop lag')}</span>
                <span
                  className={`font-mono tabular-nums ${serverHealth.maxEventLoopLagMs >= 120 ? 'text-approval' : 'text-primary'}`}
                  data-testid="diag-server-lag"
                >
                  {serverHealth.eventLoopLagMs}ms (max {serverHealth.maxEventLoopLagMs}ms)
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-secondary">{t('Server CPU / RAM')}</span>
                <span className="font-mono tabular-nums text-primary" data-testid="diag-server-resources">
                  {serverHealth.cpuPercent !== null ? `${serverHealth.cpuPercent}%` : '—'} · {formatBytes(serverHealth.rssBytes)}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-secondary">{t('SQLite / Proxies')}</span>
                <span className="font-mono tabular-nums text-primary" data-testid="diag-server-sqlite">
                  {serverHealth.sqliteProbeMs !== null ? `${serverHealth.sqliteProbeMs}ms` : '—'} · {serverHealth.activeRemoteProxies} SSH
                </span>
              </div>
            </div>
          )}

          {/* 4. Remote Host Health (populated on Test latency) */}
          {isRemote && remoteHost && (
            <div
              data-testid="diag-remote-host-section"
              className="mt-2 space-y-1 rounded-md border border-border/80 bg-surface p-2.5 text-[11px]"
            >
              <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-muted">
                {t('Remote Host')}
              </div>
              {remoteHost.ok ? (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-secondary">{t('Load / CPU')}</span>
                    <span className="font-mono tabular-nums text-primary" data-testid="diag-remote-load">
                      {remoteHost.load1 !== null ? remoteHost.load1.toFixed(2) : '—'}
                      {remoteHost.cpuCores !== null ? ` / ${remoteHost.cpuCores}c` : ''}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-secondary">{t('Memory / Disk')}</span>
                    <span className="font-mono tabular-nums text-primary" data-testid="diag-remote-memdisk">
                      {remoteHost.memUsedPct !== null ? `${remoteHost.memUsedPct}%` : '—'} · {remoteHost.diskUsedPct !== null ? `${remoteHost.diskUsedPct}%` : '—'}
                    </span>
                  </div>
                  {remoteHost.tmuxHistoryLines !== null && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-secondary">{t('tmux scrollback')}</span>
                      <span className="font-mono tabular-nums text-primary" data-testid="diag-remote-tmux">
                        {remoteHost.tmuxHistoryLines}
                        {remoteHost.tmuxHistoryLimit !== null ? ` / ${remoteHost.tmuxHistoryLimit}` : ''}
                        {remoteHost.paneCols && remoteHost.paneRows ? ` (${remoteHost.paneCols}×${remoteHost.paneRows})` : ''}
                      </span>
                    </div>
                  )}
                </>
              ) : (
                <div className="text-approval">{remoteHost.error ?? t('Failed')}</div>
              )}
            </div>
          )}

          {/* Per-window traffic breakdown for remote host */}
          {isRemote && hostWindows.length > 0 && (
            <div className="mt-2 max-h-24 space-y-1 overflow-y-auto rounded-md border border-border/70 bg-surface/60 px-2.5 py-1.5">
              {hostWindows.map((win) => {
                const matched = sessionMap.get(win.sessionId)
                const label = matched
                  ? getSessionDisplayName(matched, sessionOrgMap[matched.id])
                  : win.tmuxWindow
                const isCurrent = win.sessionId === session?.id
                return (
                  <div key={win.sessionId} className="flex items-center justify-between gap-2 text-[11px]">
                    <span className={`truncate ${isCurrent ? 'font-medium text-primary' : 'text-secondary'}`}>
                      {label}{isCurrent ? ` (${t('current')})` : ''}
                    </span>
                    <span className="shrink-0 font-mono tabular-nums text-muted">
                      {formatRate(win.outputBytesPerSec)}
                      {win.subscribers === 0 && win.idleMs !== null
                        ? ` · ${t('idle {s}s', { s: Math.floor(win.idleMs / 1000) })}`
                        : ''}
                    </span>
                  </div>
                )
              })}
            </div>
          )}

          {actionMessage && (
            <div className="mt-2 rounded bg-surface px-2 py-1 text-[11px] text-secondary">
              {actionMessage}
            </div>
          )}

          {/* Layered actions */}
          <div className="mt-2.5 space-y-1.5">
            {isRemote && (
              <button
                type="button"
                data-testid="connection-test-latency"
                disabled={connectionStatus !== 'connected' || probing || reconnecting !== null}
                onClick={() => requestDiagnostics(true)}
                className="flex h-8 w-full items-center justify-center gap-1.5 rounded-md border border-border bg-surface px-2.5 font-medium text-primary transition-colors hover:bg-hover disabled:opacity-50"
              >
                {probing ? (
                  <SpinnerIcon width={ICON_SIZE.pill} height={ICON_SIZE.pill} className="animate-spin" />
                ) : (
                  <RefreshCcw01Icon width={ICON_SIZE.pill} height={ICON_SIZE.pill} />
                )}
                {probing ? t('Testing latency…') : t('Test latency')}
              </button>
            )}

            {session && (
              <button
                type="button"
                data-testid="connection-refresh-view"
                disabled={connectionStatus !== 'connected' || reconnecting !== null}
                onClick={() => {
                  onRefreshView()
                  setActionMessage(t('Refreshing terminal view…'))
                }}
                className="flex h-8 w-full items-center justify-between rounded-md border border-border bg-surface px-2.5 text-left transition-colors hover:bg-hover disabled:opacity-50"
              >
                <span className="font-medium text-primary">{t('Refresh view')}</span>
                <span className="text-[11px] text-muted">{t('Re-attach only')}</span>
              </button>
            )}

            {isRemote && session && (
              <button
                type="button"
                data-testid="connection-rebuild-terminal"
                disabled={connectionStatus !== 'connected' || reconnecting !== null}
                onClick={() => triggerReconnect('window')}
                className="flex h-8 w-full items-center justify-between rounded-md border border-border bg-surface px-2.5 text-left transition-colors hover:bg-hover disabled:opacity-50"
              >
                <span className="flex items-center gap-1.5 font-medium text-primary">
                  {reconnecting === 'window' && (
                    <SpinnerIcon width={ICON_SIZE.pill} height={ICON_SIZE.pill} className="animate-spin" />
                  )}
                  {t('Rebuild terminal')}
                </span>
                <span className="text-[11px] text-muted">{t('This window only')}</span>
              </button>
            )}

            {isRemote && session && diagnostics?.canResetHost && (
              !confirmHostReset ? (
                <button
                  type="button"
                  data-testid="connection-reset-host"
                  disabled={connectionStatus !== 'connected' || reconnecting !== null}
                  onClick={() => setConfirmHostReset(true)}
                  className="flex h-8 w-full items-center justify-between rounded-md border border-amber-500/35 bg-amber-500/10 px-2.5 text-left text-approval transition-colors hover:bg-amber-500/20 disabled:opacity-50"
                >
                  <span className="font-medium">{t('Reset host SSH')}</span>
                  <span className="text-[11px] opacity-80">{t('All windows on host')}</span>
                </button>
              ) : (
                <div
                  data-testid="connection-reset-host-confirm-box"
                  className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2.5 text-[11px]"
                >
                  <div className="flex items-start gap-1.5 text-approval">
                    <AlertTriangleIcon width={ICON_SIZE.pill} height={ICON_SIZE.pill} className="mt-0.5 shrink-0" />
                    <span>
                      {t('Resetting SSH on {host} will reconnect {count} active window(s). Running tmux processes are not killed.', {
                        host: session.host ?? '',
                        count: diagnostics.hostPooledCount ?? 1,
                      })}
                    </span>
                  </div>
                  <div className="mt-2 flex justify-end gap-1.5">
                    <button
                      type="button"
                      onClick={() => setConfirmHostReset(false)}
                      className="rounded border border-border bg-surface px-2 py-1 text-secondary hover:bg-hover hover:text-primary"
                    >
                      {t('Cancel')}
                    </button>
                    <button
                      type="button"
                      data-testid="connection-reset-host-confirm"
                      disabled={reconnecting !== null}
                      onClick={() => triggerReconnect('host')}
                      className="flex items-center gap-1 rounded bg-amber-500 px-2 py-1 font-medium text-black hover:bg-amber-400 disabled:opacity-50"
                    >
                      {reconnecting === 'host' && (
                        <SpinnerIcon width={ICON_SIZE.pill} height={ICON_SIZE.pill} className="animate-spin" />
                      )}
                      {t('Confirm reset')}
                    </button>
                  </div>
                </div>
              )
            )}
          </div>
        </div>
      )}
    </div>
  )
}
