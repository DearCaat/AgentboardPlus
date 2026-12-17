import { describe, expect, test } from 'bun:test'
import { agentFamily, inferAgentType, normalizePaneStartCommand } from '../agentDetection'

describe('inferAgentType', () => {
  test('detects devin commands', () => {
    expect(inferAgentType('devin')).toBe('devin')
    expect(inferAgentType('devin --sandbox')).toBe('devin')
    expect(inferAgentType('/opt/homebrew/bin/devin')).toBe('devin')
    expect(inferAgentType('bash -lc devin')).toBe('devin')
    expect(inferAgentType('"devin -r abc123"')).toBe('devin')
    expect(inferAgentType('devin-cli')).toBe('devin')
  })

  test('detects Antigravity CLI by its executable, including a wrapped launch', () => {
    expect(inferAgentType('agy')).toBe('antigravity')
    expect(inferAgentType("bash -lc '/opt/bin/agy --conversation abc'")).toBe('antigravity')
    expect(inferAgentType('echo agy')).toBeUndefined()
    expect(inferAgentType('agy-helper')).toBeUndefined()
  })

  test('detects other agents', () => {
    expect(inferAgentType('claude')).toBe('claude')
    expect(inferAgentType('/usr/local/bin/claude --model opus')).toBe('claude')
    expect(inferAgentType('npx codex')).toBe('codex')
    expect(inferAgentType('codex --search')).toBe('codex')
    expect(inferAgentType('pi')).toBe('pi')
    expect(inferAgentType('cpa-gemini')).toBe('gemini')
    expect(inferAgentType('/usr/local/bin/cpa-gemini --model gemini4-neon --mode task')).toBe('gemini')
    expect(inferAgentType("bash -lc 'cpa-gemini --resume sess-1'")).toBe('gemini')
    expect(inferAgentType('echo cpa-gemini')).toBeUndefined()
  })

  test('detects omp binary and package invocations', () => {
    expect(inferAgentType('omp')).toBe('omp')
    expect(inferAgentType('omp --model opus')).toBe('omp')
    expect(inferAgentType('/Users/x/.bun/bin/omp')).toBe('omp')
    expect(inferAgentType('bunx @oh-my-pi/pi-coding-agent')).toBe('omp')
    expect(inferAgentType('npx @oh-my-pi/pi-coding-agent --print "hi"')).toBe('omp')
  })

  test('does not confuse upstream pi package for omp', () => {
    // Unscoped/bare pi-coding-agent is ambiguous; only @oh-my-pi scope maps to omp
    expect(inferAgentType('npx pi-coding-agent')).toBeUndefined()
    expect(inferAgentType('pi --resume abc')).toBe('pi')
  })

  test('unwraps bash -lc wrappers and quoted commands', () => {
    expect(inferAgentType(`bash -lc 'omp --model gemini'`)).toBe('omp')
    expect(inferAgentType('"omp"')).toBe('omp')
  })

  test('returns undefined for non-agent commands', () => {
    expect(inferAgentType('vim')).toBeUndefined()
    expect(inferAgentType('')).toBeUndefined()
    expect(inferAgentType('zsh')).toBeUndefined()
    expect(inferAgentType('vim file.txt')).toBeUndefined()
  })
})

describe('agentFamily', () => {
  test('collapses claude variants, keeps omp distinct from pi', () => {
    expect(agentFamily('claude-rp')).toBe('claude')
    expect(agentFamily('pi')).toBe('pi')
    expect(agentFamily('omp')).toBe('omp')
    expect(agentFamily('gemini')).toBe('gemini')
    expect(agentFamily(null)).toBeNull()
    expect(agentFamily(undefined)).toBeNull()
  })
})

describe('normalizePaneStartCommand', () => {
  test('unwraps ${SHELL:-/bin/sh} -lic + PATH + wait loop + trailing exec fallback from retained remote resume', () => {
    const startCommand =
      "\"${SHELL:-/bin/sh}\" -lic 'PATH=\"$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH\"; _w=0; while ! command -v '\\''codex'\\'' >/dev/null 2>&1 && [ $_w -lt 90 ]; do [ $_w -eq 0 ] && printf \"[agentboard] Waiting for %s...\\n\" '\\''codex'\\''; sleep 2; hash -r 2>/dev/null || true; _w=$((_w+1)); done; codex resume 01a27a71-bcf9-7692-ac1e-4eeef74eed91'; exec \"${SHELL:-/bin/sh}\" -l"
    expect(normalizePaneStartCommand(startCommand)).toBe(
      'codex resume 01a27a71-bcf9-7692-ac1e-4eeef74eed91',
    )
  })

  test('unwraps new _ab_run() startup retry wrapper and bash/zsh -lc wrappers', () => {
    const wrappedNew =
      "\"${SHELL:-/bin/sh}\" -lic 'PATH=\"$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH\"; _ab_run() { claude --dangerously-skip-permissions --resume 11111111-1111-1111-1111-111111111111; }; _t0=$(date +%s); while :; do _ab_run || break; done'; exec \"${SHELL:-/bin/sh}\" -l"
    expect(normalizePaneStartCommand(wrappedNew)).toBe(
      'claude --dangerously-skip-permissions --resume 11111111-1111-1111-1111-111111111111',
    )
    expect(normalizePaneStartCommand("/bin/zsh -ilc 'codex --yolo resume 22222222-2222-2222-2222-222222222222'")).toBe(
      'codex --yolo resume 22222222-2222-2222-2222-222222222222',
    )
  })

  test('unwraps tmux double-quoted pane_start_command with \\$ and \\" escapes from remote host', () => {
    const rawStartCmd =
      "\"\\\"\\${SHELL:-/bin/sh}\\\" -lic 'PATH=\\\"\\$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:\\$PATH\\\"; _w=0; while ! command -v codex >/dev/null 2>&1 && [ \\$_w -lt 90 ]; do [ \\$_w -eq 0 ] && printf \\\"[agentboard] Waiting for %s...\\\\n\\\" codex; sleep 2; hash -r 2>/dev/null || true; _w=$((_w+1)); done; codex resume 01a27a71-bcf9-7692-ac1e-4eeef74eed91'; exec \\\"\\${SHELL:-/bin/sh}\\\" -l\""
    expect(normalizePaneStartCommand(rawStartCmd)).toBe(
      'codex resume 01a27a71-bcf9-7692-ac1e-4eeef74eed91',
    )
  })
})
