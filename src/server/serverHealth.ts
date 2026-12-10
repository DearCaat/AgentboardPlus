import type { RemoteHostHealthSnapshot, ServerHealthSnapshot } from '../shared/types'
import { config } from './config'
import { shellQuote } from './shellQuote'
import { remoteSshOptions, splitSshOptions } from './sshOptions'

const DEFAULT_SAMPLE_INTERVAL_MS = 2_000
const LAG_WINDOW_MS = 30_000
const DEFAULT_REMOTE_HEALTH_TIMEOUT_MS = 4_000
const REMOTE_HEALTH_CACHE_MS = 3_000

interface LagSample {
  at: number
  lagMs: number
}

export class ServerHealthMonitor {
  private timer: ReturnType<typeof setInterval> | null = null
  private lastTickAt = 0
  private lastCpuAt = 0
  private lastCpuUsage: NodeJS.CpuUsage | null = null
  private lastLagMs = 0
  private lagSamples: LagSample[] = []
  private lastCpuPercent: number | null = null
  private readonly startedAt = Date.now()

  constructor(private readonly sampleIntervalMs = DEFAULT_SAMPLE_INTERVAL_MS) {}

  start(): void {
    if (this.timer) return
    this.lastTickAt = performance.now()
    this.lastCpuAt = this.lastTickAt
    this.lastCpuUsage = process.cpuUsage()
    this.timer = setInterval(() => this.sample(), this.sampleIntervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = null
  }

  /** Exposed for deterministic unit testing and on-demand refresh. */
  sample(now = performance.now()): void {
    if (this.lastTickAt > 0) {
      const elapsed = now - this.lastTickAt
      const lagMs = Math.max(0, Math.round(elapsed - this.sampleIntervalMs))
      this.lastLagMs = lagMs
      this.lagSamples.push({ at: now, lagMs })
      const cutoff = now - LAG_WINDOW_MS
      while (this.lagSamples.length > 0 && this.lagSamples[0]!.at < cutoff) {
        this.lagSamples.shift()
      }
    }
    this.lastTickAt = now

    if (this.lastCpuUsage && this.lastCpuAt > 0) {
      const wallMs = now - this.lastCpuAt
      if (wallMs >= 100) {
        const delta = process.cpuUsage(this.lastCpuUsage)
        const cpuMs = (delta.user + delta.system) / 1000
        this.lastCpuPercent = Math.max(0, Math.round((cpuMs / wallMs) * 1000) / 10)
        this.lastCpuUsage = process.cpuUsage()
        this.lastCpuAt = now
      }
    } else {
      this.lastCpuUsage = process.cpuUsage()
      this.lastCpuAt = now
    }
  }

  getMaxLagMs(now = performance.now()): number {
    const cutoff = now - LAG_WINDOW_MS
    let maxLag = this.lastLagMs
    for (const entry of this.lagSamples) {
      if (entry.at >= cutoff && entry.lagMs > maxLag) {
        maxLag = entry.lagMs
      }
    }
    return maxLag
  }

  getLastLagMs(): number {
    return this.lastLagMs
  }

  snapshot(opts: {
    activeRemoteProxies?: number
    sqliteProbeMs?: number | null
    mainEventLoopLagMs?: number
    maxMainEventLoopLagMs?: number
  } = {}): ServerHealthSnapshot {
    const mem = process.memoryUsage()
    const relayLag = this.lastLagMs
    const relayMaxLag = this.getMaxLagMs()
    const eventLoopLagMs = Math.max(relayLag, opts.mainEventLoopLagMs ?? 0)
    const maxEventLoopLagMs = Math.max(relayMaxLag, opts.maxMainEventLoopLagMs ?? 0)
    return {
      eventLoopLagMs,
      maxEventLoopLagMs,
      cpuPercent: this.lastCpuPercent,
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      activeRemoteProxies: opts.activeRemoteProxies ?? 0,
      sqliteProbeMs: opts.sqliteProbeMs ?? null,
      uptimeSec: Math.max(0, Math.floor((Date.now() - this.startedAt) / 1000)),
    }
  }
}

export function buildRemoteHostHealthCommand(tmuxTarget?: string): string {
  const parts = [
    // 1-minute load average (Linux /proc/loadavg or macOS sysctl vm.loadavg)
    `if [ -r /proc/loadavg ]; then printf 'load1=%s\\n' "$(awk '{print $1}' /proc/loadavg)"; else printf 'load1=%s\\n' "$(sysctl -n vm.loadavg 2>/dev/null | awk '{print $2}')"; fi`,
    // CPU cores
    `printf 'cores=%s\\n' "$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null)"`,
    // Memory used % (Linux /proc/meminfo or macOS vm_stat + hw.memsize)
    `if [ -r /proc/meminfo ]; then printf 'mem_pct=%s\\n' "$(awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} END{if(t>0 && a>=0) printf "%.1f", (t-a)*100/t}' /proc/meminfo)"; else t=$(sysctl -n hw.memsize 2>/dev/null); printf 'mem_pct=%s\\n' "$(vm_stat 2>/dev/null | awk -v t="$t" '/page size of/{for(i=1;i<=NF;i++) if($i=="of" && i+1<=NF){ps=$(i+1)+0}} /Pages active:/{gsub(/\\./,"",$3);a=$3+0} /Pages wired down:/{gsub(/\\./,"",$4);w=$4+0} /Pages occupied by compressor:/{gsub(/\\./,"",$5);c=$5+0} END{if(t>0 && ps>0) printf "%.1f", ((a+w+c)*ps*100)/t}')"; fi`,
    // Root filesystem disk usage %
    `printf 'disk_pct=%s\\n' "$(df -P / 2>/dev/null | awk 'NR==2{gsub(/%/,"",$5); print $5}')"`,
  ]
  if (tmuxTarget) {
    parts.push(
      `printf 'tmux=%s\\n' "$(tmux display-message -p -t ${shellQuote(tmuxTarget)} '#{history_size} #{history_limit} #{pane_width} #{pane_height}' 2>/dev/null)"`,
    )
  }
  return parts.join('; ')
}

function parseFiniteNumber(raw: string | undefined): number | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const value = Number(trimmed)
  return Number.isFinite(value) ? value : null
}

