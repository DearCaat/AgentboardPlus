import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import type { RemoteChannelProbe, Session } from '../../shared/types'
import { administrator, canSendBoardMessage, visibleBoardMessage, type BoardAccess } from '../boardGrants'
import { config } from '../config'
import { TerminalLeases } from '../relay/leases'
import { createTerminalPeerData, TerminalRuntime, type TerminalPeer } from '../relay/terminalRuntime'
import {
  isRemoteSshMultiplexEnabled,
  probeRemoteSshChannel,
  remoteSshOptions,
  resetRemoteSshControlMaster,
} from '../sshOptions'
import type { ITerminalProxy, TerminalProxyOptions } from '../terminal'

class FakeProxy implements ITerminalProxy {
  started = false
  disposed = false
  physical = ''
  constructor(readonly options: TerminalProxyOptions) {}
  async start() { this.started = true }
  async switchTo(target: string, onReady?: () => void) {
    this.physical = target
    onReady?.()
    return true
  }
  ensureEffectiveTarget(target: string) { return target }
  write(_data: string) {}
  paste(_data: string) {}
  resize(_cols: number, _rows: number) {}
  async setSizeParticipation(_value: boolean) {}
  async dispose() {
    this.disposed = true
    this.options.onExit?.()
  }
  isReady() { return this.started && !this.disposed }
  getClientTty() { return 'test-tty' }
  getCurrentWindow() { return this.physical }
  getSessionName() { return 'test-relay' }
  getMode(): 'pty' { return 'pty' }
}

const tempSockets: string[] = []
const activeRuntimes: TerminalRuntime[] = []
const activeLeases: TerminalLeases[] = []
const prevPtyMultiplex = process.env.AGENTBOARD_REMOTE_PTY_MULTIPLEX
const prevIdleTtl = process.env.AGENTBOARD_REMOTE_IDLE_TTL_MS
const prevRemoteAllowAttach = config.remoteAllowAttach

function createFakeSocketFile(host: string, channel: 'control' | 'pty', extra: string[] = []): string {
  const prev = process.env.AGENTBOARD_REMOTE_PTY_MULTIPLEX
  delete process.env.AGENTBOARD_REMOTE_PTY_MULTIPLEX
  try {
    const opts = remoteSshOptions(host, extra, channel)
    const cpArg = opts.find(arg => arg.startsWith('ControlPath='))
    if (!cpArg) throw new Error('Expected ControlPath in remoteSshOptions')
    const rawTemplate = cpArg.slice('ControlPath='.length)
    const dummyPath = rawTemplate.replace('%C', 'test-socket')
    const dir = dummyPath.slice(0, dummyPath.lastIndexOf('/'))
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(dummyPath, '')
    tempSockets.push(dummyPath)
    return dummyPath
  } finally {
    if (prev === undefined) delete process.env.AGENTBOARD_REMOTE_PTY_MULTIPLEX
    else process.env.AGENTBOARD_REMOTE_PTY_MULTIPLEX = prev
  }
}

function makeSpawnStub(handler: (args: string[]) => { exitCode?: number; hang?: boolean; onKill?: () => void }) {
  const calls: string[][] = []
  const spawnFn = ((cmd: string[]) => {
    calls.push(cmd)
    const spec = handler(cmd)
    let resolveExited!: (code: number) => void
    const exited = new Promise<number>(resolve => { resolveExited = resolve })
    if (!spec.hang) {
      queueMicrotask(() => resolveExited(spec.exitCode ?? 0))
    }
    return {
      exited,
      kill() {
        spec.onKill?.()
        resolveExited(143)
      },
    } as unknown as ReturnType<typeof Bun.spawn>
  }) as unknown as typeof Bun.spawn
  return { calls, spawnFn }
}

function makeSocket(access: BoardAccess = administrator) {
  const frames: Array<Record<string, unknown>> = []
  let readyState = 1
  const peer = {
    get readyState() { return readyState },
    data: {
      id: crypto.randomUUID(),
      access,
      lease: null,
      outputSerial: 0,
      outstandingBytes: 0,
      outstanding: new Map<number, number>(),
    },
    getBufferedAmount: () => 0,
    send(payload: string) {
      frames.push(JSON.parse(payload) as Record<string, unknown>)
      return payload.length
    },
    close() { readyState = 3 },
  } as unknown as Parameters<TerminalLeases['handle']>[0]
  return { peer, frames }
}

