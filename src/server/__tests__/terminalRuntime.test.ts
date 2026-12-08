import { afterEach, expect, test } from 'bun:test'
import type { Session } from '../../shared/types'
import type { ITerminalProxy, TerminalProxyOptions } from '../terminal'
import { TerminalRuntime, createTerminalPeerData, type TerminalPeer } from '../relay/terminalRuntime'
import { parseRelayBuffers } from '../relay/terminalRuntimeClipboard'
import { config } from '../config'
import { TerminalLeases } from '../relay/leases'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(yes => { resolve = yes })
  return { promise, resolve }
}

class Proxy implements ITerminalProxy {
  started = false
  starts = 0
  disposed = false
  physical = ''
  switches: string[] = []
  writes: Array<{ target: string; data: string }> = []
  pastes: string[] = []
  dimensions: number[][] = []
  sizing: boolean[] = []
  beforeStart: Promise<void> | null = null
  afterSwitch: Promise<void> | null = null
  queue = Promise.resolve(true)
  constructor(readonly options: TerminalProxyOptions) {}
  async start() { await this.beforeStart; if (!this.started) { this.started = true; this.starts++ } }
  switchTo(target: string, onReady?: () => void) {
    const hold = this.afterSwitch
    this.afterSwitch = null
    this.queue = this.queue.then(async () => {
      this.physical = target
      this.switches.push(target)
      await hold
      onReady?.()
      this.options.onData(`redraw:${target}`)
      return true
    })
    return this.queue
  }
  ensureEffectiveTarget(target: string) { return target }
  write(data: string) { this.writes.push({ target: this.physical, data }) }
  paste(data: string) { this.pastes.push(data) }
  resize(cols: number, rows: number) { this.dimensions.push([cols, rows]) }
  async setSizeParticipation(value: boolean) { this.sizing.push(value) }
  async dispose() { this.disposed = true; this.options.onExit?.() }
  isReady() { return this.started && !this.disposed }
  getClientTty() { return 'test-tty' }
  getCurrentWindow() { return this.physical }
  getSessionName() { return 'test-relay' }
  getMode(): 'pty' { return 'pty' }
}

const active: Array<{ runtime: TerminalRuntime; peer: TerminalPeer }> = []
afterEach(async () => {
  for (const value of active.splice(0)) {
    await value.runtime.dispose(value.peer)
    await value.runtime.shutdown()
  }
})

function fixture() {
  const sessions = new Map<string, Session>(['A', 'B'].map((id, i) => [id, {
    id, name: id, tmuxWindow: `board:@${i}`, projectPath: '/tmp', status: 'unknown', lastActivity: '', createdAt: '', source: 'managed',
  }]))
  const messages: Array<Record<string, unknown>> = []
  const proxies: Proxy[] = []
  const submissions: string[] = []
  const clipboard: string[] = []
  const copyChecks: string[] = []
  const copyCancels: string[] = []
  let startupHold: Promise<void> | null = null
  let captureHold: Promise<void> | null = null
  let cancelHold: Promise<void> = Promise.resolve()
  const peer: TerminalPeer = { data: createTerminalPeerData('test'), readyState: 1, send: raw => messages.push(JSON.parse(raw)) }
  const runtime = new TerminalRuntime({
    getSession: id => sessions.get(id),
    createProxy: options => { const proxy = new Proxy(options); proxy.beforeStart = startupHold; proxies.push(proxy); return proxy },
    capture: async target => { await captureHold; return `snapshot:${target}` },
    cancelCopyMode: (_peer, session) => { copyCancels.push(session.id); return cancelHold },
    checkCopyMode: async (_peer, session) => { copyChecks.push(session.id) },
    onSubmit: id => submissions.push(id),
    clipboard: { start: (_peer, session) => clipboard.push(`start:${session.id}`), stop: () => clipboard.push('stop'), arm: () => clipboard.push('arm') },
  })
  active.push({ runtime, peer })
  const attach = (id: string, attachId: number) => runtime.handle(peer, { type: 'terminal-attach', sessionId: id, attachId, cols: 80, rows: 24 })
  const input = (id: string, attachId: number, data = 'input') => runtime.handle(peer, { type: 'terminal-input', sessionId: id, attachId, data })
  return { sessions, messages, proxies, submissions, clipboard, copyChecks, copyCancels, peer, runtime, attach, input, holdStart: (hold: Promise<void> | null) => { startupHold = hold }, holdCapture: (hold: Promise<void> | null) => { captureHold = hold }, holdCancel: (hold: Promise<void>) => { cancelHold = hold } }
}