export function parseRemoteHostHealthOutput(stdout: string, probeMs: number): RemoteHostHealthSnapshot {
  const fields = new Map<string, string>()
  for (const line of stdout.split(/\r?\n/)) {
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    fields.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim())
  }

  const load1 = parseFiniteNumber(fields.get('load1'))
  const cpuCoresRaw = parseFiniteNumber(fields.get('cores'))
  const cpuCores = cpuCoresRaw !== null && cpuCoresRaw > 0 ? Math.round(cpuCoresRaw) : null
  const memUsedPct = parseFiniteNumber(fields.get('mem_pct'))
  const diskUsedPct = parseFiniteNumber(fields.get('disk_pct'))

  let tmuxHistoryLines: number | null = null
  let tmuxHistoryLimit: number | null = null
  let paneCols: number | null = null
  let paneRows: number | null = null
  const tmuxRaw = fields.get('tmux')
  if (tmuxRaw) {
    const tokens = tmuxRaw.split(/\s+/)
    tmuxHistoryLines = parseFiniteNumber(tokens[0])
    tmuxHistoryLimit = parseFiniteNumber(tokens[1])
    paneCols = parseFiniteNumber(tokens[2])
    paneRows = parseFiniteNumber(tokens[3])
  }

  return {
    ok: true,
    probeMs: Math.max(0, Math.round(probeMs)),
    load1,
    cpuCores,
    memUsedPct,
    diskUsedPct,
    tmuxHistoryLines,
    tmuxHistoryLimit,
    paneCols,
    paneRows,
  }
}

const recentRemoteHealth = new Map<string, { at: number; snapshot: RemoteHostHealthSnapshot }>()
const inflightRemoteHealth = new Map<string, Promise<RemoteHostHealthSnapshot>>()

export interface ProbeRemoteHostHealthOptions {
  timeoutMs?: number
  bypassCache?: boolean
  spawnFn?: typeof Bun.spawn
}

export async function probeRemoteHostHealth(
  host: string,
  tmuxTarget?: string,
  options: ProbeRemoteHostHealthOptions = {},
): Promise<RemoteHostHealthSnapshot> {
  const cacheKey = `${host}\0${tmuxTarget ?? ''}`
  const now = performance.now()
  if (!options.bypassCache) {
    const cached = recentRemoteHealth.get(cacheKey)
    if (cached && now - cached.at < REMOTE_HEALTH_CACHE_MS) {
      return cached.snapshot
    }
    const inflight = inflightRemoteHealth.get(cacheKey)
    if (inflight) return inflight
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_REMOTE_HEALTH_TIMEOUT_MS
  const spawnFn = options.spawnFn ?? Bun.spawn

  const run = (async (): Promise<RemoteHostHealthSnapshot> => {
    const start = performance.now()
    const extra = splitSshOptions(config.remoteSshOpts)
    const sshOpts = remoteSshOptions(host, extra, 'control')
    const cmd = buildRemoteHostHealthCommand(tmuxTarget)
    const proc = spawnFn(
      ['ssh', '-o', 'ConnectTimeout=4', ...sshOpts, '-T', '-n', host, cmd],
      { stdout: 'pipe', stderr: 'pipe' },
    )

    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try { proc.kill() } catch { /* ignore */ }
    }, timeoutMs)

    try {
      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      const elapsed = performance.now() - start
      if (timedOut) {
        return {
          ok: false,
          probeMs: Math.round(elapsed),
          load1: null,
          cpuCores: null,
          memUsedPct: null,
          diskUsedPct: null,
          tmuxHistoryLines: null,
          tmuxHistoryLimit: null,
          paneCols: null,
          paneRows: null,
          error: 'Remote health probe timed out',
        }
      }
      if (exitCode !== 0 && !stdout.trim()) {
        return {
          ok: false,
          probeMs: Math.round(elapsed),
          load1: null,
          cpuCores: null,
          memUsedPct: null,
          diskUsedPct: null,
          tmuxHistoryLines: null,
          tmuxHistoryLimit: null,
          paneCols: null,
          paneRows: null,
          error: stderr.trim() || `SSH exited with code ${exitCode}`,
        }
      }
      return parseRemoteHostHealthOutput(stdout, elapsed)
    } catch (error) {
      return {
        ok: false,
        probeMs: Math.round(performance.now() - start),
        load1: null,
        cpuCores: null,
        memUsedPct: null,
        diskUsedPct: null,
        tmuxHistoryLines: null,
        tmuxHistoryLimit: null,
        paneCols: null,
        paneRows: null,
        error: error instanceof Error ? error.message : String(error),
      }
    } finally {
      clearTimeout(timer)
    }
  })()

  if (!options.bypassCache) {
    inflightRemoteHealth.set(cacheKey, run)
  }
  try {
    const snapshot = await run
    if (!options.bypassCache) {
      recentRemoteHealth.set(cacheKey, { at: performance.now(), snapshot })
    }
    return snapshot
  } finally {
    if (!options.bypassCache) {
      inflightRemoteHealth.delete(cacheKey)
    }
  }
}