async function until(predicate: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return
    await Bun.sleep(2)
  }
  throw new Error('Timed out waiting for condition')
}

afterEach(async () => {
  for (const runtime of activeRuntimes.splice(0)) {
    await runtime.shutdown()
  }
  for (const leases of activeLeases.splice(0)) {
    await leases.shutdown()
  }
  for (const sockPath of tempSockets.splice(0)) {
    try {
      if (existsSync(sockPath)) unlinkSync(sockPath)
    } catch {
      // ignore already unlinked test socket
    }
  }
  if (prevPtyMultiplex === undefined) delete process.env.AGENTBOARD_REMOTE_PTY_MULTIPLEX
  else process.env.AGENTBOARD_REMOTE_PTY_MULTIPLEX = prevPtyMultiplex
  if (prevIdleTtl === undefined) delete process.env.AGENTBOARD_REMOTE_IDLE_TTL_MS
  else process.env.AGENTBOARD_REMOTE_IDLE_TTL_MS = prevIdleTtl
  config.remoteAllowAttach = prevRemoteAllowAttach
})

test('AGENTBOARD_REMOTE_PTY_MULTIPLEX=0 disables only pty ControlMaster while keeping control multiplexed', () => {
  process.env.AGENTBOARD_REMOTE_PTY_MULTIPLEX = '0'

  expect(isRemoteSshMultiplexEnabled('control')).toBe(true)
  expect(isRemoteSshMultiplexEnabled('pty')).toBe(false)

  const ptyOpts = remoteSshOptions('remote-host', ['-o', 'ControlMaster=auto'], 'pty')
  expect(ptyOpts).toContain('ControlMaster=no')
  expect(ptyOpts).toContain('ControlPath=none')
  expect(ptyOpts.indexOf('ControlMaster=no')).toBeLessThan(ptyOpts.indexOf('ControlMaster=auto'))
  expect(ptyOpts).not.toContain('ControlPersist=600')

  const ctlOpts = remoteSshOptions('remote-host', [], 'control')
  expect(ctlOpts).toContain('ControlMaster=auto')
  expect(ctlOpts.some(opt => opt.startsWith('ControlPath=') && opt.includes('/ctl-'))).toBe(true)
  expect(ctlOpts).toContain('ControlPersist=600')
})

test('probeRemoteSshChannel returns no-socket with zero spawns when socket is absent', async () => {
  delete process.env.AGENTBOARD_REMOTE_PTY_MULTIPLEX
  const stub = makeSpawnStub(() => ({ exitCode: 0 }))

  const res = await probeRemoteSshChannel('host-no-socket', 'control', [], {
    spawnFn: stub.spawnFn,
    bypassCache: true,
  })

  expect(res).toEqual({ ok: false, rttMs: null, state: 'no-socket' })
  expect(stub.calls).toHaveLength(0)
})

test('probeRemoteSshChannel returns no-socket without running true when -O check fails', async () => {
  createFakeSocketFile('host-dead-ctl', 'control')
  const stub = makeSpawnStub(() => ({ exitCode: 255 }))

  const res = await probeRemoteSshChannel('host-dead-ctl', 'control', [], {
    spawnFn: stub.spawnFn,
    bypassCache: true,
  })

  expect(res).toEqual({ ok: false, rttMs: null, state: 'no-socket' })
  expect(stub.calls).toHaveLength(1)
  expect(stub.calls[0]).toContain('-O')
  expect(stub.calls[0]).toContain('check')
  expect(stub.calls.some(args => args[args.length - 1] === 'true')).toBe(false)
})

