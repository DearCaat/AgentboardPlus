import type { HostStatus, RemoteChannelProbe, TerminalDiagnostics } from '@shared/types'
import type { ConnectionStatus } from '../stores/sessionStore'
import type { BrowserPerfSnapshot } from './browserPerfMonitor'

export type BottleneckLayer = 'ok' | 'browser' | 'stream' | 'server' | 'ssh' | 'remote-host'
export type BottleneckSeverity = 'good' | 'warn' | 'bad'

export const SSH_RTT_WARN_MS = 500
export const SSH_RTT_BAD_MS = 1500
export const SSH_CONNECT_WARN_MS = 5000
export const SSH_CONNECT_BAD_MS = 8000
export const WS_RTT_WARN_MS = 200
export const WS_RTT_BAD_MS = 800
export const PROBE_STALE_MS = 120_000

export interface BottleneckInput {
  connectionStatus: ConnectionStatus
  wsRttMs: number | null
  wsOverloads: number
  wsStalls: number
  wsBufferedAmount?: number
  hostStatus?: HostStatus | null
  diagnostics: TerminalDiagnostics | null
  browser: BrowserPerfSnapshot
  now?: number
}

export interface BottleneckVerdict {
  layer: BottleneckLayer
  severity: BottleneckSeverity
  title: string
  detail: string
}

interface Candidate extends BottleneckVerdict {
  score: number
}

const MIB = 1024 * 1024
const GIB = 1024 * MIB

export function isProbeFresh(diagnostics: TerminalDiagnostics | null, now = Date.now()): boolean {
  if (!diagnostics?.probedAt) return true
  return now - diagnostics.probedAt <= PROBE_STALE_MS
}

export function getProbeSeverity(probe: RemoteChannelProbe | undefined): 'good' | 'warn' | 'bad' | 'neutral' {
  if (!probe) return 'neutral'
  if (!probe.ok) return probe.state === 'no-socket' ? 'neutral' : 'bad'
  if (
    (probe.rttMs !== null && probe.rttMs >= SSH_RTT_BAD_MS) ||
    (probe.connectMs !== null && probe.connectMs !== undefined && probe.connectMs >= SSH_CONNECT_BAD_MS)
  ) {
    return 'bad'
  }
  if (
    (probe.rttMs !== null && probe.rttMs >= SSH_RTT_WARN_MS) ||
    (probe.connectMs !== null && probe.connectMs !== undefined && probe.connectMs >= SSH_CONNECT_WARN_MS)
  ) {
    return 'warn'
  }
  return 'good'
}

/**
 * Deterministic multi-layer bottleneck classifier. Scores observed signals across
 * Browser/Render, Stream/Backpressure, Hub Server, SSH/Network, and Remote Host,
 * returning the primary culprit so users immediately know where a freeze originates.
 */
