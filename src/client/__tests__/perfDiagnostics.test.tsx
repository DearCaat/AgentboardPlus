import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { act } from 'react'
import * as TestRenderer from 'react-test-renderer'
import type { RemoteHostHealthSnapshot, Session, TerminalDiagnostics } from '@shared/types'
import ConnectionMenu from '../components/ConnectionMenu'
import { useLocale } from '../locale'
import { useSessionOrganizationStore } from '../stores/sessionOrganizationStore'
import { useSessionStore } from '../stores/sessionStore'
import { classifyBottleneck, type BottleneckInput } from '../utils/bottleneckDiagnosis'
import {
  clearLongTaskHistory,
  getLongTaskStats,
  recordSyntheticLongTask,
  type BrowserPerfSnapshot,
} from '../utils/browserPerfMonitor'
import {
  getTerminalPerfSnapshot,
  recordTerminalDimensions,
  recordTerminalRenderer,
  recordTerminalWriteComplete,
  resetTerminalPerfMetrics,
} from '../utils/terminalPerfMetrics'

type TimerEntry = { id: number; callback: () => void; delay: number }
type IntervalEntry = { id: number; callback: () => void; interval: number }

const globalAny = globalThis as typeof globalThis & {
  window?: unknown
  document?: unknown
  requestAnimationFrame?: unknown
  cancelAnimationFrame?: unknown
}
const originalWindow = globalAny.window
const originalDocument = globalAny.document
const originalRaf = globalAny.requestAnimationFrame
const originalCancelRaf = globalAny.cancelAnimationFrame
const originalSetInterval = globalThis.setInterval
const originalClearInterval = globalThis.clearInterval

let timers: TimerEntry[] = []
let intervals: IntervalEntry[] = []
let nextTimerId = 1
const renderers: TestRenderer.ReactTestRenderer[] = []