test('probeRemoteSshChannel returns ok with rttMs when -O check and true succeed', async () => {
  createFakeSocketFile('host-healthy', 'control')
  const stub = makeSpawnStub(() => ({ exitCode: 0 }))

  const res = await probeRemoteSshChannel('host-healthy', 'control', [], {
    spawnFn: stub.spawnFn,
    bypassCache: true,
  })

  expect(res.ok).toBe(true)
  expect(res.state).toBe('ok')
  expect(typeof res.rttMs).toBe('number')
  expect(res.rttMs!).toBeGreaterThanOrEqual(0)
  expect(stub.calls).toHaveLength(2)
  expect(stub.calls[0]).toContain('-O')
  expect(stub.calls[1]).toContain('ProxyCommand=false')
  expect(stub.calls[1]).toContain('ControlMaster=no')
  expect(stub.calls[1][stub.calls[1].length - 1]).toBe('true')
})

test('probeRemoteSshChannel returns timeout and kills hung probe process', async () => {
  createFakeSocketFile('host-timeout', 'control')
  let killed = false
  const stub = makeSpawnStub(args => {
    if (args.includes('-O')) return { exitCode: 0 }
    return {
      hang: true,
      onKill: () => { killed = true },
    }
  })

  const res = await probeRemoteSshChannel('host-timeout', 'control', [], {
    spawnFn: stub.spawnFn,
    timeoutMs: 25,
    bypassCache: true,
  })

  expect(killed).toBe(true)
  expect(res.ok).toBe(false)
  expect(res.state).toBe('timeout')
  expect(res.error).toBe('SSH probe timed out')
  expect(typeof res.rttMs).toBe('number')
})

test('probeRemoteSshChannel coalesces concurrent probes for the same host and channel', async () => {
  createFakeSocketFile('host-coalesce', 'control')
  const stub = makeSpawnStub(() => ({ exitCode: 0 }))

  const [first, second] = await Promise.all([
    probeRemoteSshChannel('host-coalesce', 'control', [], { spawnFn: stub.spawnFn }),
    probeRemoteSshChannel('host-coalesce', 'control', [], { spawnFn: stub.spawnFn }),
  ])

  expect(stub.calls).toHaveLength(2)
  expect(first).toEqual(second)
  expect(first.ok).toBe(true)
  expect(first.state).toBe('ok')
})

test('resetRemoteSshControlMaster with forcePty=true resets and unlinks pty socket even when -O check passes', async () => {
  const ctlSocketDefault = createFakeSocketFile('host-reset-default', 'control')
  const ptySocketDefault = createFakeSocketFile('host-reset-default', 'pty')
  const defaultStub = makeSpawnStub(() => ({ exitCode: 0 }))

  const defaultResult = await resetRemoteSshControlMaster('host-reset-default', [], defaultStub.spawnFn)
  expect(defaultResult.controlReset).toBe(true)
  expect(defaultResult.ptyReset).toBe(false)
  expect(existsSync(ctlSocketDefault)).toBe(false)
  expect(existsSync(ptySocketDefault)).toBe(true)

  const ctlSocketForced = createFakeSocketFile('host-reset-forced', 'control')
  const ptySocketForced = createFakeSocketFile('host-reset-forced', 'pty')
  const forcedStub = makeSpawnStub(() => ({ exitCode: 0 }))

  const forcedResult = await resetRemoteSshControlMaster('host-reset-forced', [], forcedStub.spawnFn, { forcePty: true })
  expect(forcedResult.controlReset).toBe(true)
  expect(forcedResult.ptyReset).toBe(true)
  expect(existsSync(ctlSocketForced)).toBe(false)
  expect(existsSync(ptySocketForced)).toBe(false)
  const ptyExitCalls = forcedStub.calls.filter(
    args => args.includes('exit') && args.some(arg => arg.includes('/pty-')),
  )
  expect(ptyExitCalls).toHaveLength(1)
})