export function classifyBottleneck(input: BottleneckInput): BottleneckVerdict {
  const candidates: Candidate[] = []
  const {
    connectionStatus,
    wsRttMs,
    wsOverloads,
    wsStalls,
    wsBufferedAmount,
    hostStatus,
    diagnostics,
    browser,
    now,
  } = input
  const probesFresh = isProbeFresh(diagnostics, now ?? diagnostics?.measuredAt ?? Date.now())

  // 1. Browser / Rendering layer
  const { fps, maxFrameGapMs, maxLongTaskMs30s, longTaskCount30s, terminal } = browser
  if (maxLongTaskMs30s >= 800 || (fps !== null && fps < 15) || terminal.maxWriteLatencyMs30s >= 600) {
    const reasons: string[] = []
    if (fps !== null && fps < 20) reasons.push(`${fps} fps`)
    if (maxLongTaskMs30s >= 300) reasons.push(`main-thread stall ${maxLongTaskMs30s}ms (${longTaskCount30s}×)`)
    if (terminal.maxWriteLatencyMs30s >= 250) reasons.push(`xterm write ${terminal.maxWriteLatencyMs30s}ms`)
    if (terminal.renderer === 'webgl' && terminal.cols && terminal.rows) {
      reasons.push(`WebGL ${terminal.cols}×${terminal.rows}`)
    }
    candidates.push({
      layer: 'browser',
      severity: 'bad',
      score: 95,
      title: 'Browser rendering stalled',
      detail: reasons.join(' · '),
    })
  } else if (
    maxLongTaskMs30s >= 300 ||
    (fps !== null && fps < 30) ||
    (maxFrameGapMs !== null && maxFrameGapMs >= 200) ||
    terminal.maxWriteLatencyMs30s >= 200
  ) {
    const reasons: string[] = []
    if (fps !== null && fps < 30) reasons.push(`${fps} fps`)
    if (maxFrameGapMs !== null && maxFrameGapMs >= 200) reasons.push(`frame gap ${maxFrameGapMs}ms`)
    if (maxLongTaskMs30s >= 300) reasons.push(`long task ${maxLongTaskMs30s}ms`)
    if (terminal.maxWriteLatencyMs30s >= 200) reasons.push(`xterm write ${terminal.maxWriteLatencyMs30s}ms`)
    candidates.push({
      layer: 'browser',
      severity: 'warn',
      score: 65,
      title: 'Browser rendering lag',
      detail: reasons.join(' · '),
    })
  }

  // 2. Network / WebSocket / SSH layer
  const ctl = probesFresh ? diagnostics?.controlProbe : undefined
  const pty = probesFresh ? diagnostics?.ptyProbe : undefined
  const badProbe =
    pty && !pty.ok && pty.state !== 'no-socket'
      ? { label: 'SSH Terminal (pty)', probe: pty }
      : ctl && !ctl.ok && ctl.state !== 'no-socket'
        ? { label: 'SSH Control (ctl)', probe: ctl }
        : null

  if (connectionStatus !== 'connected') {
    candidates.push({
      layer: 'ssh',
      severity: 'bad',
      score: 100,
      title: 'WebSocket disconnected',
      detail: `status: ${connectionStatus}`,
    })
  } else {
    if (badProbe) {
      candidates.push({
        layer: 'ssh',
        severity: 'bad',
        score: 92,
        title: 'SSH channel unreachable',
        detail: `${badProbe.label}: ${badProbe.probe.error ?? badProbe.probe.state}`,
      })
    }

    if (hostStatus) {
      const consec = hostStatus.consecutiveFailures ?? 0
      const recent = hostStatus.recentFailures ?? 0
      if (!hostStatus.ok || consec >= 1) {
        const err = hostStatus.error ?? hostStatus.lastError ?? 'Host unreachable'
        candidates.push({
          layer: 'ssh',
          severity: 'bad',
          score: 91,
          title: 'Remote host polling failing',
          detail: consec > 1 ? `${consec}× failing · ${err}` : err,
        })
      } else if (recent >= 2) {
        const parts = [`${recent} recent poll failures`]
        if (hostStatus.lastError) parts.push(hostStatus.lastError)
        candidates.push({
          layer: 'ssh',
          severity: 'warn',
          score: 62,
          title: 'Intermittent remote SSH failures',
          detail: parts.join(' · '),
        })
      }
    }

    if (!badProbe) {
      const maxSshRtt = Math.max(
        ctl?.ok && ctl.rttMs !== null ? ctl.rttMs : 0,
        pty?.ok && pty.rttMs !== null ? pty.rttMs : 0,
      )
      const maxSshConnect = Math.max(
        ctl?.ok && ctl.connectMs ? ctl.connectMs : 0,
        pty?.ok && pty.connectMs ? pty.connectMs : 0,
      )
      if (
        maxSshRtt >= SSH_RTT_BAD_MS ||
        maxSshConnect >= SSH_CONNECT_BAD_MS ||
        (wsRttMs !== null && wsRttMs >= WS_RTT_BAD_MS)
      ) {
        const parts: string[] = []
        if (maxSshRtt >= SSH_RTT_WARN_MS) parts.push(`SSH RTT ${maxSshRtt} ms`)
        if (maxSshConnect >= SSH_CONNECT_WARN_MS) parts.push(`connect ${(maxSshConnect / 1000).toFixed(1)}s`)
        if (wsRttMs !== null && wsRttMs >= WS_RTT_WARN_MS) parts.push(`WS ${wsRttMs} ms`)
        candidates.push({
          layer: 'ssh',
          severity: 'bad',
          score: 88,
          title: 'SSH latency very high',
          detail: parts.join(' · '),
        })
      } else if (
        maxSshRtt >= SSH_RTT_WARN_MS ||
        maxSshConnect >= SSH_CONNECT_WARN_MS ||
        (wsRttMs !== null && wsRttMs >= WS_RTT_WARN_MS)
      ) {
        const parts: string[] = []
        if (maxSshRtt >= SSH_RTT_WARN_MS) parts.push(`SSH ${maxSshRtt} ms`)
        if (maxSshConnect >= SSH_CONNECT_WARN_MS) parts.push(`connect ${(maxSshConnect / 1000).toFixed(1)}s`)
        if (wsRttMs !== null && wsRttMs >= WS_RTT_WARN_MS) parts.push(`WS ${wsRttMs} ms`)
        candidates.push({
          layer: 'ssh',
          severity: 'warn',
          score: 60,
          title: 'High network / SSH latency',
          detail: parts.join(' · '),
        })
      }
    }
  }

  // 3. Stream / Output flood backpressure layer
  const unacked = diagnostics?.stream?.unackedBytes ?? 0
  const maxUnacked = diagnostics?.stream?.maxUnackedBytes ?? MIB
  const wsBuffered = Math.max(diagnostics?.stream?.wsBufferedBytes ?? 0, wsBufferedAmount ?? 0)
  const outputBps = Math.max(diagnostics?.outputBytesPerSec ?? 0, terminal.rxBytesPerSec)
  if (wsOverloads > 0 || unacked >= maxUnacked * 0.6 || outputBps >= MIB || wsBuffered >= 4 * MIB) {
    const parts: string[] = []
    if (wsOverloads > 0) parts.push(`${wsOverloads} overload(s)`)
    if (unacked >= 64 * 1024) parts.push(`backlog ${Math.round(unacked / 1024)} KB`)
    if (wsBuffered >= MIB) parts.push(`WS buffer ${(wsBuffered / MIB).toFixed(1)} MB`)
    if (outputBps >= 256 * 1024) parts.push(`${Math.round(outputBps / 1024)} KB/s`)
    candidates.push({
      layer: 'stream',
      severity: 'bad',
      score: 90,
      title: 'Terminal output congested',
      detail: parts.join(' · '),
    })
  } else if (wsStalls > 0 || unacked >= maxUnacked * 0.25 || outputBps >= 512 * 1024 || wsBuffered >= MIB) {
    const parts: string[] = []
    if (wsStalls > 0) parts.push(`${wsStalls} stall(s)`)
    if (unacked >= 32 * 1024) parts.push(`backlog ${Math.round(unacked / 1024)} KB`)
    if (wsBuffered >= MIB) parts.push(`WS buffer ${(wsBuffered / MIB).toFixed(1)} MB`)
    if (outputBps >= 256 * 1024) parts.push(`${Math.round(outputBps / 1024)} KB/s`)
    candidates.push({
      layer: 'stream',
      severity: 'warn',
      score: 58,
      title: 'Heavy terminal output',
      detail: parts.join(' · '),
    })
  }

  // 4. Hub server (4040) layer
  const srv = diagnostics?.server
  if (srv) {
    if (srv.maxEventLoopLagMs >= 500 || (srv.sqliteProbeMs !== null && srv.sqliteProbeMs >= 150) || srv.rssBytes >= 2 * GIB) {
      const parts: string[] = []
      if (srv.maxEventLoopLagMs >= 150) parts.push(`loop lag ${srv.maxEventLoopLagMs}ms`)
      if (srv.sqliteProbeMs !== null && srv.sqliteProbeMs >= 50) parts.push(`SQLite ${srv.sqliteProbeMs}ms`)
      if (srv.rssBytes >= GIB) parts.push(`RSS ${Math.round(srv.rssBytes / MIB)} MB`)
      candidates.push({
        layer: 'server',
        severity: 'bad',
        score: 85,
        title: 'AgentBoard server overloaded',
        detail: parts.join(' · '),
      })
    } else if (
      srv.maxEventLoopLagMs >= 120 ||
      (srv.sqliteProbeMs !== null && srv.sqliteProbeMs >= 40) ||
      (srv.cpuPercent !== null && srv.cpuPercent >= 80) ||
      srv.rssBytes >= 1.2 * GIB
    ) {
      const parts: string[] = []
      if (srv.maxEventLoopLagMs >= 120) parts.push(`loop lag ${srv.maxEventLoopLagMs}ms`)
      if (srv.cpuPercent !== null && srv.cpuPercent >= 80) parts.push(`CPU ${srv.cpuPercent}%`)
      if (srv.sqliteProbeMs !== null && srv.sqliteProbeMs >= 40) parts.push(`SQLite ${srv.sqliteProbeMs}ms`)
      if (srv.rssBytes >= 1.2 * GIB) parts.push(`RSS ${Math.round(srv.rssBytes / MIB)} MB`)
      candidates.push({
        layer: 'server',
        severity: 'warn',
        score: 55,
        title: 'AgentBoard server busy',
        detail: parts.join(' · '),
      })
    }
  }

  // 5. Remote host resource layer (when freshly probed)
  const rh = probesFresh ? diagnostics?.remoteHost : undefined
  if (rh && rh.ok) {
    const loadRatio = rh.load1 !== null && rh.cpuCores && rh.cpuCores > 0 ? rh.load1 / rh.cpuCores : null
    if (
      (rh.memUsedPct !== null && rh.memUsedPct >= 95) ||
      (rh.diskUsedPct !== null && rh.diskUsedPct >= 97) ||
      (loadRatio !== null && loadRatio >= 3.0)
    ) {
      const parts: string[] = []
      if (loadRatio !== null && loadRatio >= 2.0) parts.push(`load ${rh.load1}/${rh.cpuCores}`)
      if (rh.memUsedPct !== null && rh.memUsedPct >= 88) parts.push(`RAM ${rh.memUsedPct}%`)
      if (rh.diskUsedPct !== null && rh.diskUsedPct >= 90) parts.push(`disk ${rh.diskUsedPct}%`)
      candidates.push({
        layer: 'remote-host',
        severity: 'bad',
        score: 82,
        title: 'Remote host resource critical',
        detail: parts.join(' · '),
      })
    } else if (
      (rh.memUsedPct !== null && rh.memUsedPct >= 88) ||
      (rh.diskUsedPct !== null && rh.diskUsedPct >= 90) ||
      (loadRatio !== null && loadRatio >= 1.8)
    ) {
      const parts: string[] = []
      if (loadRatio !== null && loadRatio >= 1.8) parts.push(`load ${rh.load1}/${rh.cpuCores}`)
      if (rh.memUsedPct !== null && rh.memUsedPct >= 88) parts.push(`RAM ${rh.memUsedPct}%`)
      if (rh.diskUsedPct !== null && rh.diskUsedPct >= 90) parts.push(`disk ${rh.diskUsedPct}%`)
      candidates.push({
        layer: 'remote-host',
        severity: 'warn',
        score: 52,
        title: 'Remote host under load',
        detail: parts.join(' · '),
      })
    }
  }

  if (candidates.length === 0) {
    return {
      layer: 'ok',
      severity: 'good',
      title: 'Healthy — no bottleneck detected',
      detail: '',
    }
  }

  candidates.sort((a, b) => b.score - a.score)
  const top = candidates[0]!
  return {
    layer: top.layer,
    severity: top.severity,
    title: top.title,
    detail: top.detail,
  }
}
