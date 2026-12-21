import { describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentType, Session } from '../../shared/types'
import {
  buildRemoteResumeCommand,
  canAutoResumeRecord,
  extractTmuxServerPid,
  HostRecoveryTracker,
  MAX_AUTO_RESUME_ATTEMPTS,
  parkDisplacedRetainedId,
  parseRetainedRemoteRecords,
  reconcileRetainedRecords,
  retainedKey,
  tmuxWindowNumericOrder,
  toRetainedView,
  type RetainedRemoteRecord,
} from '../workspaceRemoteRetention'

const FALLBACK_SHELL = 'exec "${SHELL:-/bin/sh}" -l'
const BASE_TMUX = 'agentboard'
const PATH_EXPORT = 'PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"'
const SHELL_LAUNCH_PREFIX = '"${SHELL:-/bin/sh}" -lic'

function wrapExpected(resumeCmd: string): string {
  const exe = resumeCmd.trim().split(/\s+/, 1)[0] ?? ''
  const inner = `${PATH_EXPORT}; _ab_run() { ${resumeCmd}; }; _t0=$(date +%s); _dl=$((_t0+180)); while ! command -v ${exe} >/dev/null 2>&1 && [ "$(date +%s)" -lt "$_dl" ]; do [ -z "\${_w:-}" ] && { printf "[agentboard] Waiting for %s...\\n" ${exe}; _w=1; }; sleep 2 || exit 130; hash -r 2>/dev/null || true; done; _a=0; while :; do _s=$(date +%s); _rc=0; _ab_run || _rc=$?; [ "$_rc" -eq 0 ] || [ "$_rc" -eq 130 ] || [ "$_rc" -eq 143 ] && break; _n=$(date +%s); [ $((_n-_s)) -ge 15 ] && [ "$_rc" -ne 78 ] && break; _a=$((_a+1)); [ "$_a" -ge 30 ] || [ "$_n" -ge "$_dl" ] && break; printf "[agentboard] %s exited (%s) during startup; retrying (%s/30)...\\n" ${exe} "$_rc" "$_a"; sleep 3 || exit 130; hash -r 2>/dev/null || true; done; exit "$_rc"`
  const quoted = `'${inner.replace(/'/g, "'\\''")}'`
  return `${SHELL_LAUNCH_PREFIX} ${quoted}; ${FALLBACK_SHELL}`
}

function templateFor(agentType: AgentType): string {
  switch (agentType) {
    case 'claude':
    case 'claude-rp':
      return 'claude --resume {sessionId}'
    case 'codex':
      return 'codex resume {sessionId}'
    case 'pi':
      return 'pi --session {logFilePath}'
    case 'omp':
      return 'omp --resume {logFilePath}'
    case 'antigravity':
      return 'agy --conversation {sessionId}'
    case 'gemini':
      return 'cpa-gemini --resume {sessionId}'
    case 'devin':
      return 'devin --resume {sessionId}'
    case 'grok':
      return 'grok --resume {sessionId}'
  }
}

function makeRemoteSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'remote:remote-host:work:@1',
    name: 'work',
    tmuxWindow: 'work:@1',
    projectPath: '/srv/project',
    status: 'waiting',
    lastActivity: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    source: 'external',
    host: 'remote-host',
    remote: true,
    agentType: 'claude',
    agentSessionId: '11111111-1111-1111-1111-111111111111',
    command: 'claude --dangerously-skip-permissions',
    remoteTmuxIdentity: '$0:1001:1700000000',
    ...overrides,
  }
}

function makeRetainedRecord(overrides: Partial<RetainedRemoteRecord> = {}): RetainedRemoteRecord {
  return {
    sessionId: 'remote:remote-host:work:@1',
    workspaceId: 'ws-1',
    host: 'remote-host',
    tmuxName: 'work',
    windowName: 'work',
    tmuxWindow: 'work:@1',
    projectPath: '/srv/project',
    agentType: 'claude',
    agentSessionId: '11111111-1111-1111-1111-111111111111',
    command: 'claude --dangerously-skip-permissions',
    remoteTmuxIdentity: '$0:1001:1700000000',
    lastSeenAt: '2026-01-01T00:00:00.000Z',
    status: 'live',
    autoResumeAttempts: 0,
    ...overrides,
  }
}

describe('extractTmuxServerPid', () => {
  test('extracts numeric server PID from valid remoteTmuxIdentity', () => {
    expect(extractTmuxServerPid('$0:42319:1700000000')).toBe('42319')
    expect(extractTmuxServerPid('$12: 987 :1700000000')).toBe('987')
  })

  test('returns null for missing or malformed identities', () => {
    expect(extractTmuxServerPid(undefined)).toBeNull()
    expect(extractTmuxServerPid('')).toBeNull()
    expect(extractTmuxServerPid('$0')).toBeNull()
    expect(extractTmuxServerPid('$0::1700000000')).toBeNull()
    expect(extractTmuxServerPid('$0:not-a-pid:1700000000')).toBeNull()
  })
})

describe('HostRecoveryTracker', () => {
  test('triggers recovery when host transitions from ok=false to ok=true', () => {
    const tracker = new HostRecoveryTracker(60_000)
    expect(tracker.observe('host-a', false, [], 1000)).toEqual({ recovered: false })
    expect(tracker.observe('host-a', true, [], 2000)).toEqual({ recovered: true })
    expect(tracker.isInRecoveryWindow('host-a', 62_000)).toBe(true)
    expect(tracker.isInRecoveryWindow('host-a', 62_001)).toBe(false)
  })

  test('triggers recovery when tmux serverPid changes while host remains ok=true', () => {
    const tracker = new HostRecoveryTracker(60_000)
    const oldSession = makeRemoteSession({ host: 'host-a', remoteTmuxIdentity: '$0:100:1700000000' })
    const newSession = makeRemoteSession({ host: 'host-a', remoteTmuxIdentity: '$0:200:1700000500' })

    expect(tracker.observe('host-a', true, [oldSession], 1000)).toEqual({ recovered: false })
    expect(tracker.observe('host-a', true, [newSession], 2000)).toEqual({ recovered: true })
  })

  test('triggers recovery when >= 2 live sessions drop to 0', () => {
    const tracker = new HostRecoveryTracker(60_000)
    const s1 = makeRemoteSession({ id: 'remote:host-a:w:@1', host: 'host-a', remoteTmuxIdentity: '$0:100:1700000000' })
    const s2 = makeRemoteSession({ id: 'remote:host-a:w:@2', host: 'host-a', remoteTmuxIdentity: '$1:100:1700000000' })

    expect(tracker.observe('host-a', true, [s1, s2], 1000)).toEqual({ recovered: false })
    expect(tracker.observe('host-a', true, [], 2000)).toEqual({ recovered: true })
  })

  test('does not trigger recovery for 1 -> 0 drop when host stays ok and serverPid is unchanged', () => {
    const tracker = new HostRecoveryTracker(60_000)
    const single = makeRemoteSession({ host: 'host-a', remoteTmuxIdentity: '$0:100:1700000000' })

    expect(tracker.observe('host-a', true, [single], 1000)).toEqual({ recovered: false })
    expect(tracker.observe('host-a', true, [], 2000)).toEqual({ recovered: false })
  })
})