test('TerminalRuntime uses 300_000ms default idle TTL, reports 5s rate diagnostics, and gates probeSsh on probe=true', async () => {
  delete process.env.AGENTBOARD_REMOTE_IDLE_TTL_MS
  config.remoteAllowAttach = true

  const sessions = new Map<string, Session>([
    ['sess-a', {
      id: 'sess-a',
      name: 'alpha',
      tmuxWindow: 'board:@1',
      projectPath: '/tmp',
      status: 'working',
      lastActivity: '',
      createdAt: '',
      source: 'managed',
      remote: true,
      host: 'remote-host',
    }],
  ])
  const proxies: FakeProxy[] = []
  const probeCalls: Array<{ host: string; channel: string }> = []
  const peer: TerminalPeer = {
    data: createTerminalPeerData('peer-diag'),
    readyState: 1,
    send: () => {},
  }

  const runtime = new TerminalRuntime({
    getSession: id => sessions.get(id),
    createProxy: options => {
      const proxy = new FakeProxy(options)
      proxies.push(proxy)
      return proxy
    },
    capture: async () => 'snap',
    cancelCopyMode: async () => {},
    checkCopyMode: async () => {},
    probeSsh: async (host, channel): Promise<RemoteChannelProbe> => {
      probeCalls.push({ host, channel })
      return { ok: true, rttMs: channel === 'control' ? 14 : 21, state: 'ok' }
    },
  })
  activeRuntimes.push(runtime)

  runtime.handle(peer, { type: 'terminal-attach', sessionId: 'sess-a', attachId: 1, cols: 80, rows: 24 })
  await until(() => peer.data.inputReady)

  proxies[0]!.options.onData('x'.repeat(500))

  const noProbeDiag = await runtime.getRemoteDiagnostics('sess-a', { probe: false, canResetHost: true })
  expect(probeCalls).toHaveLength(0)
  expect(noProbeDiag.remote).toBe(true)
  expect(noProbeDiag.host).toBe('remote-host')
  expect(noProbeDiag.outputBytesPerSec).toBe(100)
  expect(noProbeDiag.hostOutputBytesPerSec).toBe(100)
  expect(noProbeDiag.hostPooledCount).toBe(1)
  expect(noProbeDiag.controlProbe).toBeUndefined()
  expect(noProbeDiag.ptyProbe).toBeUndefined()
  expect(noProbeDiag.hostWindows).toHaveLength(1)
  expect(noProbeDiag.hostWindows![0]).toMatchObject({
    sessionId: 'sess-a',
    tmuxWindow: 'board:@1',
    subscribers: 1,
    outputBytesPerSec: 100,
  })

  const probedDiag = await runtime.getRemoteDiagnostics('sess-a', { probe: true, canResetHost: true })
  expect(probeCalls).toEqual([
    { host: 'remote-host', channel: 'control' },
    { host: 'remote-host', channel: 'pty' },
  ])
  expect(probedDiag.controlProbe).toEqual({ ok: true, rttMs: 14, state: 'ok' })
  expect(probedDiag.ptyProbe).toEqual({ ok: true, rttMs: 21, state: 'ok' })

  // Verify default 300_000ms idle TTL boundary via sweepIdleRemotes
  runtime.suspend(peer)
  expect(runtime.getRemotePoolSize()).toBe(1)
  const detachedAt = performance.now()
  runtime.sweepIdleRemotes(detachedAt + 299_999)
  expect(runtime.getRemotePoolSize()).toBe(1)
  runtime.sweepIdleRemotes(detachedAt + 300_050)
  expect(runtime.getRemotePoolSize()).toBe(0)
})

