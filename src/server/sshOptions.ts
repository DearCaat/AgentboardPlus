import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { RemoteChannelProbe } from '../shared/types'
import { config } from './config'
import { logger } from './logger'
import { sanitizedTmuxEnv } from './tmuxEnv'

export type SshChannelKind = 'control' | 'pty'

const DEFAULT_SSH_CONNECT_TIMEOUT_S = 15
const DEFAULT_SSH_KEEPALIVE_INTERVAL_S = 30
const DEFAULT_SSH_KEEPALIVE_COUNT_MAX = 6
const DEFAULT_SSH_PROBE_TIMEOUT_MS = 8_000
const DEFAULT_SSH_PROBE_CACHE_MS = 3_000
const DEFAULT_DEDICATED_SSH_PROBE_TIMEOUT_MS = 12_000
const DEFAULT_DEDICATED_SSH_PROBE_CACHE_MS = 10_000
const DEDICATED_ECHO_SAMPLES = 3
const DEDICATED_ECHO_CMD = 'while IFS= read -r _p; do printf "%s\n" "$_p"; done'

const inflightProbes = new Map<string, Promise<RemoteChannelProbe>>()
const recentProbes = new Map<string, { at: number; probe: RemoteChannelProbe }>()

export function isRemoteSshMultiplexEnabled(channel: SshChannelKind = 'control'): boolean {
  if (process.env.AGENTBOARD_REMOTE_SSH_MULTIPLEX === '0') return false
  if (channel === 'pty' && process.env.AGENTBOARD_REMOTE_PTY_MULTIPLEX === '0') return false
  return true
}

function readNonNegativeIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  return Number.isInteger(value) && value >= 0 ? value : fallback
}

interface SshSocketNamespace {
  directory: string
  namespace: string
}

function resolveSshSocketNamespace(
  host: string,
  extra: string[],
  tuning: [number, number, number],
): SshSocketNamespace | null {
  const uid = process.getuid?.()
  if (uid === undefined || process.env.AGENTBOARD_REMOTE_SSH_MULTIPLEX === '0') return null

  // OpenSSH appends a temporary suffix when binding the socket. Keep the path
  // well within sun_path limits and require a user-private directory.
  const directory = `/tmp/agentboard-ssh-${uid}`
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const info = lstatSync(directory)
    if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0) return null
  } catch {
    return null
  }

  // %C covers the effective SSH endpoint and user. Keep aliases (including
  // different ProxyCommands), installations, and explicit options separated.
  const home = homedir()
  const sshConfig = [join(home, '.ssh', 'config'), '/etc/ssh/ssh_config']
  for (let index = 0; index < extra.length; index++) {
    const arg = extra[index]
    if (arg?.startsWith('-F')) {
      const path = arg.slice(2) || extra[++index]
      if (path) sshConfig.push(path)
    }
  }
  const configVersion = sshConfig.map(path => {
    try {
      const info = statSync(path)
      return [path, info.mtimeMs, info.size]
    } catch {
      return [path]
    }
  })
  const namespace = createHash('sha256')
    .update(JSON.stringify([config.dataDir, home, host, process.env.SSH_AUTH_SOCK, extra, tuning, configVersion]))
    .digest('hex').slice(0, 12)
  return { directory, namespace }
}

function sshOptionTuning(): [number, number, number] {
  return [
    readNonNegativeIntEnv('AGENTBOARD_REMOTE_SSH_CONNECT_TIMEOUT', DEFAULT_SSH_CONNECT_TIMEOUT_S),
    readNonNegativeIntEnv('AGENTBOARD_REMOTE_SSH_KEEPALIVE_INTERVAL', DEFAULT_SSH_KEEPALIVE_INTERVAL_S),
    readNonNegativeIntEnv('AGENTBOARD_REMOTE_SSH_KEEPALIVE_COUNT', DEFAULT_SSH_KEEPALIVE_COUNT_MAX),
  ]
}