async function until(predicate: () => boolean) {
  for (let i = 0; i < 100; i++) { if (predicate()) return; await Bun.sleep(1) }
  throw new Error('Runtime did not reach expected state')
}

test('ready follows snapshot and verified redraw; early and stale input are rejected', async () => {
  const f = fixture(), capture = deferred()
  f.holdCapture(capture.promise)
  f.attach('A', 1)
  f.input('A', 1, 'early')
  capture.resolve()
  await until(() => f.peer.data.inputReady)
  expect(f.proxies[0].writes).toEqual([])
  expect(f.messages.map(m => m.type)).toEqual(['terminal-output', 'terminal-output', 'terminal-ready'])
  expect(f.messages.every(m => m.attachId === 1)).toBe(true)
  f.input('A', 0, 'old'); f.input('B', 1, 'wrong-target'); f.input('A', 1, 'current')
  expect(f.proxies[0].writes).toEqual([{ target: 'board:@0', data: 'current' }])
})

test('retained observer is reverified after replacement interrupts physical switch', async () => {
  const f = fixture()
  f.attach('A', 1)
  await until(() => f.peer.data.inputReady)
  const proxy = f.proxies[0], switched = deferred()
  proxy.afterSwitch = switched.promise
  f.attach('B', 2)
  await until(() => proxy.physical === 'board:@1')
  f.runtime.suspend(f.peer)
  f.attach('A', 3)
  f.input('A', 3, 'too-soon')
  switched.resolve()
  await until(() => f.peer.data.inputReady)
  expect(proxy.physical).toBe('board:@0')
  expect(proxy.switches).toEqual(['board:@0', 'board:@1', 'board:@0'])
  expect(proxy.starts).toBe(1)
  expect(f.messages.filter(m => m.type === 'terminal-ready').map(m => m.attachId)).toEqual([1, 3])
  f.input('B', 2, 'old-owner'); f.input('A', 3, 'current-owner')
  expect(proxy.writes).toEqual([{ target: 'board:@0', data: 'current-owner' }])
})

test('rapid A-B-A cannot publish an earlier A as the current attachment', async () => {
  const f = fixture(), capture = deferred()
  f.holdCapture(capture.promise)
  f.attach('A', 1); f.attach('B', 2); f.attach('A', 3)
  capture.resolve()
  await until(() => f.peer.data.inputReady)
  expect(f.messages.filter(m => m.type === 'terminal-ready').map(m => m.attachId)).toEqual([3])
  f.input('A', 1, 'obsolete-A')
  expect(f.proxies[0].writes).toHaveLength(0)
})

test('disposal fences pending output and destroys only the observer', async () => {
  const f = fixture()
  f.attach('A', 1)
  await until(() => f.peer.data.inputReady)
  const proxy = f.proxies[0]
  await f.runtime.dispose(f.peer)
  f.messages.length = 0
  proxy.options.onData('late output'); proxy.options.onExit?.()
  expect(f.messages).toHaveLength(0)
  expect(proxy.disposed).toBe(true)
  expect(f.sessions.size).toBe(2)
})

test('paste preserves multiline text without triggering submit; resize and stale commands are gated', async () => {
  const f = fixture()
  f.attach('A', 1)
  await until(() => f.peer.data.inputReady)
  f.runtime.handle(f.peer, { type: 'terminal-paste', sessionId: 'A', attachId: 1, data: 'one\ntwo' })
  expect(f.proxies[0].pastes).toEqual(['one\ntwo'])
  expect(f.submissions).toEqual([])
  f.input('A', 1, '\r')
  expect(f.submissions).toEqual(['A'])
  f.runtime.handle(f.peer, { type: 'terminal-resize', sessionId: 'A', attachId: 0, cols: 9, rows: 9 })
  f.runtime.handle(f.peer, { type: 'terminal-resize', sessionId: 'A', attachId: 1, cols: -1, rows: 9 })
  f.runtime.handle(f.peer, { type: 'terminal-resize', sessionId: 'A', attachId: 1, cols: 90, rows: 30 })
  expect(f.proxies[0].dimensions).toEqual([[80, 24], [90, 30]])
})

