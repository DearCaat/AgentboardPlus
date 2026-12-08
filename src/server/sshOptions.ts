import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { config } from './config'
import { logger } from './logger'
import { sanitizedTmuxEnv } from './tmuxEnv'

export type SshChannelKind = 'control' | 'pty'

const DEFAULT_SSH_CONNECT_TIMEOUT_S = 15
const DEFAULT_SSH_KEEPALIVE_INTERVAL_S = 30
const DEFAULT_SSH_KEEPALIVE_COUNT_MAX = 6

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
  // OpenSSH applies first-wins precedence. Keep BatchMode=yes first for
  // non-interactive safety, then place user-supplied extra options before
  // defaults so AGENTBOARD_REMOTE_SSH_OPTS can override ConnectTimeout and
  // ServerAlive* settings. Setting an env var to 0 omits the CLI flag so
  // ~/.ssh/config takes precedence.
  const options = [
    '-o', 'BatchMode=yes',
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
): Promise<{ controlReset: boolean; ptyReset: boolean; unlinked: string[] }> {
  const resolved = resolveSshSocketNamespace(host, extra, sshOptionTuning())
  const ctlOpts = remoteSshOptions(host, extra, 'control')
  await runSshMuxControl(['ssh', ...ctlOpts, '-O', 'exit', host], spawnFn)

  const unlinked: string[] = []
  let ptyReset = false
  if (resolved) {
    unlinked.push(...unlinkMatchingSockets(resolved.directory, `ctl-${resolved.namespace}-`))
    let hasPtySocket = false
    try {
      hasPtySocket = readdirSync(resolved.directory).some(name => name.startsWith(`pty-${resolved.namespace}-`))
    } catch {
      hasPtySocket = false
    }
    if (hasPtySocket) {
      const ptyOpts = remoteSshOptions(host, extra, 'pty')
      const checkCode = await runSshMuxControl(['ssh', ...ptyOpts, '-O', 'check', host], spawnFn)
      if (checkCode !== 0) {
        ptyReset = true
        await runSshMuxControl(['ssh', ...ptyOpts, '-O', 'exit', host], spawnFn)
        unlinked.push(...unlinkMatchingSockets(resolved.directory, `pty-${resolved.namespace}-`))
      }
    }
  }

  logger.warn('remote_ssh_control_reset', { host, ptyReset, unlinked })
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
