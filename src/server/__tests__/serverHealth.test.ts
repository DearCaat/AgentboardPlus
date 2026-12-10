import { afterEach, describe, expect, test } from 'bun:test'
import type { RemoteHostHealthSnapshot, Session } from '../../shared/types'
import { administrator, type BoardAccess } from '../boardGrants'
import { TerminalLeases } from '../relay/leases'
import type { TerminalSession } from '../relay/protocol'
import { TerminalRuntime } from '../relay/terminalRuntime'
import {
  buildRemoteHostHealthCommand,
  parseRemoteHostHealthOutput,
  ServerHealthMonitor,
} from '../serverHealth'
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
    getBufferedAmount: () => 256,
    send(payload: string) {
      frames.push(JSON.parse(payload) as Record<string, unknown>)
      return payload.length
    },
    close() { readyState = 3 },
  }
  return { peer, frames }
}

async function until(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for condition')
    await Bun.sleep(5)
  }
}

const activeRuntimes: TerminalRuntime[] = []
const activeLeases: TerminalLeases[] = []

afterEach(async () => {
  while (activeRuntimes.length > 0) {
    await activeRuntimes.pop()!.shutdown()
  }
  while (activeLeases.length > 0) {
    await activeLeases.pop()!.shutdown()
  }
})

describe('ServerHealthMonitor', () => {
  test('samples event loop lag and maintains a 30s peak window', () => {
    const monitor = new ServerHealthMonitor(2_000)

    // First sample establishes baseline tick timestamp
    monitor.sample(1_000)
    expect(monitor.getLastLagMs()).toBe(0)
    expect(monitor.getMaxLagMs(1_000)).toBe(0)

    // 2060ms elapsed on 2000ms interval -> 60ms lag
    monitor.sample(3_060)
    expect(monitor.getLastLagMs()).toBe(60)
    expect(monitor.getMaxLagMs(3_060)).toBe(60)

    // 2550ms elapsed -> 550ms spike
    monitor.sample(5_610)
    expect(monitor.getLastLagMs()).toBe(550)
    expect(monitor.getMaxLagMs(5_610)).toBe(550)

    // Subsequent on-time tick keeps 550ms in 30s window
    monitor.sample(7_610)
    expect(monitor.getLastLagMs()).toBe(0)
    expect(monitor.getMaxLagMs(7_610)).toBe(550)

    // Advance smoothly at 2s intervals past 30s cutoff -> 550ms spike expires
    for (let t = 9_610; t <= 39_610; t += 2_000) {
      monitor.sample(t)
    }
    expect(monitor.getLastLagMs()).toBe(0)
    expect(monitor.getMaxLagMs(39_610)).toBe(0)
  })

  test('snapshot merges main-thread lag, sqliteProbeMs, and activeRemoteProxies', () => {
    const monitor = new ServerHealthMonitor(2_000)
    monitor.sample(1_000)
    monitor.sample(3_120) // 120ms local lag

    const mergedHigherMain = monitor.snapshot({
      activeRemoteProxies: 4,
      sqliteProbeMs: 7.25,
      mainEventLoopLagMs: 180,
      maxMainEventLoopLagMs: 420,
    })
    expect(mergedHigherMain.eventLoopLagMs).toBe(180)
    expect(mergedHigherMain.maxEventLoopLagMs).toBe(420)
    expect(mergedHigherMain.activeRemoteProxies).toBe(4)
    expect(mergedHigherMain.sqliteProbeMs).toBe(7.25)
    expect(mergedHigherMain.rssBytes).toBeGreaterThan(0)
    expect(mergedHigherMain.heapUsedBytes).toBeGreaterThan(0)
    expect(mergedHigherMain.uptimeSec).toBeGreaterThanOrEqual(0)

    // If relay lag is higher than main-thread lag, snapshot preserves the larger value
    monitor.sample(5_800) // ~680ms local lag
    const mergedHigherRelay = monitor.snapshot({
      activeRemoteProxies: 2,
      sqliteProbeMs: null,
      mainEventLoopLagMs: 15,
      maxMainEventLoopLagMs: 30,
    })
    expect(mergedHigherRelay.eventLoopLagMs).toBe(680)
    expect(mergedHigherRelay.maxEventLoopLagMs).toBe(680)
    expect(mergedHigherRelay.sqliteProbeMs).toBeNull()
  })
})