test('TerminalRuntime reconnectRemote window vs host scoping and initiatorPeer notice suppression', async () => {
  config.remoteAllowAttach = true

  const sessions = new Map<string, Session>([
    ['win-a1', {
      id: 'win-a1',
      name: 'a1',
      tmuxWindow: 'board:@1',
      projectPath: '/tmp',
      status: 'working',
      lastActivity: '',
      createdAt: '',
      source: 'managed',
      remote: true,
      host: 'host-a',
    }],
    ['win-a2', {
      id: 'win-a2',
      name: 'a2',
      tmuxWindow: 'board:@2',
      projectPath: '/tmp',
      status: 'working',
      lastActivity: '',
      createdAt: '',
      source: 'managed',
      remote: true,
      host: 'host-a',
    }],
    ['win-b1', {
      id: 'win-b1',
      name: 'b1',
      tmuxWindow: 'board:@3',
      projectPath: '/tmp',
      status: 'working',
      lastActivity: '',
      createdAt: '',
      source: 'managed',
      remote: true,
      host: 'host-b',
    }],
  ])

  const proxies = new Map<string, FakeProxy>()
  const resetCalls: Array<{ host: string; opts?: { forcePty?: boolean } }> = []
  const makePeer = (id: string) => {
    const sent: Array<Record<string, unknown>> = []
    const peer: TerminalPeer = {
      data: createTerminalPeerData(id),
      readyState: 1,
      send: raw => sent.push(JSON.parse(raw) as Record<string, unknown>),
    }
    return { peer, sent }
  }

  const runtime = new TerminalRuntime({
    getSession: id => sessions.get(id),
    createProxy: options => {
      const proxy = new FakeProxy(options)
      proxies.set(options.sessionName, proxy)
      return proxy
    },
    capture: async () => 'snap',
    cancelCopyMode: async () => {},
    checkCopyMode: async () => {},
    resetHostSsh: async (host, opts) => {
      resetCalls.push({ host, opts })
      return { controlReset: true, ptyReset: true }
    },
  })
  activeRuntimes.push(runtime)

  const initiator = makePeer('initiator')
  const bystanderA1 = makePeer('bystander-a1')
  const peerA2 = makePeer('peer-a2')
  const peerB1 = makePeer('peer-b1')

  runtime.handle(initiator.peer, { type: 'terminal-attach', sessionId: 'win-a1', attachId: 1, cols: 80, rows: 24 })
  runtime.handle(bystanderA1.peer, { type: 'terminal-attach', sessionId: 'win-a1', attachId: 1, cols: 80, rows: 24 })
  runtime.handle(peerA2.peer, { type: 'terminal-attach', sessionId: 'win-a2', attachId: 1, cols: 80, rows: 24 })
  runtime.handle(peerB1.peer, { type: 'terminal-attach', sessionId: 'win-b1', attachId: 1, cols: 80, rows: 24 })

  await until(() =>
    initiator.peer.data.inputReady &&
    bystanderA1.peer.data.inputReady &&
    peerA2.peer.data.inputReady &&
    peerB1.peer.data.inputReady,
  )

  const proxyList = Array.from(proxies.values())
  expect(proxyList).toHaveLength(3)
  const proxyA1 = proxyList.find(p => p.physical === 'board:@1')!
  const proxyA2 = proxyList.find(p => p.physical === 'board:@2')!
  const proxyB1 = proxyList.find(p => p.physical === 'board:@3')!

  initiator.sent.length = 0
  bystanderA1.sent.length = 0
  peerA2.sent.length = 0
  peerB1.sent.length = 0

  // 1. Window reconnect disposes only win-a1, skips initiator, notifies bystanderA1
  const winRes = await runtime.reconnectRemote('win-a1', 'window', { initiatorPeer: initiator.peer })
  expect(winRes).toEqual({ ok: true, affectedSessions: 1 })
  expect(proxyA1.disposed).toBe(true)
  expect(proxyA2.disposed).toBe(false)
  expect(proxyB1.disposed).toBe(false)
  expect(resetCalls).toHaveLength(0)
  expect(initiator.sent.some(msg => msg.type === 'terminal-error')).toBe(false)
  expect(bystanderA1.sent).toContainEqual(expect.objectContaining({
    type: 'terminal-error',
    sessionId: 'win-a1',
    code: 'ERR_TMUX_ATTACH_FAILED',
    retryable: true,
    message: 'Remote terminal reconnecting',
  }))
  expect(peerA2.sent.some(msg => msg.type === 'terminal-error')).toBe(false)

  // Re-attach initiator to win-a2 so initiator is subscribed on host-a before host reconnect
  runtime.handle(initiator.peer, { type: 'terminal-attach', sessionId: 'win-a2', attachId: 2, cols: 80, rows: 24 })
  await until(() => initiator.peer.data.inputReady && initiator.peer.data.currentSessionId === 'win-a2')

  // Also re-open win-a1 via bystanderA1 so host-a has 2 active pooled windows
  runtime.handle(bystanderA1.peer, { type: 'terminal-attach', sessionId: 'win-a1', attachId: 2, cols: 80, rows: 24 })
  await until(() => bystanderA1.peer.data.inputReady)

  initiator.sent.length = 0
  bystanderA1.sent.length = 0
  peerA2.sent.length = 0
  peerB1.sent.length = 0

  // 2. Host reconnect disposes all host-a windows, leaves host-b untouched, calls resetHostSsh(..., { forcePty: true })
  const hostRes = await runtime.reconnectRemote('win-a2', 'host', { initiatorPeer: initiator.peer })
  expect(hostRes).toEqual({ ok: true, affectedSessions: 2, controlReset: true, ptyReset: true })
  expect(proxyA2.disposed).toBe(true)
  expect(proxyB1.disposed).toBe(false)
  expect(resetCalls).toEqual([{ host: 'host-a', opts: { forcePty: true } }])
  expect(initiator.sent.some(msg => msg.type === 'terminal-error')).toBe(false)
  expect(peerA2.sent).toContainEqual(expect.objectContaining({
    type: 'terminal-error',
    sessionId: 'win-a2',
    code: 'ERR_TMUX_ATTACH_FAILED',
    retryable: true,
    message: 'Remote SSH connection reset',
  }))
  expect(bystanderA1.sent).toContainEqual(expect.objectContaining({
    type: 'terminal-error',
    sessionId: 'win-a1',
    code: 'ERR_TMUX_ATTACH_FAILED',
    retryable: true,
    message: 'Remote SSH connection reset',
  }))
  expect(peerB1.sent).toHaveLength(0)
})