test('catalog target override and deleted target cannot become input-ready', async () => {
  const f = fixture()
  f.runtime.handle(f.peer, { type: 'terminal-attach', sessionId: 'A', attachId: 1, tmuxTarget: 'board:@1' })
  expect(f.messages[0].type).toBe('terminal-error')
  expect(f.proxies).toHaveLength(0)
  const capture = deferred()
  f.holdCapture(capture.promise)
  f.attach('A', 2)
  await until(() => f.proxies.length === 1)
  f.sessions.delete('A')
  capture.resolve()
  await until(() => f.messages.length > 1)
  expect(f.peer.data.inputReady).toBe(false)
  expect(f.messages.some(m => m.type === 'terminal-ready')).toBe(false)
})

test('copy-mode cancellation precedes queued typing; a disconnect drops that queued input', async () => {
  const f = fixture(), cancel = deferred()
  f.attach('A', 1)
  await until(() => f.peer.data.inputReady)
  f.holdCancel(cancel.promise)
  f.runtime.handle(f.peer, { type: 'tmux-cancel-copy-mode', sessionId: 'A', attachId: 1 })
  f.input('A', 1, 'first'); f.input('A', 1, 'second')
  expect(f.proxies[0].writes).toHaveLength(0)
  cancel.resolve()
  await until(() => f.proxies[0].writes.length === 2)
  expect(f.proxies[0].writes.map(w => w.data)).toEqual(['first', 'second'])
  const abandoned = deferred()
  f.holdCancel(abandoned.promise)
  f.runtime.handle(f.peer, { type: 'tmux-cancel-copy-mode', sessionId: 'A', attachId: 1 })
  f.input('A', 1, 'abandoned')
  f.runtime.suspend(f.peer)
  f.attach('B', 2)
  abandoned.resolve()
  await until(() => f.peer.data.inputReady)
  f.input('B', 2, 'new-target')
  expect(f.proxies[0].writes).toEqual([
    { target: 'board:@0', data: 'first' }, { target: 'board:@0', data: 'second' }, { target: 'board:@1', data: 'new-target' },
  ])
})

test('remote attach restrictions apply before proxy construction', () => {
  const f = fixture(), previous = config.remoteAllowAttach
  config.remoteAllowAttach = false
  try {
    f.sessions.set('A', { ...f.sessions.get('A')!, remote: true, host: 'example' })
    f.attach('A', 1)
    expect(f.proxies).toHaveLength(0)
    expect(f.messages[0].type).toBe('terminal-error')
  } finally { config.remoteAllowAttach = previous }
})

test('local to remote switch replaces the observer and preserves SSH input policy', async () => {
  const f = fixture(), previous = config.remoteAllowAttach
  config.remoteAllowAttach = true
  try {
    f.attach('A', 1)
    await until(() => f.peer.data.inputReady)
    const local = f.proxies[0]
    f.sessions.set('B', { ...f.sessions.get('B')!, remote: true, host: 'remote-host' })
    f.attach('B', 2)
    await until(() => f.peer.data.inputReady)
    expect(local.disposed).toBe(true)
    expect(f.proxies[1].options.host).toBe('remote-host')
    expect(f.peer.data.terminalHost).toBe('remote-host')
    f.messages.length = 0
    local.options.onData('old local bytes'); local.options.onExit?.()
    expect(f.messages).toHaveLength(0)
    f.input('B', 2, '\r')
    expect(f.proxies[1].writes).toEqual([{ target: 'board:@1', data: '\r' }])
    expect(f.submissions).toEqual([])
  } finally { config.remoteAllowAttach = previous }
})

test('a proxy that declines a switch cannot publish ready', async () => {
  const f = fixture(), capture = deferred()
  f.holdCapture(capture.promise)
  f.attach('A', 1)
  await until(() => f.proxies.length === 1)
  f.proxies[0].switchTo = async () => false
  capture.resolve()
  await until(() => f.messages.some(m => m.type === 'terminal-error'))
  expect(f.peer.data.inputReady).toBe(false)
  expect(f.messages.some(m => m.type === 'terminal-ready')).toBe(false)
})

test('clipboard summary ordering retains automatic-buffer creation semantics', () => {
  const result = parseRelayBuffers('buffer0001\t10\t500\nbuffer0002\t10\t2\nnamed999\t10\t1\nbad\tno\t3\n')
  expect(result.map(b => b.name)).toEqual(['buffer0002', 'buffer0001', 'named999'])
})