export function remoteSshOptions(
  host: string,
  extra = splitSshOptions(config.remoteSshOpts),
  channel: SshChannelKind = 'control',
): string[] {
  const tuning = sshOptionTuning()
  const [connectTimeout, keepaliveInterval, keepaliveCount] = tuning
  const disablePtyMux = channel === 'pty' && process.env.AGENTBOARD_REMOTE_PTY_MULTIPLEX === '0'
  // OpenSSH applies first-wins precedence. Keep BatchMode=yes first for
  // non-interactive safety. When PTY multiplexing is disabled, force
  // ControlMaster=no and ControlPath=none before user extra options so
  // per-window TCP isolation cannot be overridden. Otherwise place user
  // extra options before defaults so AGENTBOARD_REMOTE_SSH_OPTS can override
  // ConnectTimeout and ServerAlive* settings. Setting an env var to 0 omits
  // the CLI flag so ~/.ssh/config takes precedence.
  const options = [
    '-o', 'BatchMode=yes',
    ...(disablePtyMux ? ['-o', 'ControlMaster=no', '-o', 'ControlPath=none'] : []),
    ...extra,
  ]
  if (connectTimeout > 0) {
    options.push('-o', `ConnectTimeout=${connectTimeout}`)
  }
  if (keepaliveInterval > 0) {
    options.push('-o', `ServerAliveInterval=${keepaliveInterval}`)
    if (keepaliveCount > 0) {
      options.push('-o', `ServerAliveCountMax=${keepaliveCount}`)
    }
  }
  if (disablePtyMux) {
    return options
  }
  const resolved = resolveSshSocketNamespace(host, extra, tuning)
  if (!resolved) return options

  const prefix = channel === 'pty' ? 'pty' : 'ctl'
  return [
    ...options,
    '-o', 'ControlMaster=auto',
    '-o', `ControlPath=${resolved.directory}/${prefix}-${resolved.namespace}-%C`,
    '-o', 'ControlPersist=600',
  ]
}

export interface ProbeRemoteSshOptions {
  timeoutMs?: number
  spawnFn?: typeof Bun.spawn
  bypassCache?: boolean
}

function hasChannelSocket(resolved: SshSocketNamespace, channel: SshChannelKind): boolean {
  const prefix = channel === 'pty' ? 'pty' : 'ctl'
  try {
    return readdirSync(resolved.directory).some(name => name.startsWith(`${prefix}-${resolved.namespace}-`))
  } catch {
    return false
  }
}

/**
 * Probe round-trip latency on an already-established SSH ControlMaster socket.
 * Never initiates a cold SSH connection: verifies socket existence and `-O check`
 * first, then executes `true` over the existing mux with `ControlMaster=no`.
 * Coalesces concurrent requests and briefly caches results per (host, channel).
 */