function makeWindowMock() {
  return {
    location: { protocol: 'http:', host: 'localhost:1234' },
    setTimeout: (callback: () => void, delay: number) => {
      const id = nextTimerId++
      timers.push({ id, callback, delay })
      return id
    },
    clearTimeout: (id: number) => {
      timers = timers.filter((t) => t.id !== id)
      intervals = intervals.filter((i) => i.id !== id)
    },
    setInterval: (callback: () => void, interval: number) => {
      const id = nextTimerId++
      intervals.push({ id, callback, interval })
      return id
    },
    clearInterval: (id: number) => {
      intervals = intervals.filter((i) => i.id !== id)
      timers = timers.filter((t) => t.id !== id)
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as Window & typeof globalThis
}

function makeDocumentMock() {
  return {
    visibilityState: 'visible',
    documentElement: { lang: 'en' },
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as Document
}

function textContent(node: TestRenderer.ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === 'string' ? child : textContent(child)))
    .join('')
}

function makeHealthyBrowserPerf(overrides: Partial<BrowserPerfSnapshot> = {}): BrowserPerfSnapshot {
  return {
    fps: 60,
    maxFrameGapMs: 16,
    longTaskCount30s: 0,
    maxLongTaskMs30s: 0,
    lastLongTaskAgeMs: null,
    jsHeapUsedBytes: 40 * 1024 * 1024,
    jsHeapLimitBytes: 2 * 1024 * 1024 * 1024,
    terminal: {
      renderer: 'webgl',
      cols: 160,
      rows: 48,
      pendingWrites: 0,
      lastWriteLatencyMs: 2,
      maxWriteLatencyMs30s: 8,
      rxBytesPerSec: 1024,
    },
    ...overrides,
  }
}

function makeHealthyDiagnostics(overrides: Partial<TerminalDiagnostics> = {}): TerminalDiagnostics {
  return {
    sessionId: 'remote:remote-host:ops:@1',
    remote: true,
    host: 'remote-host',
    ptyMultiplex: true,
    pooled: true,
    subscribers: 1,
    outputBytesPerSec: 1024,
    controlProbe: { ok: true, rttMs: 25, state: 'ok' },
    ptyProbe: { ok: true, rttMs: 32, state: 'ok' },
    server: {
      eventLoopLagMs: 4,
      maxEventLoopLagMs: 12,
      cpuPercent: 10,
      rssBytes: 256 * 1024 * 1024,
      heapUsedBytes: 96 * 1024 * 1024,
      activeRemoteProxies: 3,
      sqliteProbeMs: 1.5,
      uptimeSec: 3600,
    },
    stream: {
      unackedBytes: 0,
      maxUnackedBytes: 1024 * 1024,
      wsBufferedBytes: 0,
    },
    remoteHost: {
      ok: true,
      probeMs: 30,
      load1: 1.2,
      cpuCores: 8,
      memUsedPct: 45,
      diskUsedPct: 40,
      tmuxHistoryLines: 50,
      tmuxHistoryLimit: 2000,
      paneCols: 160,
      paneRows: 48,
    },
    measuredAt: Date.now(),
    ...overrides,
  }
}

function makeBottleneckInput(overrides: Partial<BottleneckInput> = {}): BottleneckInput {
  return {
    connectionStatus: 'connected',
    wsRttMs: 18,
    wsOverloads: 0,
    wsStalls: 0,
    diagnostics: makeHealthyDiagnostics(),
    browser: makeHealthyBrowserPerf(),
    ...overrides,
  }
}

beforeEach(() => {
  timers = []
  intervals = []
  nextTimerId = 1
  resetTerminalPerfMetrics()
  clearLongTaskHistory()
  const mockWin = makeWindowMock()
  globalAny.window = mockWin
  globalAny.document = makeDocumentMock()
  globalAny.setInterval = mockWin.setInterval as unknown as typeof setInterval
  globalAny.clearInterval = mockWin.clearInterval as unknown as typeof clearInterval
  globalAny.requestAnimationFrame = ((_cb: FrameRequestCallback) => {
    const id = nextTimerId++
    return id
  }) as unknown as typeof requestAnimationFrame
  globalAny.cancelAnimationFrame = (() => {}) as unknown as typeof cancelAnimationFrame
  useLocale.setState({ locale: 'en' })
  useSessionStore.setState({
    connectionStatus: 'connected',
    wsRttMs: 18,
  })
  useSessionOrganizationStore.setState({
    organization: { groups: [], sessions: {} },
  })
})

afterEach(() => {
  for (const renderer of renderers.splice(0)) {
    act(() => {
      renderer.unmount()
    })
  }
  resetTerminalPerfMetrics()
  clearLongTaskHistory()
  useLocale.setState({ locale: 'en' })
  useSessionStore.setState({ wsRttMs: null })
  useSessionOrganizationStore.setState({ organization: { groups: [], sessions: {} } })
  globalAny.window = originalWindow
  globalAny.document = originalDocument
  globalThis.setInterval = originalSetInterval
  globalThis.clearInterval = originalClearInterval
  globalAny.requestAnimationFrame = originalRaf
  globalAny.cancelAnimationFrame = originalCancelRaf
})

describe('terminalPerfMetrics', () => {
  test('records renderer, dimensions, write latency 30s peak, and 3s rxBytesPerSec', () => {
    recordTerminalRenderer('webgl')
    recordTerminalDimensions(190, 70)
    recordTerminalWriteComplete(3072, 42, 2, 10_000)

    const snap1 = getTerminalPerfSnapshot(10_000)
    expect(snap1).toEqual({
      renderer: 'webgl',
      cols: 190,
      rows: 70,
      pendingWrites: 2,
      lastWriteLatencyMs: 42,
      maxWriteLatencyMs30s: 42,
      rxBytesPerSec: 1024,
    })

    // Additional write within 3s rate window and 30s latency window
    recordTerminalWriteComplete(6000, 12, 0, 11_200)
    const snap2 = getTerminalPerfSnapshot(11_200)
    expect(snap2.pendingWrites).toBe(0)
    expect(snap2.lastWriteLatencyMs).toBe(12)
    expect(snap2.maxWriteLatencyMs30s).toBe(42)
    expect(snap2.rxBytesPerSec).toBe(Math.round(9072 / 3))

    // Switch renderer to DOM and advance past 30s -> old 42ms latency and 3s rate window expire
    recordTerminalRenderer('dom')
    recordTerminalWriteComplete(900, 6, 0, 45_000)
    const snap3 = getTerminalPerfSnapshot(45_000)
    expect(snap3.renderer).toBe('dom')
    expect(snap3.maxWriteLatencyMs30s).toBe(6)
    expect(snap3.rxBytesPerSec).toBe(300)
  })
})

describe('browserPerfMonitor', () => {
  test('recordSyntheticLongTask and getLongTaskStats maintain 30s sliding window', () => {
    recordSyntheticLongTask(120, 1_000)
    recordSyntheticLongTask(450, 5_000)

    expect(getLongTaskStats(8_000)).toEqual({
      longTaskCount30s: 2,
      maxLongTaskMs30s: 450,
      lastLongTaskAgeMs: 3_000,
    })

    // At 34_000, cutoff is 4_000 -> 120ms task at 1_000 expires, 450ms task at 5_000 remains
    expect(getLongTaskStats(34_000)).toEqual({
      longTaskCount30s: 1,
      maxLongTaskMs30s: 450,
      lastLongTaskAgeMs: 29_000,
    })

    // At 36_000, cutoff is 6_000 -> all tasks expired
    expect(getLongTaskStats(36_000)).toEqual({
      longTaskCount30s: 0,
      maxLongTaskMs30s: 0,
      lastLongTaskAgeMs: null,
    })
  })
})

describe('classifyBottleneck', () => {
  test('classifies all 6 layers (ok, browser, ssh, stream, server, remote-host)', () => {
    // 1. ok
    const ok = classifyBottleneck(makeBottleneckInput())
    expect(ok).toEqual({
      layer: 'ok',
      severity: 'good',
      title: 'Healthy — no bottleneck detected',
      detail: '',
    })

    // 2a. browser warn
    const browserWarn = classifyBottleneck(makeBottleneckInput({
      browser: makeHealthyBrowserPerf({ fps: 24, maxFrameGapMs: 220, maxLongTaskMs30s: 340, longTaskCount30s: 1 }),
    }))
    expect(browserWarn.layer).toBe('browser')
    expect(browserWarn.severity).toBe('warn')
    expect(browserWarn.title).toBe('Browser rendering lag')

    // 2b. browser bad
    const browserBad = classifyBottleneck(makeBottleneckInput({
      browser: makeHealthyBrowserPerf({
        fps: 10,
        maxLongTaskMs30s: 950,
        longTaskCount30s: 3,
        terminal: {
          renderer: 'webgl',
          cols: 220,
          rows: 65,
          pendingWrites: 4,
          lastWriteLatencyMs: 650,
          maxWriteLatencyMs30s: 650,
          rxBytesPerSec: 4096,
        },
      }),
    }))
    expect(browserBad.layer).toBe('browser')
    expect(browserBad.severity).toBe('bad')
    expect(browserBad.title).toBe('Browser rendering stalled')
    expect(browserBad.detail).toContain('WebGL 220×65')

    // 3a. ssh disconnected
    const sshDisconnected = classifyBottleneck(makeBottleneckInput({
      connectionStatus: 'disconnected',
    }))
    expect(sshDisconnected.layer).toBe('ssh')
    expect(sshDisconnected.severity).toBe('bad')
    expect(sshDisconnected.title).toBe('WebSocket disconnected')

    // 3b. ssh unreachable
    const sshUnreachable = classifyBottleneck(makeBottleneckInput({
      diagnostics: makeHealthyDiagnostics({
        controlProbe: { ok: false, rttMs: null, state: 'error', error: 'Connection refused' },
      }),
    }))
    expect(sshUnreachable.layer).toBe('ssh')
    expect(sshUnreachable.severity).toBe('bad')
    expect(sshUnreachable.title).toBe('SSH channel unreachable')

    // 3c. ssh high RTT (warn & bad)
    const sshWarn = classifyBottleneck(makeBottleneckInput({
      wsRttMs: 280,
      diagnostics: makeHealthyDiagnostics({
        controlProbe: { ok: true, rttMs: 1450, state: 'ok' },
      }),
    }))
    expect(sshWarn.layer).toBe('ssh')
    expect(sshWarn.severity).toBe('warn')

    const sshBad = classifyBottleneck(makeBottleneckInput({
      diagnostics: makeHealthyDiagnostics({
        ptyProbe: { ok: true, rttMs: 3400, state: 'ok' },
      }),
    }))
    expect(sshBad.layer).toBe('ssh')
    expect(sshBad.severity).toBe('bad')
    expect(sshBad.title).toBe('SSH latency very high')

    // 4. stream (warn & bad)
    const streamWarn = classifyBottleneck(makeBottleneckInput({
      wsStalls: 2,
      diagnostics: makeHealthyDiagnostics({
        stream: { unackedBytes: 300 * 1024, maxUnackedBytes: 1024 * 1024, wsBufferedBytes: 0 },
      }),
    }))
    expect(streamWarn.layer).toBe('stream')
    expect(streamWarn.severity).toBe('warn')

    const streamBad = classifyBottleneck(makeBottleneckInput({
      wsOverloads: 1,
      diagnostics: makeHealthyDiagnostics({
        outputBytesPerSec: 1.5 * 1024 * 1024,
        stream: { unackedBytes: 700 * 1024, maxUnackedBytes: 1024 * 1024, wsBufferedBytes: 0 },
      }),
    }))
    expect(streamBad.layer).toBe('stream')
    expect(streamBad.severity).toBe('bad')
    expect(streamBad.title).toBe('Terminal output congested')

    // 5. server (warn & bad)
    const serverWarn = classifyBottleneck(makeBottleneckInput({
      diagnostics: makeHealthyDiagnostics({
        server: {
          eventLoopLagMs: 140,
          maxEventLoopLagMs: 160,
          cpuPercent: 85,
          rssBytes: 1.3 * 1024 * 1024 * 1024,
          heapUsedBytes: 256 * 1024 * 1024,
          activeRemoteProxies: 4,
          sqliteProbeMs: 55,
          uptimeSec: 1000,
        },
      }),
    }))
    expect(serverWarn.layer).toBe('server')
    expect(serverWarn.severity).toBe('warn')

    const serverBad = classifyBottleneck(makeBottleneckInput({
      diagnostics: makeHealthyDiagnostics({
        server: {
          eventLoopLagMs: 520,
          maxEventLoopLagMs: 650,
          cpuPercent: 95,
          rssBytes: 2.2 * 1024 * 1024 * 1024,
          heapUsedBytes: 512 * 1024 * 1024,
          activeRemoteProxies: 8,
          sqliteProbeMs: 180,
          uptimeSec: 1000,
        },
      }),
    }))
    expect(serverBad.layer).toBe('server')
    expect(serverBad.severity).toBe('bad')
    expect(serverBad.title).toBe('AgentBoard server overloaded')

    // 6. remote-host (warn & bad)
    const remoteWarn = classifyBottleneck(makeBottleneckInput({
      diagnostics: makeHealthyDiagnostics({
        remoteHost: {
          ok: true,
          probeMs: 40,
          load1: 15,
          cpuCores: 8,
          memUsedPct: 90,
          diskUsedPct: 92,
          tmuxHistoryLines: 50,
          tmuxHistoryLimit: 2000,
          paneCols: 160,
          paneRows: 48,
        },
      }),
    }))
    expect(remoteWarn.layer).toBe('remote-host')
    expect(remoteWarn.severity).toBe('warn')

    const remoteBad = classifyBottleneck(makeBottleneckInput({
      diagnostics: makeHealthyDiagnostics({
        remoteHost: {
          ok: true,
          probeMs: 40,
          load1: 28,
          cpuCores: 8,
          memUsedPct: 96,
          diskUsedPct: 98,
          tmuxHistoryLines: 50,
          tmuxHistoryLimit: 2000,
          paneCols: 160,
          paneRows: 48,
        },
      }),
    }))
    expect(remoteBad.layer).toBe('remote-host')
    expect(remoteBad.severity).toBe('bad')
    expect(remoteBad.title).toBe('Remote host resource critical')
  })

  test('enforces severity score priority across competing bottlenecks', () => {
    // Disconnected (100) beats browser bad (95)
    expect(
      classifyBottleneck(makeBottleneckInput({
        connectionStatus: 'disconnected',
        browser: makeHealthyBrowserPerf({ maxLongTaskMs30s: 900 }),
      })).title,
    ).toBe('WebSocket disconnected')

    // Browser bad (95) beats SSH unreachable (92) and stream bad (90)
    expect(
      classifyBottleneck(makeBottleneckInput({
        wsOverloads: 2,
        browser: makeHealthyBrowserPerf({ maxLongTaskMs30s: 900 }),
        diagnostics: makeHealthyDiagnostics({
          controlProbe: { ok: false, rttMs: null, state: 'error', error: 'timeout' },
        }),
      })).layer,
    ).toBe('browser')

    // SSH unreachable (92) beats stream bad (90)
    expect(
      classifyBottleneck(makeBottleneckInput({
        wsOverloads: 2,
        diagnostics: makeHealthyDiagnostics({
          controlProbe: { ok: false, rttMs: null, state: 'error', error: 'timeout' },
        }),
      })).title,
    ).toBe('SSH channel unreachable')

    // Stream bad (90) beats SSH high RTT bad (88)
    expect(
      classifyBottleneck(makeBottleneckInput({
        wsOverloads: 1,
        diagnostics: makeHealthyDiagnostics({
          ptyProbe: { ok: true, rttMs: 3500, state: 'ok' },
        }),
      })).layer,
    ).toBe('stream')

    // SSH high RTT bad (88) beats server bad (85)
    expect(
      classifyBottleneck(makeBottleneckInput({
        diagnostics: makeHealthyDiagnostics({
          ptyProbe: { ok: true, rttMs: 3500, state: 'ok' },
          server: {
            eventLoopLagMs: 600,
            maxEventLoopLagMs: 700,
            cpuPercent: 90,
            rssBytes: 2.5 * 1024 * 1024 * 1024,
            heapUsedBytes: 512 * 1024 * 1024,
            activeRemoteProxies: 5,
            sqliteProbeMs: 200,
            uptimeSec: 100,
          },
        }),
      })).layer,
    ).toBe('ssh')

    // Server bad (85) beats remote-host bad (82)
    expect(
      classifyBottleneck(makeBottleneckInput({
        diagnostics: makeHealthyDiagnostics({
          server: {
            eventLoopLagMs: 600,
            maxEventLoopLagMs: 700,
            cpuPercent: 90,
            rssBytes: 2.5 * 1024 * 1024 * 1024,
            heapUsedBytes: 512 * 1024 * 1024,
            activeRemoteProxies: 5,
            sqliteProbeMs: 200,
            uptimeSec: 100,
          },
          remoteHost: {
            ok: true,
            probeMs: 20,
            load1: 30,
            cpuCores: 8,
            memUsedPct: 98,
            diskUsedPct: 99,
            tmuxHistoryLines: 0,
            tmuxHistoryLimit: 2000,
            paneCols: 80,
            paneRows: 24,
          },
        }),
      })).layer,
    ).toBe('server')

    // Remote-host bad (82) beats browser warn (65)
    expect(
      classifyBottleneck(makeBottleneckInput({
        browser: makeHealthyBrowserPerf({ fps: 24 }),
        diagnostics: makeHealthyDiagnostics({
          remoteHost: {
            ok: true,
            probeMs: 20,
            load1: 30,
            cpuCores: 8,
            memUsedPct: 98,
            diskUsedPct: 40,
            tmuxHistoryLines: 0,
            tmuxHistoryLimit: 2000,
            paneCols: 80,
            paneRows: 24,
          },
        }),
      })).layer,
    ).toBe('remote-host')
  })
})

describe('ConnectionMenu diagnostics panel integration', () => {
  test('renders bottleneck verdict, browser/server/stream/remote-host sections and preserves probed state across lightweight polls', () => {
    const listeners = new Set<(msg: Record<string, unknown>) => void>()
    const sentMessages: Array<Record<string, unknown>> = []
    const session: Session = {
      id: 'remote:remote-host:ops:@1',
      name: 'ops',
      tmuxWindow: 'ops:@1',
      projectPath: '/tmp/ops',
      status: 'working',
      lastActivity: '',
      createdAt: '',
      source: 'managed',
      remote: true,
      host: 'remote-host',
    }

    recordTerminalRenderer('webgl')
    recordTerminalDimensions(180, 50)
    recordTerminalWriteComplete(4096, 15, 0)

    let renderer!: TestRenderer.ReactTestRenderer
    act(() => {
      renderer = TestRenderer.create(
        <ConnectionMenu
          session={session}
          sessions={[session]}
          connectionStatus="connected"
          sendMessage={(msg) => {
            sentMessages.push(msg as Record<string, unknown>)
            return true
          }}
          subscribe={(fn) => {
            listeners.add(fn as (msg: Record<string, unknown>) => void)
            return () => listeners.delete(fn as (msg: Record<string, unknown>) => void)
          }}
          onRefreshView={() => {}}
        />,
      )
    })
    renderers.push(renderer)

    const emit = (msg: Record<string, unknown>) => {
      act(() => {
        for (const listener of listeners) listener(msg)
      })
    }

    // Open diagnostics popover -> sends probe: false
    act(() => {
      renderer.root.findByProps({ 'data-testid': 'terminal-connection-chip' }).props.onClick()
    })
    expect(sentMessages[0]).toEqual({
      type: 'terminal-diagnostics-request',
      sessionId: 'remote:remote-host:ops:@1',
      requestId: 1,
      probe: false,
    })

    const lightDiagnostics: TerminalDiagnostics = {
      sessionId: 'remote:remote-host:ops:@1',
      remote: true,
      host: 'remote-host',
      ptyMultiplex: true,
      pooled: true,
      subscribers: 1,
      outputBytesPerSec: 2048,
      hostPooledCount: 1,
      hostOutputBytesPerSec: 2048,
      hostWindows: [],
      canResetHost: true,
      server: {
        eventLoopLagMs: 6,
        maxEventLoopLagMs: 18,
        cpuPercent: 12.4,
        rssBytes: 300 * 1024 * 1024,
        heapUsedBytes: 100 * 1024 * 1024,
        activeRemoteProxies: 5,
        sqliteProbeMs: 1.8,
        uptimeSec: 600,
      },
      stream: {
        unackedBytes: 2048,
        maxUnackedBytes: 1024 * 1024,
        wsBufferedBytes: 0,
      },
      measuredAt: Date.now(),
    }

    emit({
      type: 'terminal-diagnostics',
      requestId: 1,
      diagnostics: lightDiagnostics,
    })

    expect(renderer.root.findByProps({ 'data-testid': 'connection-bottleneck-verdict' })).toBeDefined()
    expect(renderer.root.findByProps({ 'data-testid': 'diag-browser-section' })).toBeDefined()
    expect(renderer.root.findByProps({ 'data-testid': 'diag-server-section' })).toBeDefined()
    expect(textContent(renderer.root.findByProps({ 'data-testid': 'diag-stream-backlog' }))).toBe('2 KB / 1 MB')
    expect(renderer.root.findAllByProps({ 'data-testid': 'diag-remote-host-section' })).toHaveLength(0)

    // Click Test latency -> probe: true
    act(() => {
      renderer.root.findByProps({ 'data-testid': 'connection-test-latency' }).props.onClick()
    })
    expect(sentMessages[1]).toEqual({
      type: 'terminal-diagnostics-request',
      sessionId: 'remote:remote-host:ops:@1',
      requestId: 2,
      probe: true,
    })

    const remoteHost: RemoteHostHealthSnapshot = {
      ok: true,
      probeMs: 44,
      load1: 1.75,
      cpuCores: 8,
      memUsedPct: 62.5,
      diskUsedPct: 48,
      tmuxHistoryLines: 4,
      tmuxHistoryLimit: 2000,
      paneCols: 180,
      paneRows: 50,
    }
    emit({
      type: 'terminal-diagnostics',
      requestId: 2,
      diagnostics: {
        ...lightDiagnostics,
        controlProbe: { ok: true, rttMs: 18, state: 'ok' },
        ptyProbe: { ok: true, rttMs: 26, state: 'ok' },
        remoteHost,
      },
    })

    expect(textContent(renderer.root.findByProps({ 'data-testid': 'diag-ctl-probe' }))).toBe('18 ms')
    expect(textContent(renderer.root.findByProps({ 'data-testid': 'diag-pty-probe' }))).toBe('26 ms')
    expect(renderer.root.findByProps({ 'data-testid': 'diag-remote-host-section' })).toBeDefined()
    expect(textContent(renderer.root.findByProps({ 'data-testid': 'diag-remote-load' }))).toBe('1.75 / 8c')
    expect(textContent(renderer.root.findByProps({ 'data-testid': 'diag-remote-memdisk' }))).toBe('62.5% · 48%')
    expect(textContent(renderer.root.findByProps({ 'data-testid': 'diag-remote-tmux' }))).toBe('4 / 2000 (180×50)')

    // Trigger 2s lightweight poll (probe: false) and confirm probed fields remain intact
    const diagPollInterval = intervals.find((i) => i.interval === 2_000)
    expect(diagPollInterval).toBeDefined()
    act(() => {
      diagPollInterval!.callback()
    })
    expect(sentMessages[2]).toEqual({
      type: 'terminal-diagnostics-request',
      sessionId: 'remote:remote-host:ops:@1',
      requestId: 3,
      probe: false,
    })

    emit({
      type: 'terminal-diagnostics',
      requestId: 3,
      diagnostics: {
        ...lightDiagnostics,
        stream: {
          unackedBytes: 4096,
          maxUnackedBytes: 1024 * 1024,
          wsBufferedBytes: 0,
        },
      },
    })

    expect(textContent(renderer.root.findByProps({ 'data-testid': 'diag-stream-backlog' }))).toBe('4 KB / 1 MB')
    expect(textContent(renderer.root.findByProps({ 'data-testid': 'diag-ctl-probe' }))).toBe('18 ms')
    expect(textContent(renderer.root.findByProps({ 'data-testid': 'diag-pty-probe' }))).toBe('26 ms')
    expect(renderer.root.findByProps({ 'data-testid': 'diag-remote-host-section' })).toBeDefined()
    expect(textContent(renderer.root.findByProps({ 'data-testid': 'diag-remote-load' }))).toBe('1.75 / 8c')
  })
})