test('catalog remap after ready fences every scoped operation against attached identity', async () => {
  const operations = ['input', 'paste', 'resize', 'check', 'cancel', 'output'] as const
  const changes: Array<Partial<Session>> = [{ tmuxWindow: 'board:@9' }, { host: 'other-host' }, { remote: true }]
  for (const change of changes) {
    for (const operation of operations) {
      const f = fixture()
      f.attach('A', 1)
      await until(() => f.peer.data.inputReady)
      f.messages.length = 0
      f.sessions.set('A', { ...f.sessions.get('A')!, ...change })
      if (operation === 'input') f.input('A', 1, 'wrong-identity')
      if (operation === 'paste') f.runtime.handle(f.peer, { type: 'terminal-paste', sessionId: 'A', attachId: 1, data: 'wrong-identity' })
      if (operation === 'resize') f.runtime.handle(f.peer, { type: 'terminal-resize', sessionId: 'A', attachId: 1, cols: 99, rows: 30 })
      if (operation === 'check') f.runtime.handle(f.peer, { type: 'tmux-check-copy-mode', sessionId: 'A', attachId: 1 })
      if (operation === 'cancel') f.runtime.handle(f.peer, { type: 'tmux-cancel-copy-mode', sessionId: 'A', attachId: 1 })
      if (operation === 'output') f.proxies[0].options.onData('obsolete-output')
      await Bun.sleep(0)
      expect(f.proxies[0].writes).toHaveLength(0)
      expect(f.proxies[0].pastes).toHaveLength(0)
      expect(f.proxies[0].dimensions).toEqual([[80, 24]])
      expect(f.copyChecks).toHaveLength(0)
      expect(f.copyCancels).toHaveLength(0)
      expect(f.messages.some(m => m.type === 'terminal-output')).toBe(false)
      expect(f.peer.data.inputReady).toBe(false)
    }
  }
})

test('pending input and copy cancellation cannot act after a catalog remap', async () => {
  const f = fixture(), cancel = deferred()
  f.attach('A', 1)
  await until(() => f.peer.data.inputReady)
  f.holdCancel(cancel.promise)
  f.runtime.handle(f.peer, { type: 'tmux-cancel-copy-mode', sessionId: 'A', attachId: 1 })
  await until(() => f.copyCancels.length === 1)
  f.input('A', 1, 'queued-before-remap')
  f.runtime.handle(f.peer, { type: 'tmux-cancel-copy-mode', sessionId: 'A', attachId: 1 })
  f.sessions.set('A', { ...f.sessions.get('A')!, tmuxWindow: 'board:@9' })
  cancel.resolve()
  await until(() => !f.peer.data.inputReady)
  expect(f.proxies[0].writes).toHaveLength(0)
  expect(f.copyCancels).toHaveLength(1)
})

test('in-place catalog mutation during capture cannot redefine the captured identity', async () => {
  const f = fixture(), capture = deferred()
  f.holdCapture(capture.promise)
  f.attach('A', 1)
  await until(() => f.proxies.length === 1)
  f.sessions.get('A')!.tmuxWindow = 'board:@9'
  capture.resolve()
  await until(() => f.messages.some(m => m.type === 'terminal-error'))
  expect(f.messages.some(m => m.type === 'terminal-ready' || m.type === 'terminal-output')).toBe(false)
  expect(f.peer.data.inputReady).toBe(false)
})


test('reopening the same SSH window shares pending startup and only the latest becomes ready', async () => {
  const allowed = config.remoteAllowAttach
  config.remoteAllowAttach = true
  const f = fixture(), start = deferred()
  try {
    for (const session of f.sessions.values()) { session.remote = true; session.host = 'same-host' }
    f.holdStart(start.promise)
    f.attach('A', 1)
    f.attach('A', 2)
    expect(f.proxies).toHaveLength(1)
    start.resolve()
    await until(() => f.peer.data.inputReady)
    expect(f.proxies[0].disposed).toBe(false)
    expect(f.proxies[0].switches).toEqual(['board:@0'])
    expect(f.messages.filter(m => m.type === 'terminal-ready').map(m => m.sessionId)).toEqual(['A'])
  } finally { start.resolve(); config.remoteAllowAttach = allowed }
})