export async function probeRemoteSshChannel(
  host: string,
  channel: SshChannelKind,
  extra = splitSshOptions(config.remoteSshOpts),
  options: ProbeRemoteSshOptions = {},
): Promise<RemoteChannelProbe> {
  const spawnFn = options.spawnFn ?? Bun.spawn
  const dedicatedPty = channel === 'pty' && !isRemoteSshMultiplexEnabled('pty')
  const timeoutMs = options.timeoutMs ?? (dedicatedPty ? DEFAULT_DEDICATED_SSH_PROBE_TIMEOUT_MS : DEFAULT_SSH_PROBE_TIMEOUT_MS)
  const cacheTtlMs = dedicatedPty ? DEFAULT_DEDICATED_SSH_PROBE_CACHE_MS : DEFAULT_SSH_PROBE_CACHE_MS
  const cacheKey = `${host}:${channel}:${dedicatedPty ? 'dedicated' : 'mux'}`
  const now = performance.now()
  if (!options.bypassCache) {
    const cached = recentProbes.get(cacheKey)
    if (cached && now - cached.at < cacheTtlMs) {
      return cached.probe
    }
    const inflight = inflightProbes.get(cacheKey)
    if (inflight) return inflight
  }

  const run = (async (): Promise<RemoteChannelProbe> => {
    if (dedicatedPty) {
      return probeDedicatedSshChannel(host, extra, spawnFn, timeoutMs)
    }
    if (!isRemoteSshMultiplexEnabled(channel)) {
      return { ok: false, rttMs: null, state: 'no-socket' }
    }
    const tuning = sshOptionTuning()
    const resolved = resolveSshSocketNamespace(host, extra, tuning)
    if (!resolved || !hasChannelSocket(resolved, channel)) {
      return { ok: false, rttMs: null, state: 'no-socket' }
    }

    const prefix = channel === 'pty' ? 'pty' : 'ctl'
    const controlPath = `${resolved.directory}/${prefix}-${resolved.namespace}-%C`
    const checkCode = await runSshMuxControl(
      ['ssh', '-o', 'BatchMode=yes', '-o', 'ControlMaster=no', '-o', `ControlPath=${controlPath}`, ...extra, '-O', 'check', host],
      spawnFn,
      Math.min(2000, timeoutMs),
    )
    if (checkCode === null) {
      return { ok: false, rttMs: null, state: 'timeout', error: 'Control socket check timed out' }
    }
    if (checkCode !== 0) {
      return { ok: false, rttMs: null, state: 'no-socket' }
    }

    // Pass ProxyCommand=false before extra options so that if the mux master
    // exits between `-O check` and this command, OpenSSH fails immediately
    // instead of falling back to a cold TCP connection.
    const start = performance.now()
    const exitCode = await runSshMuxControl(
      ['ssh', '-o', 'BatchMode=yes', '-o', 'ControlMaster=no', '-o', `ControlPath=${controlPath}`, '-o', 'ProxyCommand=false', ...extra, '-T', '-n', host, 'true'],
      spawnFn,
      timeoutMs,
    )
    const rttMs = Math.max(0, Math.round(performance.now() - start))
    if (exitCode === null) {
      return { ok: false, rttMs, state: 'timeout', error: 'SSH probe timed out' }
    }
    if (exitCode !== 0) {
      return { ok: false, rttMs, state: 'error', error: `SSH exited with code ${exitCode}` }
    }
    return { ok: true, rttMs, state: 'ok' }
  })()

  if (!options.bypassCache) {
    inflightProbes.set(cacheKey, run)
  }
  try {
    const result = await run
    if (!options.bypassCache) {
      recentProbes.set(cacheKey, { at: performance.now(), probe: result })
    }
    return result
  } finally {
    if (inflightProbes.get(cacheKey) === run) {
      inflightProbes.delete(cacheKey)
    }
  }
}

