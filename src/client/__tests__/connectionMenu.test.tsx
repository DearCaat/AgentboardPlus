import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import TestRenderer, { act } from 'react-test-renderer'
import type { ClientMessage, ServerMessage, Session, TerminalDiagnostics } from '@shared/types'
import ConnectionMenu from '../components/ConnectionMenu'
import { WebSocketManager } from '../hooks/useWebSocket'
import { useLocale } from '../locale'
import { useSessionOrganizationStore } from '../stores/sessionOrganizationStore'
import { useSessionStore } from '../stores/sessionStore'

class FakeWebSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  static instances: FakeWebSocket[] = []

  readyState = FakeWebSocket.CONNECTING
  allSent: string[] = []
  get sent() {
    return this.allSent.filter((raw) => JSON.parse(raw).type !== 'terminal-resume')
  }
  bufferedAmount = 0
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null

  constructor(public url: string) {
    FakeWebSocket.instances.push(this)
  }

  send(data: string) {
    this.allSent.push(data)
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED
    this.onclose?.({ code: 1000, reason: '', wasClean: true } as CloseEvent)
  }

  triggerOpen() {
    this.readyState = FakeWebSocket.OPEN
    this.onopen?.()
    this.onmessage?.({ data: JSON.stringify({ type: 'server-config', catalogVersion: 2 }) })
  }

  triggerMessage(payload: string) {
    this.onmessage?.({ data: payload })
  }
}

type TimerEntry = { id: number; callback: () => void; delay: number }
type IntervalEntry = { id: number; callback: () => void; interval: number }

const globalAny = globalThis as typeof globalThis & {
  window?: unknown
  WebSocket?: unknown
  document?: unknown
}
const originalWindow = globalAny.window
const originalWebSocket = globalAny.WebSocket
const originalDocument = globalAny.document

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

const remoteSessionA: Session = {
  id: 'sess-1',
  name: 'alpha',
  tmuxWindow: 'board:@1',
  projectPath: '/tmp/alpha',
  status: 'working',
  lastActivity: '2024-01-01T00:00:00.000Z',
  createdAt: '2024-01-01T00:00:00.000Z',
  source: 'managed',
  remote: true,
  host: 'remote-host',
}

const remoteSessionB: Session = {
  id: 'sess-2',
  name: 'beta',
  tmuxWindow: 'board:@2',
  projectPath: '/tmp/beta',
  status: 'waiting',
  lastActivity: '2024-01-01T00:00:00.000Z',
  createdAt: '2024-01-01T00:00:00.000Z',
  source: 'managed',
  remote: true,
  host: 'remote-host',
}

beforeEach(() => {
  timers = []
  intervals = []
  nextTimerId = 1
  FakeWebSocket.instances = []
  globalAny.window = makeWindowMock()
  globalAny.document = makeDocumentMock()
  globalAny.WebSocket = FakeWebSocket as unknown as typeof WebSocket
  useLocale.setState({ locale: 'en' })
  useSessionStore.setState({ wsRttMs: null })
  useSessionOrganizationStore.setState({ organization: { groups: [], sessions: {} } })
})

afterEach(() => {
  for (const renderer of renderers.splice(0)) {
    act(() => renderer.unmount())
  }
  useLocale.setState({ locale: 'en' })
  useSessionStore.setState({ wsRttMs: null })
  useSessionOrganizationStore.setState({ organization: { groups: [], sessions: {} } })
  globalAny.window = originalWindow
  globalAny.document = originalDocument
  globalAny.WebSocket = originalWebSocket
})