test('close while history capture is pending never switches the disposed observer', async () => {
  const f = fixture(), capture = deferred()
  f.holdCapture(capture.promise)
  f.attach('A', 1)
  await until(() => f.proxies.length === 1 && f.proxies[0].started)
  await f.runtime.dispose(f.peer)
  capture.resolve()
  await Bun.sleep(5)
  expect(f.proxies[0].switches).toEqual([])
  expect(f.messages.some(m => m.type === 'terminal-ready')).toBe(false)
})

test('returning to an SSH window replays live background output and keeps its channel without SSH sizing round-trips', async () => {
  const allowed = config.remoteAllowAttach
  config.remoteAllowAttach = true
  const f = fixture()
  try {
    f.sessions.get('A')!.remote = true; f.sessions.get('A')!.host = 'host-A'
    f.sessions.get('B')!.remote = true; f.sessions.get('B')!.host = 'host-A'
    f.attach('A', 1); await until(() => f.peer.data.inputReady)
    f.attach('B', 2); await until(() => f.peer.data.inputReady)
    const [first, second] = f.proxies
    expect(first.options.initialSizeParticipation).toBe(true)
    expect(first.sizing).toEqual([])
    f.messages.length = 0
    first.options.onData('background-output')
    expect(f.messages).toHaveLength(0)

    f.attach('A', 3); await until(() => f.peer.data.inputReady)
    f.input('A', 3, 'back on A')
    expect(f.proxies).toHaveLength(2)
    expect(first.starts).toBe(1)
    expect(first.switches).toEqual(['board:@0'])
    const restoredScreen = f.messages
      .filter(message => message.type === 'terminal-output' && message.attachId === 3)
      .map(message => message.data).join('')
    expect(restoredScreen).toContain('background-output')
    expect(restoredScreen).not.toContain('redraw:board:@1')
    expect(first.sizing).toEqual([])
    expect(first.writes).toEqual([{ target: 'board:@0', data: 'back on A' }])
    expect(second.sizing).toEqual([])
    expect(second.disposed).toBe(false)

    f.messages.length = 0
    second.options.onExit?.()
    expect(second.disposed).toBe(true)
    expect(f.messages).toHaveLength(0)
    f.attach('B', 4); await until(() => f.peer.data.inputReady)
    expect(f.proxies).toHaveLength(3)
    expect(f.proxies[2].options.sessionName).not.toBe(second.options.sessionName)
    await f.runtime.dispose(f.peer)
    expect(first.disposed).toBe(false)
    expect(f.proxies[2].disposed).toBe(false)
    await f.runtime.shutdown()
    expect(f.proxies.every(proxy => proxy.disposed)).toBe(true)
  } finally { config.remoteAllowAttach = allowed }
})

test('switching through five windows keeps every SSH channel in the global pool across peer disposal', async () => {
  const allowed = config.remoteAllowAttach
  config.remoteAllowAttach = true
  const f = fixture()
  try {
    const base = f.sessions.get('A')!
    for (let i = 0; i < 5; i++) {
      const id = String.fromCharCode(65 + i)
      f.sessions.set(id, { ...base, id, remote: true, host: 'host-A' })
    }
    const attach = async (id: string, attachId: number) => {
      f.attach(id, attachId)
      await until(() => f.peer.data.inputReady && f.peer.data.currentSessionId === id)
    }
    await attach('A', 1); await attach('B', 2); await attach('C', 3)
    await attach('D', 4); await attach('A', 5); await attach('E', 6)
    await attach('B', 7)
    expect(f.proxies).toHaveLength(5)
    expect(f.proxies.every(proxy => proxy.starts === 1 && !proxy.disposed)).toBe(true)
    await f.runtime.dispose(f.peer)
    expect(f.proxies.every(proxy => !proxy.disposed)).toBe(true)
    await f.runtime.shutdown()
    expect(f.proxies.every(proxy => proxy.disposed)).toBe(true)
  } finally { config.remoteAllowAttach = allowed }
})