describe('canAutoResumeRecord & buildRemoteResumeCommand', () => {
  test('preserves matching harness flags and strips previous resume arguments', () => {
    const claudeBuilt = buildRemoteResumeCommand(
      {
        agentType: 'claude',
        agentSessionId: '11111111-1111-1111-1111-111111111111',
        command: 'claude --dangerously-skip-permissions --resume 00000000-0000-0000-0000-000000000000 --model sonnet',
        tmuxName: 'work',
      },
      templateFor,
      FALLBACK_SHELL,
      BASE_TMUX,
    )
    expect(claudeBuilt).toEqual({
      command: wrapExpected('claude --dangerously-skip-permissions --model sonnet --resume 11111111-1111-1111-1111-111111111111'),
      isResume: true,
    })

    const codexBuilt = buildRemoteResumeCommand(
      {
        agentType: 'codex',
        agentSessionId: '22222222-2222-2222-2222-222222222222',
        command: 'codex --yolo resume 00000000-0000-0000-0000-000000000000',
        tmuxName: 'work',
      },
      templateFor,
      FALLBACK_SHELL,
      BASE_TMUX,
    )
    expect(codexBuilt).toEqual({
      command: wrapExpected('codex --yolo resume 22222222-2222-2222-2222-222222222222'),
      isResume: true,
    })

    const agyBuilt = buildRemoteResumeCommand(
      {
        agentType: 'antigravity',
        agentSessionId: '33333333-3333-3333-3333-333333333333',
        command: 'agy -c --sandbox --conversation 00000000-0000-0000-0000-000000000000',
        tmuxName: 'work',
      },
      templateFor,
      FALLBACK_SHELL,
      BASE_TMUX,
    )
    expect(agyBuilt).toEqual({
      command: wrapExpected('agy --sandbox --conversation 33333333-3333-3333-3333-333333333333'),
      isResume: true,
    })
  })

  test('never appends shell flags to harness command when original pane command is a shell', () => {
    for (const shellCmd of ['bash -l', 'exec "${SHELL:-/bin/sh}" -l', '/bin/zsh -i']) {
      const built = buildRemoteResumeCommand(
        {
          agentType: 'claude',
          agentSessionId: '11111111-1111-1111-1111-111111111111',
          command: shellCmd,
          tmuxName: 'work',
        },
        templateFor,
        FALLBACK_SHELL,
        BASE_TMUX,
      )
      expect(built).toEqual({
        command: wrapExpected('claude --resume 11111111-1111-1111-1111-111111111111'),
        isResume: true,
      })
    }
  })

  test('excludes logFilePath templates (pi/omp), missing agentSessionId, and reserved tmux names', () => {
    expect(canAutoResumeRecord({
      agentType: 'pi',
      agentSessionId: '11111111-1111-1111-1111-111111111111',
      tmuxName: 'work',
    }, templateFor, BASE_TMUX)).toBe(false)

    expect(canAutoResumeRecord({
      agentType: 'omp',
      agentSessionId: '11111111-1111-1111-1111-111111111111',
      tmuxName: 'work',
    }, templateFor, BASE_TMUX)).toBe(false)

    expect(canAutoResumeRecord({
      agentType: 'claude',
      agentSessionId: undefined,
      tmuxName: 'work',
    }, templateFor, BASE_TMUX)).toBe(false)

    expect(canAutoResumeRecord({
      agentType: 'claude',
      agentSessionId: '11111111-1111-1111-1111-111111111111',
      tmuxName: BASE_TMUX,
    }, templateFor, BASE_TMUX)).toBe(false)

    const fallback = buildRemoteResumeCommand(
      {
        agentType: 'pi',
        agentSessionId: '11111111-1111-1111-1111-111111111111',
        command: 'pi --fast',
        tmuxName: 'work',
      },
      templateFor,
      FALLBACK_SHELL,
      BASE_TMUX,
    )
    expect(fallback).toEqual({ command: FALLBACK_SHELL, isResume: false })

    const noId = buildRemoteResumeCommand(
      {
        agentType: 'codex',
        agentSessionId: undefined,
        command: 'codex --yolo',
        tmuxName: 'work',
      },
      templateFor,
      FALLBACK_SHELL,
      BASE_TMUX,
    )
    expect(noId).toEqual({ command: FALLBACK_SHELL, isResume: false })
  })

  test('restores YOLO and permission flags from harnessLaunchFlags even when command is fallback shell', () => {
    const agyBuilt = buildRemoteResumeCommand(
      {
        agentType: 'antigravity',
        agentSessionId: '33333333-3333-3333-3333-333333333333',
        command: FALLBACK_SHELL,
        harnessLaunchFlags: ['--dangerously-skip-permissions'],
        tmuxName: 'work',
      },
      templateFor,
      FALLBACK_SHELL,
      BASE_TMUX,
    )
    expect(agyBuilt).toEqual({
      command: wrapExpected('agy --dangerously-skip-permissions --conversation 33333333-3333-3333-3333-333333333333'),
      isResume: true,
    })

    const claudeBuilt = buildRemoteResumeCommand(
      {
        agentType: 'claude',
        agentSessionId: '11111111-1111-1111-1111-111111111111',
        command: FALLBACK_SHELL,
        harnessLaunchFlags: ['--dangerously-skip-permissions'],
        tmuxName: 'work',
      },
      templateFor,
      FALLBACK_SHELL,
      BASE_TMUX,
    )
    expect(claudeBuilt).toEqual({
      command: wrapExpected('claude --dangerously-skip-permissions --resume 11111111-1111-1111-1111-111111111111'),
      isResume: true,
    })

    const codexBuilt = buildRemoteResumeCommand(
      {
        agentType: 'codex',
        agentSessionId: '22222222-2222-2222-2222-222222222222',
        command: FALLBACK_SHELL,
        harnessLaunchFlags: ['--dangerously-bypass-approvals-and-sandbox'],
        tmuxName: 'work',
      },
      templateFor,
      FALLBACK_SHELL,
      BASE_TMUX,
    )
    expect(codexBuilt).toEqual({
      command: wrapExpected('codex --dangerously-bypass-approvals-and-sandbox resume 22222222-2222-2222-2222-222222222222'),
      isResume: true,
    })
  })

  test('strips trailing fallback shell from previous resume command without duplicating exec or polluting flags', () => {
    const claudeRebuilt = buildRemoteResumeCommand(
      {
        agentType: 'claude',
        agentSessionId: '11111111-1111-1111-1111-111111111111',
        command: `claude --dangerously-skip-permissions --resume 00000000-0000-0000-0000-000000000000; ${FALLBACK_SHELL}`,
        tmuxName: 'work',
      },
      templateFor,
      FALLBACK_SHELL,
      BASE_TMUX,
    )
    expect(claudeRebuilt).toEqual({
      command: wrapExpected('claude --dangerously-skip-permissions --resume 11111111-1111-1111-1111-111111111111'),
      isResume: true,
    })

    const agyRebuilt = buildRemoteResumeCommand(
      {
        agentType: 'antigravity',
        agentSessionId: '33333333-3333-3333-3333-333333333333',
        command: `agy --dangerously-skip-permissions -r 00000000-0000-0000-0000-000000000000; ${FALLBACK_SHELL}`,
        tmuxName: 'work',
      },
      templateFor,
      FALLBACK_SHELL,
      BASE_TMUX,
    )
    expect(agyRebuilt).toEqual({
      command: wrapExpected('agy --dangerously-skip-permissions --conversation 33333333-3333-3333-3333-333333333333'),
      isResume: true,
    })
  })

  test('shell-quotes flag values containing spaces in harnessLaunchFlags', () => {
    const built = buildRemoteResumeCommand(
      {
        agentType: 'claude',
        agentSessionId: '11111111-1111-1111-1111-111111111111',
        command: FALLBACK_SHELL,
        harnessLaunchFlags: ['--add-dir', '/path/with space'],
        tmuxName: 'work',
      },
      templateFor,
      FALLBACK_SHELL,
      BASE_TMUX,
    )
    expect(built).toEqual({
      command: wrapExpected("claude --add-dir '/path/with space' --resume 11111111-1111-1111-1111-111111111111"),
      isResume: true,
    })
  })

  test('unwraps inner PATH + wait loop + interactive login shell wrapper on repeated restart and supports legacy format', () => {
    const firstAgy = buildRemoteResumeCommand(
      {
        agentType: 'antigravity',
        agentSessionId: '33333333-3333-3333-3333-333333333333',
        command: FALLBACK_SHELL,
        harnessLaunchFlags: ['--dangerously-skip-permissions'],
        tmuxName: 'work',
      },
      templateFor,
      FALLBACK_SHELL,
      BASE_TMUX,
    )
    expect(firstAgy.command.startsWith(`${SHELL_LAUNCH_PREFIX} '${PATH_EXPORT}; `)).toBe(true)
    expect(firstAgy.command).toContain('while ! command -v agy')

    const secondAgy = buildRemoteResumeCommand(
      {
        agentType: 'antigravity',
        agentSessionId: '33333333-3333-3333-3333-333333333333',
        command: firstAgy.command,
        tmuxName: 'work',
      },
      templateFor,
      FALLBACK_SHELL,
      BASE_TMUX,
    )
    expect(secondAgy).toEqual({
      command: wrapExpected('agy --dangerously-skip-permissions --conversation 33333333-3333-3333-3333-333333333333'),
      isResume: true,
    })
    expect(secondAgy.command.match(/-lic /g)).toHaveLength(1)
    expect(secondAgy.command.match(/while ! command -v /g)).toHaveLength(1)
    expect(secondAgy.command.match(/; exec /g)).toHaveLength(1)

    const firstCodex = buildRemoteResumeCommand(
      {
        agentType: 'codex',
        agentSessionId: '22222222-2222-2222-2222-222222222222',
        command: FALLBACK_SHELL,
        harnessLaunchFlags: ['--dangerously-bypass-approvals-and-sandbox'],
        tmuxName: 'work',
      },
      templateFor,
      FALLBACK_SHELL,
      BASE_TMUX,
    )
    expect(firstCodex.command.startsWith(`${SHELL_LAUNCH_PREFIX} '${PATH_EXPORT}; `)).toBe(true)
    expect(firstCodex.command).toContain('while ! command -v codex')
    const secondCodex = buildRemoteResumeCommand(
      {
        agentType: 'codex',
        agentSessionId: '22222222-2222-2222-2222-222222222222',
        command: firstCodex.command,
        tmuxName: 'work',
      },
      templateFor,
      FALLBACK_SHELL,
      BASE_TMUX,
    )
    expect(secondCodex).toEqual({ command: firstCodex.command, isResume: true })
    expect(secondCodex.command.match(/while ! command -v /g)).toHaveLength(1)

    const firstClaudeWithSpace = buildRemoteResumeCommand(
      {
        agentType: 'claude',
        agentSessionId: '11111111-1111-1111-1111-111111111111',
        command: FALLBACK_SHELL,
        harnessLaunchFlags: ['--dangerously-skip-permissions', '--add-dir', '/path/with space'],
        tmuxName: 'work',
      },
      templateFor,
      FALLBACK_SHELL,
      BASE_TMUX,
    )
    expect(firstClaudeWithSpace.command.startsWith(`${SHELL_LAUNCH_PREFIX} '${PATH_EXPORT}; `)).toBe(true)
    expect(firstClaudeWithSpace.command).toContain('while ! command -v claude')
    expect(firstClaudeWithSpace.command).toContain(String.raw`'\''/path/with space'\''`)
    expect(firstClaudeWithSpace.command).toBe(
      wrapExpected("claude --dangerously-skip-permissions --add-dir '/path/with space' --resume 11111111-1111-1111-1111-111111111111"),
    )

    const secondClaudeWithSpace = buildRemoteResumeCommand(
      {
        agentType: 'claude',
        agentSessionId: '11111111-1111-1111-1111-111111111111',
        command: firstClaudeWithSpace.command,
        tmuxName: 'work',
      },
      templateFor,
      FALLBACK_SHELL,
      BASE_TMUX,
    )
    expect(secondClaudeWithSpace).toEqual({
      command: firstClaudeWithSpace.command,
      isResume: true,
    })
    expect(secondClaudeWithSpace.command.match(/-lic /g)).toHaveLength(1)
    expect(secondClaudeWithSpace.command.match(/while ! command -v /g)).toHaveLength(1)
    expect(secondClaudeWithSpace.command.match(/; exec /g)).toHaveLength(1)

    const legacyWrapped = `${PATH_EXPORT} ${SHELL_LAUNCH_PREFIX} 'claude --dangerously-skip-permissions --resume 00000000-0000-0000-0000-000000000000'; ${FALLBACK_SHELL}`
    const upgradedFromLegacy = buildRemoteResumeCommand(
      {
        agentType: 'claude',
        agentSessionId: '11111111-1111-1111-1111-111111111111',
        command: legacyWrapped,
        tmuxName: 'work',
      },
      templateFor,
      FALLBACK_SHELL,
      BASE_TMUX,
    )
    expect(upgradedFromLegacy).toEqual({
      command: wrapExpected('claude --dangerously-skip-permissions --resume 11111111-1111-1111-1111-111111111111'),
      isResume: true,
    })
    expect(upgradedFromLegacy.command.match(/-lic /g)).toHaveLength(1)
    expect(upgradedFromLegacy.command.match(/while ! command -v /g)).toHaveLength(1)
    expect(upgradedFromLegacy.command.match(/; exec /g)).toHaveLength(1)
  })

  test('retries when Claude wrapper exits early with "Claude version is not restored yet"', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agentboard-claude-retry-'))
    const binDir = join(tempRoot, '.local', 'bin')
    mkdirSync(binDir, { recursive: true })
    const counterFile = join(tempRoot, 'attempts')
    const markerFile = join(tempRoot, 'marker')
    const mockClaude = join(binDir, 'claude')
    writeFileSync(
      mockClaude,
      [
        '#!/bin/sh',
        'count=0',
        `if [ -f "${counterFile}" ]; then count=$(cat "${counterFile}"); fi`,
        'count=$((count + 1))',
        `printf "%s" "$count" > "${counterFile}"`,
        'if [ "$count" -eq 1 ]; then',
        '  printf "Claude version is not restored yet. See /tmp/h100-wsl-bridge/runtime-init.log.\n" >&2',
        '  exit 1',
        'fi',
        `printf "%s" "$*" > "${markerFile}"`,
        'exit 0',
      ].join('\n') + '\n',
    )
    chmodSync(mockClaude, 0o755)
    try {
      const sessionId = '0e39f319-e209-408f-af67-e43ebec103fc'
      const built = buildRemoteResumeCommand(
        {
          agentType: 'claude',
          agentSessionId: sessionId,
          command: FALLBACK_SHELL,
          harnessLaunchFlags: ['--dangerously-skip-permissions'],
          tmuxName: 'uni_1',
        },
        templateFor,
        '',
        BASE_TMUX,
      )
      const result = Bun.spawnSync(['/bin/sh', '-c', built.command], {
        stdout: 'pipe',
        stderr: 'pipe',
        env: {
          ...process.env,
          HOME: tempRoot,
          SHELL: '/bin/sh',
          PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        },
      })
      expect(result.exitCode).toBe(0)
      expect(readFileSync(counterFile, 'utf8')).toBe('2')
      expect(readFileSync(markerFile, 'utf8')).toContain(`--resume ${sessionId}`)
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  test('does not retry when harness exits 0 or 130 (SIGINT)', () => {
    for (const code of [0, 130]) {
      const tempRoot = mkdtempSync(join(tmpdir(), `agentboard-claude-noretry-${code}-`))
      const binDir = join(tempRoot, '.local', 'bin')
      mkdirSync(binDir, { recursive: true })
      const counterFile = join(tempRoot, 'attempts')
      const mockClaude = join(binDir, 'claude')
      writeFileSync(
        mockClaude,
        `#!/bin/sh\ncount=$(cat "${counterFile}" 2>/dev/null || echo 0)\ncount=$((count + 1))\necho "$count" > "${counterFile}"\nexit ${code}\n`,
      )
      chmodSync(mockClaude, 0o755)
      try {
        const built = buildRemoteResumeCommand(
          {
            agentType: 'claude',
            agentSessionId: '11111111-1111-1111-1111-111111111111',
            command: 'claude --resume 00000000-0000-0000-0000-000000000000',
            tmuxName: 'work',
          },
          templateFor,
          '',
          BASE_TMUX,
        )
        const result = Bun.spawnSync(['/bin/sh', '-c', built.command], {
          stdout: 'pipe',
          stderr: 'pipe',
          env: {
            ...process.env,
            HOME: tempRoot,
            SHELL: '/bin/sh',
            PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
          },
        })
        expect(result.exitCode).toBe(code)
        expect(readFileSync(counterFile, 'utf8').trim()).toBe('1')
      } finally {
        rmSync(tempRoot, { recursive: true, force: true })
      }
    }
  })

  test('stripTrailingShellFallback extracts flags idempotently from old _w=0 wait-loop format too', () => {
    const oldWaitLoopWrapped =
      `${SHELL_LAUNCH_PREFIX} '${PATH_EXPORT}; _w=0; while ! command -v claude >/dev/null 2>&1 && [ $_w -lt 90 ]; do sleep 2; _w=$((_w+1)); done; claude --dangerously-skip-permissions --model opus --resume 00000000-0000-0000-0000-000000000000'; ${FALLBACK_SHELL}`
    const upgraded = buildRemoteResumeCommand(
      {
        agentType: 'claude',
        agentSessionId: '11111111-1111-1111-1111-111111111111',
        command: oldWaitLoopWrapped,
        tmuxName: 'work',
      },
      templateFor,
      FALLBACK_SHELL,
      BASE_TMUX,
    )
    expect(upgraded).toEqual({
      command: wrapExpected('claude --dangerously-skip-permissions --model opus --resume 11111111-1111-1111-1111-111111111111'),
      isResume: true,
    })
  })
})

describe('reconcileRetainedRecords', () => {
  test('tracks only remote sessions inside workspaceMembership and ignores non-workspace or local sessions', () => {
    const wsRemote = makeRemoteSession({ id: 'remote:host-a:work:@1', host: 'host-a' })
    const nonWsRemote = makeRemoteSession({ id: 'remote:host-a:other:@2', host: 'host-a' })
    const localSession = makeRemoteSession({ id: 'agentboard:1', remote: false, host: 'local' })

    const result = reconcileRetainedRecords({
      existing: [],
      workspaceMembership: new Map([['ws-1', new Set([wsRemote.id, localSession.id])]]),
      liveSessions: [wsRemote, nonWsRemote, localSession],
      hostOk: new Map([['host-a', true]]),
      hostRecovered: new Set(),
      explicitlyRemovedIds: new Set(),
      inFlightKeys: new Set(),
      getTemplate: templateFor,
      baseTmuxSession: BASE_TMUX,
      now: 10_000,
    })

    expect(result.records).toHaveLength(1)
    expect(result.records[0]?.sessionId).toBe(wsRemote.id)
    expect(result.records[0]?.status).toBe('live')
    expect(result.changed).toBe(true)
  })

  test('marks missing workspace remote sessions offline when host is down (ok=false)', () => {
    const prev = makeRetainedRecord({
      sessionId: 'remote:host-a:work:@1',
      host: 'host-a',
      status: 'live',
    })

    const result = reconcileRetainedRecords({
      existing: [prev],
      workspaceMembership: new Map([['ws-1', new Set([prev.sessionId])]]),
      liveSessions: [],
      hostOk: new Map([['host-a', false]]),
      hostRecovered: new Set(),
      explicitlyRemovedIds: new Set(),
      inFlightKeys: new Set(),
      getTemplate: templateFor,
      baseTmuxSession: BASE_TMUX,
      now: 20_000,
    })

    expect(result.records).toHaveLength(1)
    expect(result.records[0]?.status).toBe('offline')
    expect(result.toAutoResume).toEqual([])
    const view = toRetainedView(result.records[0]!, templateFor, BASE_TMUX)
    expect(view?.status).toBe('offline')
    expect(view?.canAutoResume).toBe(true)
  })

  test('queues resumable records to toAutoResume on host recovery and marks non-resumable ones needs-manual', () => {
    const resumable = makeRetainedRecord({
      sessionId: 'remote:host-a:work:@1',
      host: 'host-a',
      status: 'offline',
      agentType: 'claude',
      agentSessionId: '11111111-1111-1111-1111-111111111111',
    })
    const manual = makeRetainedRecord({
      sessionId: 'remote:host-a:shell:@2',
      host: 'host-a',
      tmuxName: 'shell',
      tmuxWindow: 'shell:@2',
      status: 'offline',
      agentType: undefined,
      agentSessionId: undefined,
    })

    const result = reconcileRetainedRecords({
      existing: [resumable, manual],
      workspaceMembership: new Map([['ws-1', new Set([resumable.sessionId, manual.sessionId])]]),
      liveSessions: [],
      hostOk: new Map([['host-a', true]]),
      hostRecovered: new Set(['host-a']),
      explicitlyRemovedIds: new Set(),
      inFlightKeys: new Set(),
      getTemplate: templateFor,
      baseTmuxSession: BASE_TMUX,
      now: 30_000,
    })

    expect(result.toAutoResume.map((r) => r.sessionId)).toEqual([resumable.sessionId])
    const byId = new Map(result.records.map((r) => [r.sessionId, r]))
    expect(byId.get(resumable.sessionId)?.status).toBe('resuming')
    expect(byId.get(manual.sessionId)?.status).toBe('needs-manual')
  })

  test('deduplicates and emits remap when a live session on same host already owns (agentType, agentSessionId)', () => {
    const oldRec = makeRetainedRecord({
      sessionId: 'remote:host-a:work:@1',
      host: 'host-a',
      status: 'offline',
      agentType: 'codex',
      agentSessionId: '22222222-2222-2222-2222-222222222222',
    })
    const newLive = makeRemoteSession({
      id: 'remote:host-a:work:@9',
      tmuxWindow: 'work:@9',
      host: 'host-a',
      agentType: 'codex',
      agentSessionId: '22222222-2222-2222-2222-222222222222',
      remoteTmuxIdentity: '$0:999:1700000999',
    })

    const result = reconcileRetainedRecords({
      existing: [oldRec],
      workspaceMembership: new Map([['ws-1', new Set([oldRec.sessionId])]]),
      liveSessions: [newLive],
      hostOk: new Map([['host-a', true]]),
      hostRecovered: new Set(['host-a']),
      explicitlyRemovedIds: new Set(),
      inFlightKeys: new Set(),
      getTemplate: templateFor,
      baseTmuxSession: BASE_TMUX,
      now: 40_000,
    })

    expect(result.toAutoResume).toEqual([])
    expect(result.remaps).toEqual([
      { workspaceId: 'ws-1', oldSessionId: oldRec.sessionId, newSession: newLive },
    ])
    expect(result.records).toHaveLength(1)
    expect(result.records[0]?.sessionId).toBe(newLive.id)
    expect(result.records[0]?.status).toBe('live')
  })

  test('does not auto-resume when host stays continuously online and marks needs-manual', () => {
    const prev = makeRetainedRecord({
      sessionId: 'remote:host-a:work:@1',
      host: 'host-a',
      status: 'live',
    })

    const result = reconcileRetainedRecords({
      existing: [prev],
      workspaceMembership: new Map([['ws-1', new Set([prev.sessionId])]]),
      liveSessions: [],
      hostOk: new Map([['host-a', true]]),
      hostRecovered: new Set(),
      explicitlyRemovedIds: new Set(),
      inFlightKeys: new Set(),
      getTemplate: templateFor,
      baseTmuxSession: BASE_TMUX,
      now: 50_000,
    })

    expect(result.toAutoResume).toEqual([])
    expect(result.records[0]?.status).toBe('needs-manual')
    expect(result.records[0]?.statusMessage).toBe('Session exited')
  })

  test('immediately purges records whose IDs are in explicitlyRemovedIds', () => {
    const prev = makeRetainedRecord({
      sessionId: 'remote:host-a:work:@1',
      host: 'host-a',
      status: 'offline',
    })

    const result = reconcileRetainedRecords({
      existing: [prev],
      workspaceMembership: new Map([['ws-1', new Set([prev.sessionId])]]),
      liveSessions: [],
      hostOk: new Map([['host-a', true]]),
      hostRecovered: new Set(['host-a']),
      explicitlyRemovedIds: new Set([prev.sessionId]),
      inFlightKeys: new Set(),
      getTemplate: templateFor,
      baseTmuxSession: BASE_TMUX,
      now: 60_000,
    })

    expect(result.records).toEqual([])
    expect(result.toAutoResume).toEqual([])
    expect(result.changed).toBe(true)
  })

  test('respects retry backoff window and caps auto-resume at 3 attempts', () => {
    const waitingBackoff = makeRetainedRecord({
      sessionId: 'remote:host-a:work:@1',
      host: 'host-a',
      status: 'offline',
      autoResumeAttempts: 1,
      nextRetryAt: 100_000,
    })

    const beforeBackoff = reconcileRetainedRecords({
      existing: [waitingBackoff],
      workspaceMembership: new Map([['ws-1', new Set([waitingBackoff.sessionId])]]),
      liveSessions: [],
      hostOk: new Map([['host-a', true]]),
      hostRecovered: new Set(['host-a']),
      explicitlyRemovedIds: new Set(),
      inFlightKeys: new Set(),
      getTemplate: templateFor,
      baseTmuxSession: BASE_TMUX,
      now: 99_999,
    })
    expect(beforeBackoff.toAutoResume).toEqual([])
    expect(beforeBackoff.records[0]?.status).toBe('offline')

    const atBackoff = reconcileRetainedRecords({
      existing: [waitingBackoff],
      workspaceMembership: new Map([['ws-1', new Set([waitingBackoff.sessionId])]]),
      liveSessions: [],
      hostOk: new Map([['host-a', true]]),
      hostRecovered: new Set(['host-a']),
      explicitlyRemovedIds: new Set(),
      inFlightKeys: new Set(),
      getTemplate: templateFor,
      baseTmuxSession: BASE_TMUX,
      now: 100_000,
    })
    expect(atBackoff.toAutoResume.map((r) => r.sessionId)).toEqual([waitingBackoff.sessionId])
    expect(atBackoff.records[0]?.status).toBe('resuming')

    const exhausted = makeRetainedRecord({
      sessionId: 'remote:host-a:work:@1',
      host: 'host-a',
      status: 'offline',
      autoResumeAttempts: MAX_AUTO_RESUME_ATTEMPTS,
    })
    const capped = reconcileRetainedRecords({
      existing: [exhausted],
      workspaceMembership: new Map([['ws-1', new Set([exhausted.sessionId])]]),
      liveSessions: [],
      hostOk: new Map([['host-a', true]]),
      hostRecovered: new Set(['host-a']),
      explicitlyRemovedIds: new Set(),
      inFlightKeys: new Set(),
      getTemplate: templateFor,
      baseTmuxSession: BASE_TMUX,
      now: 200_000,
    })
    expect(capped.toAutoResume).toEqual([])
    expect(capped.records[0]?.status).toBe('failed')
  })

  test('orders same-session windows numerically (@0 < @1 < @10) and serializes per (host, tmuxName)', () => {
    expect(tmuxWindowNumericOrder('work:@0')).toBe(0)
    expect(tmuxWindowNumericOrder('work:@1')).toBe(1)
    expect(tmuxWindowNumericOrder('work:@10')).toBe(10)

    const w10 = makeRetainedRecord({
      sessionId: 'remote:host-a:work:@10',
      host: 'host-a',
      tmuxName: 'work',
      tmuxWindow: 'work:@10',
      status: 'offline',
      agentSessionId: '10101010-1010-1010-1010-101010101010',
    })
    const w1 = makeRetainedRecord({
      sessionId: 'remote:host-a:work:@1',
      host: 'host-a',
      tmuxName: 'work',
      tmuxWindow: 'work:@1',
      status: 'offline',
      agentSessionId: '11111111-1111-1111-1111-111111111111',
    })
    const w0 = makeRetainedRecord({
      sessionId: 'remote:host-a:work:@0',
      host: 'host-a',
      tmuxName: 'work',
      tmuxWindow: 'work:@0',
      status: 'offline',
      agentSessionId: '00000000-0000-0000-0000-000000000000',
    })

    const result = reconcileRetainedRecords({
      existing: [w10, w1, w0],
      workspaceMembership: new Map([['ws-1', new Set([w10.sessionId, w1.sessionId, w0.sessionId])]]),
      liveSessions: [],
      hostOk: new Map([['host-a', true]]),
      hostRecovered: new Set(['host-a']),
      explicitlyRemovedIds: new Set(),
      inFlightKeys: new Set(),
      getTemplate: templateFor,
      baseTmuxSession: BASE_TMUX,
      now: 210_000,
    })

    expect(result.toAutoResume.map((r) => r.sessionId)).toEqual([w0.sessionId])
    const byId = new Map(result.records.map((r) => [r.sessionId, r]))
    expect(byId.get(w0.sessionId)?.status).toBe('resuming')
    expect(byId.get(w1.sessionId)?.status).toBe('offline')
    expect(byId.get(w10.sessionId)?.status).toBe('offline')
  })

  test('throttles across different tmuxNames via maxConcurrentPerHost while keeping throttled records offline', () => {
    const a = makeRetainedRecord({
      sessionId: 'remote:host-a:alpha:@0',
      host: 'host-a',
      tmuxName: 'alpha',
      tmuxWindow: 'alpha:@0',
      status: 'offline',
      agentSessionId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    })
    const b = makeRetainedRecord({
      sessionId: 'remote:host-a:beta:@0',
      host: 'host-a',
      tmuxName: 'beta',
      tmuxWindow: 'beta:@0',
      status: 'offline',
      agentSessionId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
    })
    const c = makeRetainedRecord({
      sessionId: 'remote:host-a:gamma:@0',
      host: 'host-a',
      tmuxName: 'gamma',
      tmuxWindow: 'gamma:@0',
      status: 'offline',
      agentSessionId: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
    })

    const result = reconcileRetainedRecords({
      existing: [a, b, c],
      workspaceMembership: new Map([['ws-1', new Set([a.sessionId, b.sessionId, c.sessionId])]]),
      liveSessions: [],
      hostOk: new Map([['host-a', true]]),
      hostRecovered: new Set(['host-a']),
      explicitlyRemovedIds: new Set(),
      inFlightKeys: new Set(),
      maxConcurrentPerHost: 2,
      getTemplate: templateFor,
      baseTmuxSession: BASE_TMUX,
      now: 220_000,
    })

    expect(result.toAutoResume.map((r) => r.sessionId)).toEqual([a.sessionId, b.sessionId])
    const byId = new Map(result.records.map((r) => [r.sessionId, r]))
    expect(byId.get(a.sessionId)?.status).toBe('resuming')
    expect(byId.get(b.sessionId)?.status).toBe('resuming')
    expect(byId.get(c.sessionId)?.status).toBe('offline')
  })

  test('protects non-live retained record from being overwritten by a recycled window ID with a different agentSessionId', () => {
    const convA = '11111111-1111-1111-1111-111111111111'
    const convB = '22222222-2222-2222-2222-222222222222'
    const retainedA = makeRetainedRecord({
      sessionId: 'remote:host-a:work:@0',
      host: 'host-a',
      tmuxName: 'work',
      tmuxWindow: 'work:@0',
      status: 'offline',
      agentType: 'claude',
      agentSessionId: convA,
    })
    const liveB = makeRemoteSession({
      id: 'remote:host-a:work:@0',
      host: 'host-a',
      tmuxWindow: 'work:@0',
      agentType: 'claude',
      agentSessionId: convB,
    })

    const result = reconcileRetainedRecords({
      existing: [retainedA],
      workspaceMembership: new Map([['ws-1', new Set([retainedA.sessionId])]]),
      liveSessions: [liveB],
      hostOk: new Map([['host-a', true]]),
      hostRecovered: new Set(['host-a']),
      explicitlyRemovedIds: new Set(),
      inFlightKeys: new Set(),
      getTemplate: templateFor,
      baseTmuxSession: BASE_TMUX,
      now: 230_000,
    })

    expect(result.records).toHaveLength(1)
    expect(result.records[0]?.agentSessionId).toBe(convA)
    expect(result.records[0]?.status).toBe('resuming')
    expect(result.toAutoResume.map((r) => r.agentSessionId)).toEqual([convA])
  })

  test('persists harnessLaunchFlags from live sessions, preserves on undefined, and detects changes to []', () => {
    const liveWithFlags = makeRemoteSession({
      id: 'remote:host-a:work:@1',
      host: 'host-a',
      harnessLaunchFlags: ['--dangerously-skip-permissions'],
    })

    const initial = reconcileRetainedRecords({
      existing: [],
      workspaceMembership: new Map([['ws-1', new Set([liveWithFlags.id])]]),
      liveSessions: [liveWithFlags],
      hostOk: new Map([['host-a', true]]),
      hostRecovered: new Set(),
      explicitlyRemovedIds: new Set(),
      inFlightKeys: new Set(),
      getTemplate: templateFor,
      baseTmuxSession: BASE_TMUX,
      now: 240_000,
    })
    expect(initial.changed).toBe(true)
    expect(initial.records[0]?.harnessLaunchFlags).toEqual(['--dangerously-skip-permissions'])

    const liveUndefinedFlags = makeRemoteSession({
      id: 'remote:host-a:work:@1',
      host: 'host-a',
      harnessLaunchFlags: undefined,
    })
    const preserved = reconcileRetainedRecords({
      existing: initial.records,
      workspaceMembership: new Map([['ws-1', new Set([liveWithFlags.id])]]),
      liveSessions: [liveUndefinedFlags],
      hostOk: new Map([['host-a', true]]),
      hostRecovered: new Set(),
      explicitlyRemovedIds: new Set(),
      inFlightKeys: new Set(),
      getTemplate: templateFor,
      baseTmuxSession: BASE_TMUX,
      now: 245_000,
    })
    expect(preserved.changed).toBe(false)
    expect(preserved.records[0]?.harnessLaunchFlags).toEqual(['--dangerously-skip-permissions'])

    const liveClearedFlags = makeRemoteSession({
      id: 'remote:host-a:work:@1',
      host: 'host-a',
      harnessLaunchFlags: [],
    })
    const cleared = reconcileRetainedRecords({
      existing: preserved.records,
      workspaceMembership: new Map([['ws-1', new Set([liveWithFlags.id])]]),
      liveSessions: [liveClearedFlags],
      hostOk: new Map([['host-a', true]]),
      hostRecovered: new Set(),
      explicitlyRemovedIds: new Set(),
      inFlightKeys: new Set(),
      getTemplate: templateFor,
      baseTmuxSession: BASE_TMUX,
      now: 250_000,
    })
    expect(cleared.changed).toBe(true)
    expect(cleared.records[0]?.harnessLaunchFlags).toEqual([])
  })

  test('remaps renamed remote tmux session by (host, remoteTmuxIdentity, windowId) and preserves harness metadata', () => {
    const prev = makeRetainedRecord({
      sessionId: 'remote:host-a:maintenance:@3',
      host: 'host-a',
      tmuxName: 'maintenance',
      windowName: 'maintenance',
      tmuxWindow: 'maintenance:@3',
      remoteTmuxIdentity: '$5:1001:1700000000',
      agentType: 'antigravity',
      agentSessionId: '33333333-3333-3333-3333-333333333333',
      harnessLaunchFlags: ['--dangerously-skip-permissions'],
      status: 'live',
    })
    const renamedLive = makeRemoteSession({
      id: 'remote:host-a:ops:@3',
      host: 'host-a',
      name: 'ops',
      tmuxWindow: 'ops:@3',
      remoteTmuxIdentity: '$5:1001:1700000000',
      agentType: undefined,
      agentSessionId: undefined,
      harnessLaunchFlags: undefined,
    })

    const result = reconcileRetainedRecords({
      existing: [prev],
      workspaceMembership: new Map([['ws-1', new Set([prev.sessionId])]]),
      liveSessions: [renamedLive],
      hostOk: new Map([['host-a', true]]),
      hostRecovered: new Set(),
      explicitlyRemovedIds: new Set(),
      inFlightKeys: new Set(),
      getTemplate: templateFor,
      baseTmuxSession: BASE_TMUX,
      now: 260_000,
    })

    expect(result.toAutoResume).toEqual([])
    expect(result.remaps).toEqual([
      { workspaceId: 'ws-1', oldSessionId: prev.sessionId, newSession: renamedLive },
    ])
    expect(result.records).toHaveLength(1)
    expect(result.records[0]?.sessionId).toBe('remote:host-a:ops:@3')
    expect(result.records[0]?.tmuxName).toBe('ops')
    expect(result.records[0]?.tmuxWindow).toBe('ops:@3')
    expect(result.records[0]?.status).toBe('live')
    expect(result.records[0]?.agentType).toBe('antigravity')
    expect(result.records[0]?.agentSessionId).toBe('33333333-3333-3333-3333-333333333333')
    expect(result.records[0]?.harnessLaunchFlags).toEqual(['--dangerously-skip-permissions'])
  })

  test('does not remap by windowId when remoteTmuxIdentity changes after server restart without matching agentSessionId', () => {
    const prev = makeRetainedRecord({
      sessionId: 'remote:host-a:maintenance:@3',
      host: 'host-a',
      tmuxName: 'maintenance',
      windowName: 'maintenance',
      tmuxWindow: 'maintenance:@3',
      remoteTmuxIdentity: '$5:1001:1700000000',
      agentType: 'claude',
      agentSessionId: '11111111-1111-1111-1111-111111111111',
      status: 'offline',
    })
    const restartedOtherLive = makeRemoteSession({
      id: 'remote:host-a:ops:@3',
      host: 'host-a',
      name: 'ops',
      tmuxWindow: 'ops:@3',
      remoteTmuxIdentity: '$5:2002:1700000500',
      agentType: 'claude',
      agentSessionId: undefined,
    })

    const result = reconcileRetainedRecords({
      existing: [prev],
      workspaceMembership: new Map([['ws-1', new Set([prev.sessionId])]]),
      liveSessions: [restartedOtherLive],
      hostOk: new Map([['host-a', true]]),
      hostRecovered: new Set(['host-a']),
      explicitlyRemovedIds: new Set(),
      inFlightKeys: new Set(),
      getTemplate: templateFor,
      baseTmuxSession: BASE_TMUX,
      now: 270_000,
    })

    expect(result.remaps).toEqual([])
    expect(result.records).toHaveLength(1)
    expect(result.records[0]?.sessionId).toBe(prev.sessionId)
    expect(result.records[0]?.tmuxName).toBe('maintenance')
    expect(result.records[0]?.status).toBe('resuming')
    expect(result.toAutoResume.map((r) => r.sessionId)).toEqual([prev.sessionId])
  })

  test('clears stale previous agentSessionId when live codex session switches to a conflicting codexFooterShortId', () => {
    const prev = makeRetainedRecord({
      sessionId: 'remote:host-a:review:@2',
      host: 'host-a',
      tmuxName: 'review',
      windowName: 'review',
      tmuxWindow: 'review:@2',
      agentType: 'codex',
      agentSessionId: '03a11111-1111-7000-8000-000000000001',
      command: FALLBACK_SHELL,
      remoteTmuxIdentity: '$2:300:1700000200',
    })
    const liveSwitched = makeRemoteSession({
      id: 'remote:host-a:review:@2',
      host: 'host-a',
      name: 'review',
      tmuxWindow: 'review:@2',
      agentType: 'codex',
      agentSessionId: undefined,
      codexFooterShortId: '03b22222',
      command: FALLBACK_SHELL,
      remoteTmuxIdentity: '$2:300:1700000200',
    })

    const result = reconcileRetainedRecords({
      existing: [prev],
      workspaceMembership: new Map([['ws-1', new Set([prev.sessionId])]]),
      liveSessions: [liveSwitched],
      hostOk: new Map([['host-a', true]]),
      hostRecovered: new Set(),
      explicitlyRemovedIds: new Set(),
      inFlightKeys: new Set(),
      getTemplate: templateFor,
      baseTmuxSession: BASE_TMUX,
      now: 280_000,
    })

    expect(result.changed).toBe(true)
    expect(result.records).toHaveLength(1)
    expect(result.records[0]?.agentSessionId).toBeUndefined()
  })

  test('preserves previous agentSessionId when live codexFooterShortId is undefined or matches previous prefix', () => {
    const prevId = '03a11111-1111-7000-8000-000000000001'
    const prev = makeRetainedRecord({
      sessionId: 'remote:host-a:review:@2',
      host: 'host-a',
      tmuxName: 'review',
      windowName: 'review',
      tmuxWindow: 'review:@2',
      agentType: 'codex',
      agentSessionId: prevId,
      command: FALLBACK_SHELL,
      remoteTmuxIdentity: '$2:300:1700000200',
    })

    const withoutShortId = reconcileRetainedRecords({
      existing: [prev],
      workspaceMembership: new Map([['ws-1', new Set([prev.sessionId])]]),
      liveSessions: [
        makeRemoteSession({
          id: prev.sessionId,
          host: 'host-a',
          name: 'review',
          tmuxWindow: 'review:@2',
          agentType: 'codex',
          agentSessionId: undefined,
          codexFooterShortId: undefined,
          command: FALLBACK_SHELL,
          remoteTmuxIdentity: '$2:300:1700000200',
        }),
      ],
      hostOk: new Map([['host-a', true]]),
      hostRecovered: new Set(),
      explicitlyRemovedIds: new Set(),
      inFlightKeys: new Set(),
      getTemplate: templateFor,
      baseTmuxSession: BASE_TMUX,
      now: 285_000,
    })
    expect(withoutShortId.changed).toBe(false)
    expect(withoutShortId.records[0]?.agentSessionId).toBe(prevId)

    const matchingPrefix = reconcileRetainedRecords({
      existing: [prev],
      workspaceMembership: new Map([['ws-1', new Set([prev.sessionId])]]),
      liveSessions: [
        makeRemoteSession({
          id: prev.sessionId,
          host: 'host-a',
          name: 'review',
          tmuxWindow: 'review:@2',
          agentType: 'codex',
          agentSessionId: undefined,
          codexFooterShortId: '03A11111',
          command: FALLBACK_SHELL,
          remoteTmuxIdentity: '$2:300:1700000200',
        }),
      ],
      hostOk: new Map([['host-a', true]]),
      hostRecovered: new Set(),
      explicitlyRemovedIds: new Set(),
      inFlightKeys: new Set(),
      getTemplate: templateFor,
      baseTmuxSession: BASE_TMUX,
      now: 290_000,
    })
    expect(matchingPrefix.changed).toBe(false)
    expect(matchingPrefix.records[0]?.agentSessionId).toBe(prevId)
  })
})

describe('parkDisplacedRetainedId', () => {
  test('generates collision-free parked IDs and increments past existing suffixes', () => {
    const baseId = 'remote:host-a:work:@0'
    const first = parkDisplacedRetainedId(baseId, new Set())
    expect(first).toBe('retained:remote:host-a:work:@0#1')

    const second = parkDisplacedRetainedId(baseId, new Set([first]))
    expect(second).toBe('retained:remote:host-a:work:@0#2')

    const alreadyPrefixed = parkDisplacedRetainedId('retained:remote:host-a:work:@0', new Set([first]))
    expect(alreadyPrefixed).toBe('retained:remote:host-a:work:@0#2')
  })
})


describe('parseRetainedRemoteRecords & retainedKey', () => {
  test('resets stale resuming status to offline on server restart and filters invalid rows', () => {
    expect(retainedKey('ws-1', 's1')).toBe('ws-1\0s1')
    const raw = JSON.stringify([
      {
        sessionId: 'remote:host-a:work:@1',
        workspaceId: 'ws-1',
        host: 'host-a',
        tmuxName: 'work',
        windowName: 'work',
        tmuxWindow: 'work:@1',
        projectPath: '/srv/project',
        status: 'resuming',
        autoResumeAttempts: 2,
      },
      { sessionId: '' },
    ])
    const parsed = parseRetainedRemoteRecords(raw)
    expect(parsed).toHaveLength(1)
    expect(parsed[0]?.status).toBe('offline')
    expect(parsed[0]?.autoResumeAttempts).toBe(2)
  })

  test('parses and filters harnessLaunchFlags in retained records', () => {
    const valid256 = 'a'.repeat(256)
    const tooLong = 'b'.repeat(257)
    const manyFlags = Array.from({ length: 26 }, (_, i) => `flag-${i}`)

    const raw = JSON.stringify([
      {
        sessionId: 'remote:host-a:work:@1',
        workspaceId: 'ws-1',
        host: 'host-a',
        tmuxName: 'work',
        windowName: 'work',
        tmuxWindow: 'work:@1',
        projectPath: '/srv/project',
        status: 'offline',
        autoResumeAttempts: 0,
        harnessLaunchFlags: ['--dangerously-skip-permissions', '', 42, null, tooLong, valid256],
      },
      {
        sessionId: 'remote:host-a:work:@2',
        workspaceId: 'ws-1',
        host: 'host-a',
        tmuxName: 'work',
        windowName: 'work',
        tmuxWindow: 'work:@2',
        projectPath: '/srv/project',
        status: 'offline',
        autoResumeAttempts: 0,
        harnessLaunchFlags: manyFlags,
      },
    ])

    const parsed = parseRetainedRemoteRecords(raw)
    expect(parsed).toHaveLength(2)
    expect(parsed[0]?.harnessLaunchFlags).toEqual(['--dangerously-skip-permissions', valid256])
    expect(parsed[1]?.harnessLaunchFlags).toHaveLength(24)
    expect(parsed[1]?.harnessLaunchFlags).toEqual(manyFlags.slice(0, 24))
  })
})