describe('WebSocketManager RTT tracking', () => {
  test('subscribeRtt and getWsRttMs update on matching pong and reset to null on disconnect', () => {
    const manager = new WebSocketManager()
    const rttEvents: Array<number | null> = []
    const unsubscribe = manager.subscribeRtt((rtt) => rttEvents.push(rtt))

    expect(manager.getWsRttMs()).toBeNull()
    expect(rttEvents).toEqual([null])

    manager.connect()
    const ws = FakeWebSocket.instances[0]!
    ws.triggerOpen()

    // Trigger heartbeat ping
    for (const entry of intervals) entry.callback()
    const pingFrame = ws.sent.map((raw) => JSON.parse(raw)).find((msg) => msg.type === 'ping')
    expect(pingFrame).toBeDefined()

    // Mismatched pong seq must not update RTT
    ws.triggerMessage(JSON.stringify({ type: 'pong', seq: pingFrame.seq + 99 }))
    expect(manager.getWsRttMs()).toBeNull()

    // Matching pong seq populates RTT
    ws.triggerMessage(JSON.stringify({ type: 'pong', seq: pingFrame.seq }))
    const measured = manager.getWsRttMs()
    expect(typeof measured).toBe('number')
    expect(measured!).toBeGreaterThanOrEqual(0)
    expect(rttEvents[rttEvents.length - 1]).toBe(measured)

    // Disconnect clears RTT back to null
    manager.disconnect()
    expect(manager.getWsRttMs()).toBeNull()
    expect(rttEvents[rttEvents.length - 1]).toBeNull()

    unsubscribe()
  })
})