async function probeDedicatedSshChannel(
  host: string,
  extra: string[],
  spawnFn: typeof Bun.spawn,
  timeoutMs: number,
): Promise<RemoteChannelProbe> {
  const args = [
    'ssh',
    '-o', 'BatchMode=yes',
    '-o', 'ControlMaster=no',
    '-o', 'ControlPath=none',
    ...extra,
    '-T',
    host,
    DEDICATED_ECHO_CMD,
  ]
  const startAll = performance.now()
  let connectMs: number | null = null
  const samples: number[] = []
  let timedOut = false
  let proc: ReturnType<typeof Bun.spawn>
  try {
    proc = spawnFn(args, {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'ignore',
      env: sanitizedTmuxEnv(),
    })
  } catch (err) {
    return {
      ok: false,
      rttMs: null,
      state: 'error',
      mode: 'dedicated',
      connectMs: null,
      error: err instanceof Error ? err.message : 'Failed to spawn SSH probe',
    }
  }

  const stdin = proc.stdin as { write?: (data: string) => unknown; flush?: () => unknown; end?: () => unknown } | null
  const stdout = proc.stdout as ReadableStream<Uint8Array> | null
  if (!stdin?.write || !stdout?.getReader) {
    try { proc.kill?.() } catch { /* ignore */ }
    return {
      ok: false,
      rttMs: null,
      state: 'error',
      mode: 'dedicated',
      connectMs: null,
      error: 'SSH probe stdio unavailable',
    }
  }

  let abortReject: (() => void) | null = null
  const timeoutPromise = new Promise<never>((_, reject) => {
    abortReject = () => reject(new Error('SSH probe timed out'))
  })
  const timer = setTimeout(() => {
    timedOut = true
    try { proc.kill?.() } catch { /* ignore */ }
    abortReject?.()
  }, timeoutMs)

  const reader = stdout.getReader()
  const decoder = new TextDecoder()
  let buf = ''

  const readLine = async (): Promise<string | null> => {
    while (true) {
      const nl = buf.indexOf('\n')
      if (nl >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '')
        buf = buf.slice(nl + 1)
        return line
      }
      const chunk = await Promise.race([reader.read(), timeoutPromise])
      if (chunk.done) {
        if (buf.length > 0) {
          const rest = buf.replace(/\r$/, '')
          buf = ''
          return rest
        }
        return null
      }
      buf += decoder.decode(chunk.value, { stream: true })
    }
  }

  const sendAndWait = async (token: string): Promise<boolean> => {
    stdin.write!(`${token}\n`)
    stdin.flush?.()
    while (true) {
      const line = await readLine()
      if (line === null) return false
      if (line === token) return true
    }
  }

  const nonce = `abp-${Math.random().toString(36).slice(2, 8)}`
  try {
    const warmed = await sendAndWait(`${nonce}:w`)
    if (!warmed) {
      const exitCode = await Promise.race([
        proc.exited.catch(() => null),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 500)),
      ])
      return {
        ok: false,
        rttMs: null,
        state: 'error',
        mode: 'dedicated',
        connectMs,
        error: exitCode !== null && exitCode !== 0 ? `SSH exited with code ${exitCode}` : 'SSH probe closed unexpectedly',
      }
    }
    connectMs = Math.max(0, Math.round(performance.now() - startAll))

    for (let i = 0; i < DEDICATED_ECHO_SAMPLES; i++) {
      const t0 = performance.now()
      const matched = await sendAndWait(`${nonce}:${i}`)
      if (!matched) {
        const exitCode = await Promise.race([
          proc.exited.catch(() => null),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 500)),
        ])
        return {
          ok: false,
          rttMs: null,
          state: 'error',
          mode: 'dedicated',
          connectMs,
          error: exitCode !== null && exitCode !== 0 ? `SSH exited with code ${exitCode}` : 'SSH probe closed unexpectedly',
        }
      }
      samples.push(Math.max(0, Math.round(performance.now() - t0)))
    }

    try { stdin.end?.() } catch { /* ignore */ }
    return {
      ok: true,
      rttMs: Math.max(...samples),
      state: 'ok',
      mode: 'dedicated',
      connectMs,
    }
  } catch (err) {
    if (timedOut) {
      return {
        ok: false,
        rttMs: samples.length > 0 ? Math.max(...samples) : Math.max(0, Math.round(performance.now() - startAll)),
        state: 'timeout',
        mode: 'dedicated',
        connectMs,
        error: 'SSH probe timed out',
      }
    }
    return {
      ok: false,
      rttMs: null,
      state: 'error',
      mode: 'dedicated',
      connectMs,
      error: err instanceof Error ? err.message : 'SSH probe failed',
    }
  } finally {
    clearTimeout(timer)
    try { stdin.end?.() } catch { /* ignore */ }
    try { void reader.cancel() } catch { /* ignore */ }
    try { proc.kill?.() } catch { /* ignore */ }
  }
}