test('multiple browsers and fresh tabs share one persistent SSH proxy per remote window with <20ms warm snapshot', async () => {
  const allowed = config.remoteAllowAttach
  config.remoteAllowAttach = true
  const proxies: Proxy[] = []
  let captures = 0
  const leases = new TerminalLeases(() => {}, {
    createProxy: options => {
      const proxy = new Proxy(options)
      proxies.push(proxy)
      return proxy
    },
    capture: async target => {
      captures += 1
      return `initial:${target}\r\n`
    },
  })
  function createSocket() {
    const frames: Array<Record<string, unknown>> = []
    let state = 1
    const peer = {
      get readyState() { return state },
      data: { id: crypto.randomUUID(), lease: null, outputSerial: 0, outstandingBytes: 0, outstanding: new Map() },
      getBufferedAmount: () => 0,
      send(payload: string) { frames.push(JSON.parse(payload)); return payload.length },
      close() { state = 3 },
    } as unknown as Parameters<TerminalLeases['handle']>[0]
    return { peer, frames }
  }
  try {
    const sessionId = 'remote:@1'
    const otherWindow = 'remote:@2'
    leases.update([
      { id: sessionId, tmuxWindow: 'board:@1', host: 'remote', remote: true },
      { id: otherWindow, tmuxWindow: 'board:@2', host: 'remote', remote: true },
    ], true)
    const first = createSocket()
    const second = createSocket()
    const attach = async (socket: ReturnType<typeof createSocket>, id: string, attachId: number, cols: number, rows: number) => {
      const t0 = performance.now()
      leases.handle(socket.peer, { type: 'terminal-attach', sessionId: id, attachId, cols, rows })
      await until(() => socket.frames.some(frame => frame.type === 'terminal-ready' && frame.attachId === attachId))
      return performance.now() - t0
    }
    leases.handle(first.peer, { type: 'terminal-resume', claim: 1 })
    await attach(first, sessionId, 1, 120, 40)
    expect(proxies).toHaveLength(1)
    expect(captures).toBe(1)

    // Second browser connects WITHOUT first's lease.token (simulating new tab / route jump)
    leases.handle(second.peer, { type: 'terminal-resume', claim: 1 })
    const warmMs = await attach(second, sessionId, 1, 48, 20)
    expect(warmMs).toBeLessThan(20)
    expect(proxies).toHaveLength(1)
    expect(captures).toBe(1)
    expect(proxies[0].starts).toBe(1)
    expect(proxies[0].switches).toEqual(['board:@1'])
    expect(proxies[0].sizing).toEqual([])
    expect(proxies[0].dimensions).toEqual([[120, 40], [48, 20]])

    // Live output broadcasts to both active subscribers
    first.frames.length = 0
    second.frames.length = 0
    proxies[0].options.onData('shared-broadcast-line\r\n')
    await until(() =>
      first.frames.some(f => f.type === 'terminal-output' && String(f.data).includes('shared-broadcast-line')) &&
      second.frames.some(f => f.type === 'terminal-output' && String(f.data).includes('shared-broadcast-line')),
    )

    // Closing both browsers unsubscribes them without disposing the shared proxy
    leases.close(first.peer)
    leases.close(second.peer)
    expect(proxies[0].disposed).toBe(false)
    expect(proxies[0].sizing).toEqual([])

    // Output arriving while zero browsers are connected is buffered in @xterm/headless
    proxies[0].options.onData('while-disconnected\r\n')

    // Brand-new third connection (no resume token at all) gets instant snapshot with 0 SSH calls
    const third = createSocket()
    leases.handle(third.peer, { type: 'terminal-resume', claim: 1 })
    const reconnectMs = await attach(third, sessionId, 1, 48, 20)
    expect(reconnectMs).toBeLessThan(20)
    expect(proxies).toHaveLength(1)
    expect(captures).toBe(1)
    const snapshot = third.frames.filter(f => f.type === 'terminal-output').map(f => f.data).join('')
    expect(snapshot).toContain('shared-broadcast-line')
    expect(snapshot).toContain('while-disconnected')

    // Attaching to a second remote window allocates a second pooled proxy (1 per session.id)
    await attach(third, otherWindow, 2, 80, 24)
    expect(proxies).toHaveLength(2)
    expect(proxies[0].disposed).toBe(false)
    expect(proxies[1].disposed).toBe(false)

    // Catalog removal retires pooled proxies
    leases.update([], true)
    await until(() => proxies.every(proxy => proxy.disposed))
  } finally {
    await leases.shutdown()
    config.remoteAllowAttach = allowed
  }
})