test('TerminalLeases and boardGrants enforce shared token boundaries on diagnostics and reconnect', async () => {
  config.remoteAllowAttach = true

  const sharedAccess: BoardAccess = { role: 'shared', id: 'grant-a', hosts: ['remote-host'] }
  const preGrantSessions = [
    { id: 'sess-a1', tmuxWindow: 'board:@1', host: 'remote-host', remote: true },
    { id: 'sess-other', tmuxWindow: 'board:@2', host: 'remote-host', remote: true },
  ]
  const sessions = [
    { id: 'sess-a1', tmuxWindow: 'board:@1', host: 'remote-host', remote: true, boardGrantId: 'grant-a' },
    { id: 'sess-other', tmuxWindow: 'board:@2', host: 'remote-host', remote: true, boardGrantId: 'grant-b' },
  ]
  const findSession = (id: string) => sessions.find(s => s.id === id)

  // boardGrants unit checks
  expect(canSendBoardMessage(sharedAccess, { type: 'terminal-diagnostics-request', sessionId: 'sess-a1', requestId: 1, probe: true }, findSession)).toBe(true)
  expect(canSendBoardMessage(sharedAccess, { type: 'terminal-diagnostics-request', sessionId: 'sess-other', requestId: 2, probe: false }, findSession)).toBe(false)
  expect(canSendBoardMessage(sharedAccess, { type: 'terminal-reconnect', sessionId: 'sess-a1', requestId: 3, scope: 'window' }, findSession)).toBe(true)
  expect(canSendBoardMessage(sharedAccess, { type: 'terminal-reconnect', sessionId: 'sess-a1', requestId: 4, scope: 'host' }, findSession)).toBe(false)
  expect(visibleBoardMessage(sharedAccess, {
    type: 'terminal-diagnostics',
    requestId: 1,
    diagnostics: { sessionId: 'sess-other', remote: true, measuredAt: 1 },
  }, findSession)).toBeUndefined()
  expect(visibleBoardMessage(sharedAccess, {
    type: 'terminal-diagnostics',
    requestId: 1,
    diagnostics: { sessionId: 'sess-a1', remote: true, measuredAt: 1 },
  }, findSession)).toBeDefined()

  const resetHostCalls: string[] = []
  const leases = new TerminalLeases(() => {}, {
    createProxy: options => new FakeProxy(options),
    capture: async () => 'snap',
    probeSsh: async () => ({ ok: true, rttMs: 12, state: 'ok' }),
    resetHostSsh: async host => {
      resetHostCalls.push(host)
      return { controlReset: true, ptyReset: true }
    },
  })
  activeLeases.push(leases)
  leases.update(preGrantSessions, true)

  const adminSockA = makeSocket(administrator)
  const adminSockB = makeSocket(administrator)
  const sharedSock = makeSocket(sharedAccess)

  leases.handle(adminSockA.peer, { type: 'terminal-resume', claim: 1 })
  leases.handle(adminSockB.peer, { type: 'terminal-resume', claim: 1 })
  leases.handle(sharedSock.peer, { type: 'terminal-resume', claim: 1 })

  // Pool both sess-a1 and sess-other on the same host, then apply boardGrantIds
  leases.handle(adminSockA.peer, { type: 'terminal-attach', sessionId: 'sess-a1', attachId: 1, cols: 80, rows: 24 })
  leases.handle(adminSockB.peer, { type: 'terminal-attach', sessionId: 'sess-other', attachId: 1, cols: 80, rows: 24 })
  await until(() =>
    adminSockA.frames.some(f => f.type === 'terminal-ready' && f.attachId === 1) &&
    adminSockB.frames.some(f => f.type === 'terminal-ready' && f.attachId === 1),
  )
  leases.update(sessions, true)

  sharedSock.frames.length = 0

  // Shared token diagnostics request for own session filters hostWindows and hides host reset
  leases.handle(sharedSock.peer, { type: 'terminal-diagnostics-request', sessionId: 'sess-a1', requestId: 10, probe: false })
  await until(() => sharedSock.frames.some(f => f.type === 'terminal-diagnostics' && f.requestId === 10))
  const diagMsg = sharedSock.frames.find(f => f.type === 'terminal-diagnostics' && f.requestId === 10)!
  const diag = diagMsg.diagnostics as { canResetHost?: boolean; hostPooledCount?: number; hostWindows?: Array<{ sessionId: string }> }
  expect(diag.canResetHost).toBe(false)
  expect(diag.hostPooledCount).toBe(1)
  expect(diag.hostWindows?.map(w => w.sessionId)).toEqual(['sess-a1'])

  // Shared token diagnostics request for unauthorized session is denied
  leases.handle(sharedSock.peer, { type: 'terminal-diagnostics-request', sessionId: 'sess-other', requestId: 11, probe: false })
  expect(sharedSock.frames).toContainEqual({ type: 'error', message: 'This token cannot access that action' })

  // Shared token window reconnect succeeds
  leases.handle(sharedSock.peer, { type: 'terminal-reconnect', sessionId: 'sess-a1', requestId: 12, scope: 'window' })
  await until(() => sharedSock.frames.some(f => f.type === 'terminal-reconnect-result' && f.requestId === 12))
  const winReconnectMsg = sharedSock.frames.find(f => f.type === 'terminal-reconnect-result' && f.requestId === 12)!
  expect(winReconnectMsg).toMatchObject({ ok: true, scope: 'window', sessionId: 'sess-a1', affectedSessions: 1 })

  // Shared token host reconnect is rejected and never resets host SSH
  sharedSock.frames.length = 0
  leases.handle(sharedSock.peer, { type: 'terminal-reconnect', sessionId: 'sess-a1', requestId: 13, scope: 'host' })
  expect(sharedSock.frames).toContainEqual({ type: 'error', message: 'This token cannot access that action' })
  expect(resetHostCalls).toHaveLength(0)
})