describe('buildRemoteHostHealthCommand', () => {
  test('builds Linux/macOS probe command without tmuxTarget', () => {
    const cmd = buildRemoteHostHealthCommand()
    expect(cmd).toContain('/proc/loadavg')
    expect(cmd).toContain('sysctl -n vm.loadavg')
    expect(cmd).toContain('/proc/meminfo')
    expect(cmd).toContain('vm_stat')
    expect(cmd).toContain('df -P /')
    expect(cmd).not.toContain('tmux display-message')
  })

  test('includes shell-escaped tmuxTarget and 4 tmux format fields when provided', () => {
    const cmd = buildRemoteHostHealthCommand("ops'host:@523")
    expect(cmd).toContain('tmux display-message -p -t')
    expect(cmd).toContain("'\\''")
    expect(cmd).toContain('#{history_size} #{history_limit} #{pane_width} #{pane_height}')
  })
})

describe('parseRemoteHostHealthOutput', () => {
  test('parses Linux output including all 4 tmux fields', () => {
    const stdout = [
      'load1=1.42',
      'cores=16',
      'mem_pct=63.8',
      'disk_pct=41',
      'tmux=128 2000 190 70',
    ].join('\n')

    const parsed = parseRemoteHostHealthOutput(stdout, 48.6)
    expect(parsed).toEqual({
      ok: true,
      probeMs: 49,
      load1: 1.42,
      cpuCores: 16,
      memUsedPct: 63.8,
      diskUsedPct: 41,
      tmuxHistoryLines: 128,
      tmuxHistoryLimit: 2000,
      paneCols: 190,
      paneRows: 70,
    })
  })

  test('parses macOS output without tmux target', () => {
    const stdout = [
      'load1=2.15',
      'cores=10',
      'mem_pct=74.2',
      'disk_pct=68',
    ].join('\r\n')

    const parsed = parseRemoteHostHealthOutput(stdout, 112.2)
    expect(parsed).toEqual({
      ok: true,
      probeMs: 112,
      load1: 2.15,
      cpuCores: 10,
      memUsedPct: 74.2,
      diskUsedPct: 68,
      tmuxHistoryLines: null,
      tmuxHistoryLimit: null,
      paneCols: null,
      paneRows: null,
    })
  })

  test('handles missing and malformed fields safely without NaN', () => {
    const stdout = [
      'load1=not-a-number',
      'cores=0',
      'mem_pct=',
      'disk_pct=89',
      'tmux=45 bad',
    ].join('\n')

    const parsed = parseRemoteHostHealthOutput(stdout, -3)
    expect(parsed).toEqual({
      ok: true,
      probeMs: 0,
      load1: null,
      cpuCores: null,
      memUsedPct: null,
      diskUsedPct: 89,
      tmuxHistoryLines: 45,
      tmuxHistoryLimit: null,
      paneCols: null,
      paneRows: null,
    })
  })
})