describe('ConnectionMenu', () => {
  function setupMenu(overrides: Partial<Parameters<typeof ConnectionMenu>[0]> = {}) {
    const sentMessages: ClientMessage[] = []
    const listeners = new Set<(message: ServerMessage) => void>()
    let subscribeCalls = 0
    const onRefreshView = mock(() => {})

    useSessionStore.setState({ wsRttMs: 42 })

    let renderer!: TestRenderer.ReactTestRenderer
    act(() => {
      renderer = TestRenderer.create(
        <ConnectionMenu
          session={remoteSessionA}
          sessions={[remoteSessionA, remoteSessionB]}
          connectionStatus="connected"
          sendMessage={(msg) => {
            sentMessages.push(msg)
            return true
          }}
          subscribe={(listener) => {
            subscribeCalls += 1
            listeners.add(listener)
            return () => listeners.delete(listener)
          }}
          onRefreshView={onRefreshView}
          {...overrides}
        />
      )
    })
    renderers.push(renderer)

    const emit = (message: ServerMessage) => {
      act(() => {
        for (const listener of listeners) listener(message)
      })
    }

    return { renderer, sentMessages, emit, onRefreshView, getSubscribeCalls: () => subscribeCalls }
  }

  test('opens popover, loads diagnostics, probes SSH latency, refreshes view, rebuilds terminal, and confirms host SSH reset', () => {
    const { renderer, sentMessages, emit, onRefreshView, getSubscribeCalls } = setupMenu()

    // Does not subscribe until opened
    expect(getSubscribeCalls()).toBe(0)

    const chip = renderer.root.findByProps({ 'data-testid': 'terminal-connection-chip' })
    act(() => {
      chip.props.onClick()
    })

    expect(getSubscribeCalls()).toBe(1)
    expect(renderer.root.findByProps({ 'data-testid': 'terminal-connection-popover' })).toBeDefined()
    expect(sentMessages).toEqual([
      {
        type: 'terminal-diagnostics-request',
        sessionId: 'sess-1',
        requestId: 1,
        probe: false,
      },
    ])
    expect(textContent(renderer.root.findByProps({ 'data-testid': 'diag-ws-rtt' }))).toBe('42 ms')

    const initialDiagnostics: TerminalDiagnostics = {
      sessionId: 'sess-1',
      remote: true,
      host: 'remote-host',
      ptyMultiplex: true,
      pooled: true,
      subscribers: 1,
      outputBytesPerSec: 1536,
      hostPooledCount: 2,
      hostOutputBytesPerSec: 2048,
      hostWindows: [
        {
          sessionId: 'sess-1',
          tmuxWindow: 'board:@1',
          subscribers: 1,
          outputBytesPerSec: 1536,
          lastOutputAgeMs: 100,
          idleMs: null,
        },
        {
          sessionId: 'sess-2',
          tmuxWindow: 'board:@2',
          subscribers: 0,
          outputBytesPerSec: 512,
          lastOutputAgeMs: 500,
          idleMs: 30_000,
        },
      ],
      canResetHost: true,
      measuredAt: Date.now(),
    }

    emit({
      type: 'terminal-diagnostics',
      requestId: 1,
      diagnostics: initialDiagnostics,
    })

    expect(textContent(renderer.root.findByProps({ 'data-testid': 'diag-ws-rtt' }))).toMatch(/^\d+ ms$/)
    const poolText = textContent(renderer.root.findByProps({ 'data-testid': 'diag-host-pool' }))
    expect(poolText).toContain('2 windows')
    expect(poolText).toContain('2.0 KB/s')

    const popoverText = textContent(renderer.root.findByProps({ 'data-testid': 'terminal-connection-popover' }))
    expect(popoverText).toContain('alpha (current)')
    expect(popoverText).toContain('1.5 KB/s')
    expect(popoverText).toContain('beta')
    expect(popoverText).toContain('512 B/s')
    expect(popoverText).toContain('idle 30s')

    // Click Test latency -> probe: true
    const testLatencyBtn = renderer.root.findByProps({ 'data-testid': 'connection-test-latency' })
    act(() => {
      testLatencyBtn.props.onClick()
    })
    expect(sentMessages[1]).toEqual({
      type: 'terminal-diagnostics-request',
      sessionId: 'sess-1',
      requestId: 2,
      probe: true,
    })

    emit({
      type: 'terminal-diagnostics',
      requestId: 2,
      diagnostics: {
        ...initialDiagnostics,
        controlProbe: { ok: true, rttMs: 18, state: 'ok' },
        ptyProbe: { ok: true, rttMs: 24, state: 'ok' },
      },
    })
    expect(textContent(renderer.root.findByProps({ 'data-testid': 'diag-ctl-probe' }))).toBe('18 ms')
    expect(textContent(renderer.root.findByProps({ 'data-testid': 'diag-pty-probe' }))).toBe('24 ms')

    // Click Refresh view -> calls onRefreshView
    const refreshBtn = renderer.root.findByProps({ 'data-testid': 'connection-refresh-view' })
    act(() => {
      refreshBtn.props.onClick()
    })
    expect(onRefreshView).toHaveBeenCalledTimes(1)

    // Click Rebuild terminal -> sends scope: 'window', calls onRefreshView when ok: true
    const rebuildBtn = renderer.root.findByProps({ 'data-testid': 'connection-rebuild-terminal' })
    act(() => {
      rebuildBtn.props.onClick()
    })
    expect(sentMessages[2]).toEqual({
      type: 'terminal-reconnect',
      sessionId: 'sess-1',
      requestId: 3,
      scope: 'window',
    })
    expect(onRefreshView).toHaveBeenCalledTimes(1)

    emit({
      type: 'terminal-reconnect-result',
      requestId: 3,
      sessionId: 'sess-1',
      scope: 'window',
      ok: true,
      affectedSessions: 1,
    })
    expect(onRefreshView).toHaveBeenCalledTimes(2)

    // Click Reset host SSH -> shows confirmation box first, sends scope: 'host' only after confirm
    const resetHostBtn = renderer.root.findByProps({ 'data-testid': 'connection-reset-host' })
    act(() => {
      resetHostBtn.props.onClick()
    })
    expect(renderer.root.findByProps({ 'data-testid': 'connection-reset-host-confirm-box' })).toBeDefined()
    expect(sentMessages).toHaveLength(3)

    const confirmResetBtn = renderer.root.findByProps({ 'data-testid': 'connection-reset-host-confirm' })
    act(() => {
      confirmResetBtn.props.onClick()
    })
    expect(sentMessages[3]).toEqual({
      type: 'terminal-reconnect',
      sessionId: 'sess-1',
      requestId: 4,
      scope: 'host',
    })
  })

  test('hides Reset host SSH button when canResetHost is false', () => {
    const { renderer, emit } = setupMenu()

    act(() => {
      renderer.root.findByProps({ 'data-testid': 'terminal-connection-chip' }).props.onClick()
    })

    emit({
      type: 'terminal-diagnostics',
      requestId: 1,
      diagnostics: {
        sessionId: 'sess-1',
        remote: true,
        host: 'remote-host',
        ptyMultiplex: true,
        pooled: true,
        subscribers: 1,
        outputBytesPerSec: 0,
        hostPooledCount: 1,
        hostOutputBytesPerSec: 0,
        hostWindows: [],
        canResetHost: false,
        measuredAt: Date.now(),
      },
    })

    expect(renderer.root.findAllByProps({ 'data-testid': 'connection-reset-host' })).toHaveLength(0)
  })
})