test('probeRemoteSshChannel dedicated pty mode skips MOTD noise, warms up, and measures 3 echo samples', async () => {
  const saved = process.env.AGENTBOARD_REMOTE_PTY_MULTIPLEX
  process.env.AGENTBOARD_REMOTE_PTY_MULTIPLEX = '0'
  try {
    const calls: string[][] = []
    const writtenLines: string[] = []
    const encoder = new TextEncoder()
    let motdSent = false
    const spawnFn = ((cmd: string[]) => {
      calls.push(cmd)
      let controller!: ReadableStreamDefaultController<Uint8Array>
      const stdout = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c
        },
      })
      let resolveExited!: (code: number) => void
      const exited = new Promise<number>(resolve => { resolveExited = resolve })
      const stdin = {
        write(chunk: string) {
          const line = chunk.replace(/\r?\n$/, '')
          writtenLines.push(line)
          queueMicrotask(() => {
            if (!motdSent) {
              motdSent = true
              controller.enqueue(encoder.encode('Welcome to remote-host MOTD\r\n'))
            }
            controller.enqueue(encoder.encode(`${line}\n`))
          })
        },
        flush() {},
        end() {
          try { controller.close() } catch { /* already closed */ }
          resolveExited(0)
        },
      }
      return {
        stdin,
        stdout,
        exited,
        kill() {
          try { controller.close() } catch { /* already closed */ }
          resolveExited(143)
        },
      } as unknown as ReturnType<typeof Bun.spawn>
    }) as unknown as typeof Bun.spawn

    const res = await probeRemoteSshChannel('host-dedicated-ok', 'pty', [], {
      spawnFn,
      bypassCache: true,
    })

    expect(calls).toHaveLength(1)
    const args = calls[0]!
    expect(args.slice(0, 7)).toEqual(['ssh', '-o', 'BatchMode=yes', '-o', 'ControlMaster=no', '-o', 'ControlPath=none'])
    expect(args).toContain('-T')
    expect(args).toContain('host-dedicated-ok')
    expect(writtenLines).toHaveLength(4)
    expect(res.ok).toBe(true)
    expect(res.state).toBe('ok')
    expect(res.mode).toBe('dedicated')
    expect(typeof res.rttMs).toBe('number')
    expect(res.rttMs!).toBeGreaterThanOrEqual(0)
    expect(typeof res.connectMs).toBe('number')
    expect(res.connectMs!).toBeGreaterThanOrEqual(0)
  } finally {
    if (saved === undefined) delete process.env.AGENTBOARD_REMOTE_PTY_MULTIPLEX
    else process.env.AGENTBOARD_REMOTE_PTY_MULTIPLEX = saved
  }
})