describe('TerminalRuntime and TerminalLeases health integration', () => {
  test('TerminalRuntime returns server health for local/remote and gates probeHostHealth on probe=true', async () => {
    const localSession: Session = {
      id: 'local:@1',
      name: 'local-shell',
      tmuxWindow: 'main:@1',
      projectPath: '/tmp/local',
      status: 'working',
      lastActivity: '',
      createdAt: '',
      source: 'managed',
      remote: false,
    }
    const remoteSession: Session = {
      id: 'remote:remote-host:ops:@12',
      name: 'ops',
      tmuxWindow: 'ops:@12',
      projectPath: '/tmp/ops',
      status: 'working',
      lastActivity: '',
      createdAt: '',
      source: 'managed',
      remote: true,
      host: 'remote-host',
    }
    const sessions = new Map<string, Session>([
      [localSession.id, localSession],
      [remoteSession.id, remoteSession],
    ])

    const hostHealthCalls: Array<{ host: string; tmuxTarget?: string }> = []
    const sshProbeCalls: Array<{ host: string; channel: string }> = []
    const sampleServerHealth = {
      eventLoopLagMs: 12,
      maxEventLoopLagMs: 45,
      cpuPercent: 8.5,
      rssBytes: 256 * 1024 * 1024,
      heapUsedBytes: 96 * 1024 * 1024,
      activeRemoteProxies: 1,
      sqliteProbeMs: 2.1,
      uptimeSec: 120,
    }
    const sampleRemoteHost: RemoteHostHealthSnapshot = {
      ok: true,
      probeMs: 35,
      load1: 1.5,
      cpuCores: 8,
      memUsedPct: 55.0,
      diskUsedPct: 40,
      tmuxHistoryLines: 10,
      tmuxHistoryLimit: 2000,
      paneCols: 180,
      paneRows: 50,
    }

    const runtime = new TerminalRuntime({
      getSession: id => sessions.get(id),
      createProxy: options => new FakeProxy(options),
      capture: async () => 'snap',
      getServerHealth: () => sampleServerHealth,
      probeSsh: async (host, channel) => {
        sshProbeCalls.push({ host, channel })
        return { ok: true, rttMs: channel === 'control' ? 14 : 22, state: 'ok' }
      },
      probeHostHealth: async (host, tmuxTarget) => {
        hostHealthCalls.push({ host, tmuxTarget })
        return sampleRemoteHost
      },
    })
    activeRuntimes.push(runtime)

    // Local session includes server health and never probes remote host
    const localDiag = await runtime.getRemoteDiagnostics(localSession.id, { probe: true })
    expect(localDiag.remote).toBe(false)
    expect(localDiag.server).toEqual(sampleServerHealth)
    expect(localDiag.remoteHost).toBeUndefined()
    expect(hostHealthCalls).toHaveLength(0)

    // Remote session with probe=false includes server health without running probes
    const remoteLight = await runtime.getRemoteDiagnostics(remoteSession.id, { probe: false })
    expect(remoteLight.remote).toBe(true)
    expect(remoteLight.server).toEqual(sampleServerHealth)
    expect(remoteLight.controlProbe).toBeUndefined()
    expect(remoteLight.ptyProbe).toBeUndefined()
    expect(remoteLight.remoteHost).toBeUndefined()
    expect(sshProbeCalls).toHaveLength(0)
    expect(hostHealthCalls).toHaveLength(0)

    // Remote session with probe=true invokes SSH probes + probeHostHealth(host, tmuxWindow)
    const remoteProbed = await runtime.getRemoteDiagnostics(remoteSession.id, { probe: true })
    expect(sshProbeCalls).toEqual([
      { host: 'remote-host', channel: 'control' },
      { host: 'remote-host', channel: 'pty' },
    ])
    expect(hostHealthCalls).toEqual([{ host: 'remote-host', tmuxTarget: 'ops:@12' }])
    expect(remoteProbed.server).toEqual(sampleServerHealth)
    expect(remoteProbed.controlProbe).toEqual({ ok: true, rttMs: 14, state: 'ok' })
    expect(remoteProbed.ptyProbe).toEqual({ ok: true, rttMs: 22, state: 'ok' })
    expect(remoteProbed.remoteHost).toEqual(sampleRemoteHost)
  })

  test('TerminalLeases attaches server and stream diagnostics for local and remote sessions', async () => {
    const hostHealthCalls: Array<{ host: string; tmuxTarget?: string }> = []
    const leases = new TerminalLeases(() => {}, {
      createProxy: options => new FakeProxy(options),
      capture: async () => 'snap',
      probeSsh: async () => ({ ok: true, rttMs: 19, state: 'ok' }),
      probeHostHealth: async (host, tmuxTarget) => {
        hostHealthCalls.push({ host, tmuxTarget })
        return {
          ok: true,
          probeMs: 30,
          load1: 0.9,
          cpuCores: 8,
          memUsedPct: 48.5,
          diskUsedPct: 35,
          tmuxHistoryLines: 4,
          tmuxHistoryLimit: 2000,
          paneCols: 160,
          paneRows: 48,
        }
      },
    })
    activeLeases.push(leases)

    const sessions: TerminalSession[] = [
      { id: 'local:@1', tmuxWindow: 'main:@1' },
      { id: 'remote:host-a:work:@9', tmuxWindow: 'work:@9', remote: true, host: 'host-a' },
    ]
    leases.update(sessions, true)
    leases.updateMainHealth({
      eventLoopLagMs: 42,
      maxEventLoopLagMs: 165,
      sqliteProbeMs: 3.4,
    })

    const { peer, frames } = makeSocket(administrator)
    peer.data.outstandingBytes = 4096

    // 1. Local session -> returns server & stream, never calls probeHostHealth
    leases.handle(peer as never, {
      type: 'terminal-diagnostics-request',
      sessionId: 'local:@1',
      requestId: 1,
      probe: true,
    })
    await until(() => frames.some(f => f.type === 'terminal-diagnostics' && f.requestId === 1))
    const localReply = frames.find(f => f.type === 'terminal-diagnostics' && f.requestId === 1) as {
      diagnostics: Record<string, unknown>
    }
    expect(localReply.diagnostics.remote).toBe(false)
    expect(localReply.diagnostics.server).toEqual(expect.objectContaining({
      eventLoopLagMs: expect.any(Number),
      maxEventLoopLagMs: 165,
      sqliteProbeMs: 3.4,
      activeRemoteProxies: 0,
    }))
    expect(localReply.diagnostics.stream).toEqual({
      unackedBytes: 4096,
      maxUnackedBytes: 1024 * 1024,
      wsBufferedBytes: 256,
    })
    expect(hostHealthCalls).toHaveLength(0)

    // 2. Remote session with probe=false -> returns server & stream without probing host
    leases.handle(peer as never, {
      type: 'terminal-diagnostics-request',
      sessionId: 'remote:host-a:work:@9',
      requestId: 2,
      probe: false,
    })
    await until(() => frames.some(f => f.type === 'terminal-diagnostics' && f.requestId === 2))
    const remoteLightReply = frames.find(f => f.type === 'terminal-diagnostics' && f.requestId === 2) as {
      diagnostics: Record<string, unknown>
    }
    expect(remoteLightReply.diagnostics.remote).toBe(true)
    expect(remoteLightReply.diagnostics.server).toEqual(expect.objectContaining({
      maxEventLoopLagMs: 165,
      sqliteProbeMs: 3.4,
    }))
    expect(remoteLightReply.diagnostics.stream).toEqual({
      unackedBytes: 4096,
      maxUnackedBytes: 1024 * 1024,
      wsBufferedBytes: 256,
    })
    expect(remoteLightReply.diagnostics.remoteHost).toBeUndefined()
    expect(hostHealthCalls).toHaveLength(0)

    // 3. Remote session with probe=true -> invokes probeHostHealth and returns remoteHost + server + stream
    leases.handle(peer as never, {
      type: 'terminal-diagnostics-request',
      sessionId: 'remote:host-a:work:@9',
      requestId: 3,
      probe: true,
    })
    await until(() => frames.some(f => f.type === 'terminal-diagnostics' && f.requestId === 3))
    const remoteProbedReply = frames.find(f => f.type === 'terminal-diagnostics' && f.requestId === 3) as {
      diagnostics: Record<string, unknown>
    }
    expect(hostHealthCalls).toEqual([{ host: 'host-a', tmuxTarget: 'work:@9' }])
    expect(remoteProbedReply.diagnostics.remoteHost).toEqual(expect.objectContaining({
      ok: true,
      load1: 0.9,
      cpuCores: 8,
      memUsedPct: 48.5,
      diskUsedPct: 35,
      tmuxHistoryLines: 4,
      tmuxHistoryLimit: 2000,
      paneCols: 160,
      paneRows: 48,
    }))
  })
})