async function runSshMuxControl(
  args: string[],
  spawnFn: typeof Bun.spawn,
  timeoutMs = 2000,
): Promise<number | null> {
  try {
    const proc = spawnFn(args, { stdout: 'ignore', stderr: 'ignore', env: sanitizedTmuxEnv() })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try { proc.kill?.() } catch { /* ignore */ }
    }, timeoutMs)
    try {
      const exitCode = await proc.exited
      return timedOut ? null : exitCode
    } finally {
      clearTimeout(timer)
    }
  } catch {
    return null
  }
}

function unlinkMatchingSockets(directory: string, prefix: string): string[] {
  const removed: string[] = []
  let entries: string[]
  try {
    entries = readdirSync(directory)
  } catch {
    return removed
  }
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue
    const fullPath = join(directory, entry)
    try {
      unlinkSync(fullPath)
      removed.push(entry)
    } catch {
      // Already removed by ssh -O exit or concurrent cleanup
    }
  }
  return removed
}

/**
 * Tear down deadlocked or stale SSH ControlMaster state for a host so the next
 * command establishes a fresh multiplexed connection. Always resets the
 * control-plane socket (`ctl-*`); also resets the PTY data-plane socket (`pty-*`)
 * if its health check fails.
 */
export async function resetRemoteSshControlMaster(
  host: string,
  extra = splitSshOptions(config.remoteSshOpts),
  spawnFn: typeof Bun.spawn = Bun.spawn,
  opts: { forcePty?: boolean } = {},
): Promise<{ controlReset: boolean; ptyReset: boolean; unlinked: string[] }> {
  const resolved = resolveSshSocketNamespace(host, extra, sshOptionTuning())
  const ctlOpts = remoteSshOptions(host, extra, 'control')
  await runSshMuxControl(['ssh', ...ctlOpts, '-O', 'exit', host], spawnFn)

  const unlinked: string[] = []
  let ptyReset = false
  if (resolved) {
    unlinked.push(...unlinkMatchingSockets(resolved.directory, `ctl-${resolved.namespace}-`))
    const hasPtySocket = hasChannelSocket(resolved, 'pty')
    if (hasPtySocket) {
      const ptyControlPath = `${resolved.directory}/pty-${resolved.namespace}-%C`
      const ptyMuxOpts = ['-o', 'BatchMode=yes', ...extra, '-o', 'ControlMaster=no', '-o', `ControlPath=${ptyControlPath}`]
      const shouldResetPty = opts.forcePty === true ||
        (await runSshMuxControl(['ssh', ...ptyMuxOpts, '-O', 'check', host], spawnFn)) !== 0
      if (shouldResetPty) {
        ptyReset = true
        await runSshMuxControl(['ssh', ...ptyMuxOpts, '-O', 'exit', host], spawnFn)
        unlinked.push(...unlinkMatchingSockets(resolved.directory, `pty-${resolved.namespace}-`))
      }
    }
  }

  recentProbes.delete(`${host}:control`)
  recentProbes.delete(`${host}:pty`)
  logger.warn('remote_ssh_control_reset', { host, ptyReset, forcePty: opts.forcePty === true, unlinked })
  return { controlReset: true, ptyReset, unlinked }
}

/**
 * Splits SSH options string, respecting quoted arguments.
 * Handles both single and double quotes.
 * Example: `-o "ProxyCommand ssh -W %h:%p bastion"` -> ['-o', 'ProxyCommand ssh -W %h:%p bastion']
 */
export function splitSshOptions(value: string): string[] {
  if (!value.trim()) return []
  const result: string[] = []
  let current = ''
  let inQuote: '"' | "'" | null = null

  for (let i = 0; i < value.length; i++) {
    const char = value[i]!
    if (inQuote) {
      if (char === inQuote) {
        inQuote = null
      } else {
        current += char
      }
    } else if (char === '"' || char === "'") {
      inQuote = char
    } else if (/\s/.test(char)) {
      if (current) {
        result.push(current)
        current = ''
      }
    } else {
      current += char
    }
  }

  if (current) {
    result.push(current)
  }

  return result
}