test('probeRemoteSshChannel dedicated pty mode returns timeout and kills hung ssh process', async () => {
  const saved = process.env.AGENTBOARD_REMOTE_PTY_MULTIPLEX
  process.env.AGENTBOARD_REMOTE_PTY_MULTIPLEX = '0'
  try {
    let killed = false
    const spawnFn = (() => {
      const stdout = new ReadableStream<Uint8Array>({
        start() {
          // Intentionally keep open without emitting echo lines
        },
      })
      let resolveExited!: (code: number) => void
      const exited = new Promise<number>(resolve => { resolveExited = resolve })
      return {
        stdin: {
          write() {},
          flush() {},
          end() {},
        },
        stdout,
        exited,
        kill() {
          killed = true
          resolveExited(143)
        },
      } as unknown as ReturnType<typeof Bun.spawn>
    }) as unknown as typeof Bun.spawn

    const res = await probeRemoteSshChannel('host-dedicated-timeout', 'pty', [], {
      spawnFn,
      timeoutMs: 30,
      bypassCache: true,
    })

    expect(killed).toBe(true)
    expect(res).toMatchObject({
      ok: false,
      state: 'timeout',
      mode: 'dedicated',
      error: 'SSH probe timed out',
    })
  } finally {
    if (saved === undefined) delete process.env.AGENTBOARD_REMOTE_PTY_MULTIPLEX
    else process.env.AGENTBOARD_REMOTE_PTY_MULTIPLEX = saved
  }
})

test('probeRemoteSshChannel dedicated pty mode returns error when stdout closes with exit code 255', async () => {
  const saved = process.env.AGENTBOARD_REMOTE_PTY_MULTIPLEX
  process.env.AGENTBOARD_REMOTE_PTY_MULTIPLEX = '0'
  try {
    const spawnFn = (() => {
      const stdout = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close()
        },
      })
      return {
        stdin: {
          write() {},
          flush() {},
          end() {},
        },
        stdout,
        exited: Promise.resolve(255),
        kill() {},
      } as unknown as ReturnType<typeof Bun.spawn>
    }) as unknown as typeof Bun.spawn

    const res = await probeRemoteSshChannel('host-dedicated-error', 'pty', [], {
      spawnFn,
      bypassCache: true,
    })

    expect(res).toMatchObject({
      ok: false,
      state: 'error',
      mode: 'dedicated',
      error: 'SSH exited with code 255',
    })
  } finally {
    if (saved === undefined) delete process.env.AGENTBOARD_REMOTE_PTY_MULTIPLEX
    else process.env.AGENTBOARD_REMOTE_PTY_MULTIPLEX = saved
  }
})