test('idle remote SSH terminals expire only after remoteIdleTtlMs with zero subscribers', async () => {
  const allowed = config.remoteAllowAttach
  config.remoteAllowAttach = true
  const proxies: Proxy[] = []
  const sessions = new Map<string, Session>([
    ['R1', { id: 'R1', name: 'R1', tmuxWindow: 'board:@1', projectPath: '/tmp', status: 'unknown', lastActivity: '', createdAt: '', source: 'external', remote: true, host: 'remote-host' }],
    ['R2', { id: 'R2', name: 'R2', tmuxWindow: 'board:@2', projectPath: '/tmp', status: 'unknown', lastActivity: '', createdAt: '', source: 'external', remote: true, host: 'remote-host' }],
  ])
  const peer1: TerminalPeer = { data: createTerminalPeerData('p1'), readyState: 1, send() {} }
  const peer2: TerminalPeer = { data: createTerminalPeerData('p2'), readyState: 1, send() {} }
  const runtime = new TerminalRuntime({
    remoteIdleTtlMs: 40,
    getSession: id => sessions.get(id),
    createProxy: options => { const p = new Proxy(options); proxies.push(p); return p },
    capture: async () => null,
    clipboard: { start() {}, stop() {}, arm() {} },
  })
  try {
    runtime.handle(peer1, { type: 'terminal-attach', sessionId: 'R1', attachId: 1, cols: 80, rows: 24 })
    runtime.handle(peer2, { type: 'terminal-attach', sessionId: 'R2', attachId: 1, cols: 80, rows: 24 })
    await until(() => peer1.data.inputReady && peer2.data.inputReady)
    expect(runtime.getRemotePoolSize()).toBe(2)

    // Detach peer1 from R1 while peer2 stays subscribed to R2
    runtime.suspend(peer1)
    await Bun.sleep(70)
    runtime.sweepIdleRemotes()
    expect(proxies[0].disposed).toBe(true)
    expect(proxies[1].disposed).toBe(false)
    expect(runtime.getRemotePoolSize()).toBe(1)
  } finally {
    await runtime.shutdown()
    config.remoteAllowAttach = allowed
  }
})

test('remote attach serializes only the visible viewport without accumulated scrollback history', async () => {
  const allowed = config.remoteAllowAttach
  config.remoteAllowAttach = true
  const proxies: Proxy[] = []
  const sessions = new Map<string, Session>([
    ['R1', { id: 'R1', name: 'R1', tmuxWindow: 'board:@1', projectPath: '/tmp', status: 'unknown', lastActivity: '', createdAt: '', source: 'external', remote: true, host: 'remote-host' }],
  ])
  const peer1Messages: Array<Record<string, unknown>> = []
  const peer2Messages: Array<Record<string, unknown>> = []
  const peer1: TerminalPeer = { data: createTerminalPeerData('p1'), readyState: 1, send: raw => peer1Messages.push(JSON.parse(raw)) }
  const peer2: TerminalPeer = { data: createTerminalPeerData('p2'), readyState: 1, send: raw => peer2Messages.push(JSON.parse(raw)) }
  const runtime = new TerminalRuntime({
    getSession: id => sessions.get(id),
    createProxy: options => { const p = new Proxy(options); proxies.push(p); return p },
    capture: async () => null,
    clipboard: { start() {}, stop() {}, arm() {} },
  })
  try {
    runtime.handle(peer1, { type: 'terminal-attach', sessionId: 'R1', attachId: 1, cols: 80, rows: 5 })
    await until(() => peer1.data.inputReady)

    const lines = Array.from({ length: 12 }, (_, i) => `scroll-line-${i + 1}\r\n`).join('')
    proxies[0].options.onData(lines)

    runtime.handle(peer2, { type: 'terminal-attach', sessionId: 'R1', attachId: 2, cols: 80, rows: 5 })
    await until(() => peer2.data.inputReady)

    const snapshot = peer2Messages
      .filter(m => m.type === 'terminal-output')
      .map(m => String(m.data))
      .join('')
    expect(snapshot).toContain('scroll-line-12')
    expect(snapshot).not.toContain('scroll-line-1\r\n')
    expect(snapshot).not.toContain('scroll-line-2\r\n')
  } finally {
    await runtime.dispose(peer1)
    await runtime.dispose(peer2)
    await runtime.shutdown()
    config.remoteAllowAttach = allowed
  }
})
