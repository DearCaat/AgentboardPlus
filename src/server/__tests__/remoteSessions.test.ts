import { beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  sanitizeForId,
  parseTmuxWindows,
  buildRemoteSessionId,
  toIsoFromSeconds,
  splitSshOptions,
  buildBatchCaptureCommand,
  parseBatchCaptureOutput,
  enrichSessionsWithStatus,
  cleanupRemoteContentCache,
  remoteContentCache,
  findOrphanWsSessions,
  buildReapOrphanWsCommand,
  RemoteSessionPoller,
} from '../remoteSessions'
import { remoteSshOptions, resetRemoteSshControlMaster } from '../sshOptions'
import { applyRemoteHarnessMetadata, remoteHarnessProbeCommand } from '../remoteHarnessMetadata'
import { isValidHostname } from '../config'
import { TMUX_FIELD_SEPARATOR } from '../tmuxFormat'
import type { Session } from '../../shared/types'

function joinTmuxFields(fields: string[]): string {
  return fields.join(TMUX_FIELD_SEPARATOR)
}

function windowLine(fields: string[]) {
  return joinTmuxFields([...fields, '$1', '1954', '1706744900'])
}

test.skipIf(process.platform !== 'linux' || !Bun.which('python3') || !existsSync('/etc/machine-id'))(
  'checks native Claude records for processes with arbitrary executable names',
  async () => {
    const config = mkdtempSync(join(tmpdir(), 'agentboard-claude-registry-'))
    const processWithCustomName = Bun.spawn(['sleep', '30'], {
      stdout: 'ignore', stderr: 'ignore', env: { ...process.env, CLAUDE_CONFIG_DIR: config },
    })
    try {
      const pid = processWithCustomName.pid
      const proc = '/proc/' + pid
      const procStat = readFileSync(proc + '/stat', 'utf8')
      const procStart = procStat.slice(procStat.lastIndexOf(')') + 1).trim().split(/\s+/)[19]
      const machine = readFileSync('/etc/machine-id', 'utf8').trim()
      const pidDomain = 'linux:' + machine + ':' + readlinkSync(proc + '/ns/pid')
      const sessionId = 'de7c68aa-f628-4882-bfb0-9e21a821c5ec'
      const paneKey = '100:@1:' + pid
      const registry = join(config, 'sessions', pid + '.json')
      mkdirSync(join(config, 'sessions'))
      const cwd = '/tmp/project'
      const record = { pid, procStart, pidDomain, kind: 'interactive', entrypoint: 'cli', version: '2.1.330', sessionId, cwd }
      const project = join(config, 'projects', '-tmp-project')
      mkdirSync(project, { recursive: true })
      const replyAt = '2026-11-23T19:40:20.123Z'
      writeFileSync(join(project, sessionId + '.jsonl'), [
        { type: 'assistant', sessionId, timestamp: replyAt, message: { content: [{ type: 'text', text: 'reply' }] } },
        { type: 'assistant', sessionId, timestamp: '2026-11-25T10:00:00Z', message: { content: [{ type: 'tool_use' }] } },
        { type: 'user', sessionId, timestamp: '2026-11-25T11:00:00Z' },
      ].map((entry) => JSON.stringify(entry)).join('\n') + '\n')
      const command = "tmux() { printf '%s\\n' '" + paneKey + "'; }; " + remoteHarnessProbeCommand('claude-test', [paneKey])
      function probe() {
        const result = Bun.spawnSync(['sh', '-c', command], {
          stdout: 'pipe', stderr: 'pipe', env: process.env,
        })
        expect(result.exitCode).toBe(0)
        return result.stdout.toString().split('\n')[1]
      }

      writeFileSync(registry, JSON.stringify({ ...record, procStart: '0' }))
      expect(probe()).toBe('')
      writeFileSync(registry, JSON.stringify(record))
      expect(JSON.parse(probe())).toEqual({ [paneKey]: { sessionId, lastResponseAt: replyAt, launchFlags: [] } })
    } finally {
      processWithCustomName.kill()
      await processWithCustomName.exited
      rmSync(config, { recursive: true, force: true })
    }
  },
)

test.skipIf(process.platform !== 'linux' || !Bun.which('python3'))(
  'reads only the bound Codex thread from its process configuration',
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'agentboard-codex-response-'))
    const executable = join(directory, 'codex')
    symlinkSync(Bun.which('sleep')!, executable)
    const processWithCustomHome = Bun.spawn([executable, '30'], {
      stdout: 'ignore', stderr: 'ignore', env: { ...process.env, CODEX_HOME: directory, CODEX_SQLITE_HOME: directory },
    })
    try {
      const pane = '100:@3:' + processWithCustomHome.pid
      const id = 'de7c68aa-f628-4882-bfb0-9e21a821c5ec'
      const other = 'de7c68aa-f628-4882-bfb0-9e21a821c5ee'
      const reply = '2026-11-23T19:40:20.123Z'
      const database = new Database(join(directory, 'state_5.sqlite'))
      database.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)')
      for (const [thread, date] of [[id, reply], [other, '2026-11-25T18:00:00Z']]) {
        const rollout = join(directory, 'rollout-' + thread + '.jsonl')
        const assistant = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'reply' }] }
        writeFileSync(rollout, [
          { timestamp: date, type: 'response_item', payload: { ...assistant, phase: 'final_answer' } },
          { timestamp: '2026-11-25T19:00:00Z', type: 'response_item', payload: { ...assistant, phase: 'commentary' } },
          { timestamp: '2026-11-25T20:00:00Z', type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: '   ' }] } },
          { timestamp: '2026-11-25T21:00:00Z', type: 'response_item', payload: { type: 'function_call_output', output: 'ok' } },
        ].map(entry => JSON.stringify(entry)).join('\n'))
        database.query('INSERT INTO threads VALUES (?, ?)').run(thread, rollout)
      }
      database.close()
      const cmd = "tmux() { printf '%s\\n' '" + pane + "'; }; " +
        remoteHarnessProbeCommand('codex-test', [pane], { [pane]: id })
      const probe = Bun.spawnSync(['sh', '-c', cmd], { stdout: 'pipe', stderr: 'pipe' })
      expect(probe.exitCode).toBe(0)
      expect(JSON.parse(probe.stdout.toString().split('\n')[1])).toEqual({ [pane]: { sessionId: id, lastResponseAt: '2026-11-25T19:00:00Z', launchFlags: [] } })
    } finally {
      processWithCustomHome.kill()
      await processWithCustomHome.exited
      rmSync(directory, { recursive: true, force: true })
    }
  },
)

test.skipIf(process.platform !== 'linux' || !Bun.which('python3'))(
  'resolves Codex 8-char footer prefix via state_5.sqlite filtering, writer locks, and cwd',
  async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agentboard-codex-prefix-'))
    const cwdA = join(baseDir, 'ws-a')
    const cwdB = join(baseDir, 'ws-b')
    const locksDir = join(baseDir, 'thread-writer-locks')
    mkdirSync(cwdA, { recursive: true })
    mkdirSync(cwdB, { recursive: true })
    mkdirSync(locksDir, { recursive: true })
    const codexBin = join(baseDir, 'codex')
    symlinkSync(Bun.which('python3')!, codexBin)

    const prefix = '01a27a71'
    const idVscode = `${prefix}-bcf9-7692-ac1e-4eeef74eed91`
    const idArchived = `${prefix}-0000-7692-ac1e-4eeef74eed92`
    const idExec = `${prefix}-0000-7692-ac1e-4eeef74eed93`
    const idSubagent = `${prefix}-0000-7692-ac1e-4eeef74eed94`
    const reply = '2026-12-01T10:00:00.000Z'

    const rolloutVscode = join(baseDir, `rollout-${idVscode}.jsonl`)
    writeFileSync(
      rolloutVscode,
      JSON.stringify({
        timestamp: reply,
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'ok' }] },
      }) + '\n',
    )

    const db = new Database(join(baseDir, 'state_5.sqlite'))
    db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, archived INTEGER, source TEXT, cwd TEXT)')
    const insert = db.query('INSERT INTO threads (id, rollout_path, archived, source, cwd) VALUES (?, ?, ?, ?, ?)')
    insert.run(idVscode, rolloutVscode, 0, 'vscode', cwdA)
    insert.run(idArchived, rolloutVscode, 1, 'cli', cwdA)
    insert.run(idExec, rolloutVscode, 0, 'exec', cwdA)
    insert.run(idSubagent, rolloutVscode, 0, '{"subagent":{"thread_spawn":{"parent_thread_id":"x","depth":1}}}', cwdA)
    db.close()

    const proc1 = Bun.spawn([codexBin, '-c', 'import sys, time; print("ready", flush=True); time.sleep(30)', '--yolo'], {
      cwd: cwdA,
      stdout: 'pipe',
      stderr: 'ignore',
      env: { ...process.env, CODEX_HOME: baseDir, CODEX_SQLITE_HOME: baseDir },
    })
    try {
      const reader = proc1.stdout.getReader()
      await reader.read()
      reader.releaseLock()
      const pane1 = `200:@1:${proc1.pid}`
      const cmd1 = "tmux() { printf '%s\\n' '" + pane1 + "'; }; " +
        remoteHarnessProbeCommand('codex-prefix-1', [pane1], {}, {}, { [pane1]: prefix })
      const res1 = Bun.spawnSync(['sh', '-c', cmd1], { stdout: 'pipe', stderr: 'pipe' })
      expect(res1.exitCode).toBe(0)
      expect(JSON.parse(res1.stdout.toString().split('\n')[1])).toEqual({
        [pane1]: {
          sessionId: idVscode,
          resolvedFromPrefix: prefix,
          lastResponseAt: reply,
          launchFlags: ['--yolo'],
        },
      })

      // Add a second live CLI candidate with a different cwd (cwdB) and test lock-file + cwd disambiguation
      const prefix2 = '01b27a72'
      const idLockActive = `${prefix2}-1111-7692-ac1e-4eeef74eed01`
      const idLockStale = `${prefix2}-2222-7692-ac1e-4eeef74eed02`
      const db2 = new Database(join(baseDir, 'state_5.sqlite'))
      const ins2 = db2.query('INSERT INTO threads (id, rollout_path, archived, source, cwd) VALUES (?, ?, ?, ?, ?)')
      ins2.run(idLockActive, join(baseDir, `rollout-${idLockActive}.jsonl`), 0, 'cli', cwdA)
      ins2.run(idLockStale, join(baseDir, `rollout-${idLockStale}.jsonl`), 0, 'cli', cwdA)
      db2.close()

      const activeLock = join(locksDir, `${idLockActive}.lock`)
      const staleLock = join(locksDir, `${idLockStale}.lock`)
      writeFileSync(staleLock, '')

      const procLock = Bun.spawn([
        codexBin,
        '-c',
        'import fcntl, os, sys, time; fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR); fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB); print("ready", flush=True); time.sleep(30)',
        activeLock,
      ], {
        cwd: cwdA,
        stdout: 'pipe',
        stderr: 'ignore',
        env: { ...process.env, CODEX_HOME: baseDir, CODEX_SQLITE_HOME: baseDir },
      })
      try {
        const lockReader = procLock.stdout.getReader()
        await lockReader.read()
        lockReader.releaseLock()
        const paneLock = `200:@2:${procLock.pid}`
        const cmdLock = "tmux() { printf '%s\\n' '" + paneLock + "'; }; " +
          remoteHarnessProbeCommand('codex-prefix-lock', [paneLock], {}, {}, { [paneLock]: prefix2 })
        const resLock = Bun.spawnSync(['sh', '-c', cmdLock], { stdout: 'pipe', stderr: 'pipe' })
        expect(resLock.exitCode).toBe(0)
        expect(JSON.parse(resLock.stdout.toString().split('\n')[1])).toEqual({
          [paneLock]: {
            sessionId: idLockActive,
            resolvedFromPrefix: prefix2,
            lastResponseAt: null,
            launchFlags: [],
          },
        })
      } finally {
        procLock.kill()
        await procLock.exited
      }

      // Without lock files, disambiguate by cwd and return null when truly ambiguous
      const prefix3 = '01c27a73'
      const idCwdA = `${prefix3}-1111-7692-ac1e-4eeef74eed03`
      const idCwdB = `${prefix3}-2222-7692-ac1e-4eeef74eed04`
      const prefix4 = '01d27a74'
      const idAmb1 = `${prefix4}-1111-7692-ac1e-4eeef74eed05`
      const idAmb2 = `${prefix4}-2222-7692-ac1e-4eeef74eed06`
      const db3 = new Database(join(baseDir, 'state_5.sqlite'))
      const ins3 = db3.query('INSERT INTO threads (id, rollout_path, archived, source, cwd) VALUES (?, ?, ?, ?, ?)')
      ins3.run(idCwdA, join(baseDir, `rollout-${idCwdA}.jsonl`), 0, 'cli', cwdA)
      ins3.run(idCwdB, join(baseDir, `rollout-${idCwdB}.jsonl`), 0, 'cli', cwdB)
      ins3.run(idAmb1, join(baseDir, `rollout-${idAmb1}.jsonl`), 0, 'cli', cwdA)
      ins3.run(idAmb2, join(baseDir, `rollout-${idAmb2}.jsonl`), 0, 'cli', cwdA)
      db3.close()

      const cmdCwd = "tmux() { printf '%s\\n' '" + pane1 + "'; }; " +
        remoteHarnessProbeCommand('codex-prefix-cwd', [pane1], {}, {}, { [pane1]: prefix3 })
      const resCwd = Bun.spawnSync(['sh', '-c', cmdCwd], { stdout: 'pipe', stderr: 'pipe' })
      expect(resCwd.exitCode).toBe(0)
      expect(JSON.parse(resCwd.stdout.toString().split('\n')[1])).toEqual({
        [pane1]: {
          sessionId: idCwdA,
          resolvedFromPrefix: prefix3,
          lastResponseAt: null,
          launchFlags: ['--yolo'],
        },
      })

      const cmdAmb = "tmux() { printf '%s\\n' '" + pane1 + "'; }; " +
        remoteHarnessProbeCommand('codex-prefix-amb', [pane1], {}, {}, { [pane1]: prefix4 })
      const resAmb = Bun.spawnSync(['sh', '-c', cmdAmb], { stdout: 'pipe', stderr: 'pipe' })
      expect(resAmb.exitCode).toBe(0)
      expect(JSON.parse(resAmb.stdout.toString().split('\n')[1])).toEqual({
        [pane1]: {
          sessionId: null,
          lastResponseAt: null,
          launchFlags: ['--yolo'],
        },
      })
    } finally {
      proc1.kill()
      await proc1.exited
      rmSync(baseDir, { recursive: true, force: true })
    }
  },
)

async function spawnCodexWithLocks(
  codexBin: string,
  cwd: string,
  env: Record<string, string | undefined>,
  lockPaths: string[],
) {
  const proc = Bun.spawn([
    codexBin,
    '-c',
    'import fcntl, os, sys, time; fds = [os.open(p, os.O_CREAT | os.O_RDWR) for p in sys.argv[1:]]; [fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB) for fd in fds]; print("ready", flush=True); time.sleep(30)',
    ...lockPaths,
  ], {
    cwd,
    stdout: 'pipe',
    stderr: 'ignore',
    env,
  })
  const reader = proc.stdout.getReader()
  await reader.read()
  reader.releaseLock()
  return proc
}

function runCodexPrefixProbe(marker: string, pane: string, prefix: string) {
  const cmd = "tmux() { printf '%s\\n' '" + pane + "'; }; " +
    remoteHarnessProbeCommand(marker, [pane], {}, {}, { [pane]: prefix })
  const res = Bun.spawnSync(['sh', '-c', cmd], { stdout: 'pipe', stderr: 'pipe' })
  expect(res.exitCode).toBe(0)
  return JSON.parse(res.stdout.toString().split('\n')[1])
}

test.skipIf(process.platform !== 'linux' || !Bun.which('python3'))(
  'resolves unmaterialized Codex prefix with two active locks via tui-thread-reference-capabilities and shell_snapshots',
  async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agentboard-codex-unmat-'))
    const cwd = join(baseDir, 'ws')
    const locksDir = join(baseDir, 'thread-writer-locks')
    const refDir = join(baseDir, 'tui-thread-reference-capabilities')
    const snapDir = join(baseDir, 'shell_snapshots')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(locksDir, { recursive: true })
    mkdirSync(refDir, { recursive: true })
    mkdirSync(snapDir, { recursive: true })
    const codexBin = join(baseDir, 'codex')
    symlinkSync(Bun.which('python3')!, codexBin)

    const prefixRef = '01e27a75'
    const idRefMain = `${prefixRef}-1111-7801-8e0a-6c2576988001`
    const idRefAux = `${prefixRef}-2222-7903-91fe-59e854d2ed02`
    writeFileSync(join(refDir, idRefMain), '')

    const prefixSnap = '01f27a76'
    const idSnapMain = `${prefixSnap}-1111-7801-8e0a-6c2576988003`
    const idSnapAux = `${prefixSnap}-2222-7903-91fe-59e854d2ed04`
    writeFileSync(join(snapDir, `${idSnapMain}.12345.sh`), '#!/bin/sh\n')

    const proc = await spawnCodexWithLocks(
      codexBin,
      cwd,
      { ...process.env, CODEX_HOME: baseDir, CODEX_SQLITE_HOME: baseDir },
      [
        join(locksDir, `${idRefMain}.lock`),
        join(locksDir, `${idRefAux}.lock`),
        join(locksDir, `${idSnapMain}.lock`),
        join(locksDir, `${idSnapAux}.lock`),
      ],
    )
    try {
      const pane = `300:@1:${proc.pid}`
      expect(runCodexPrefixProbe('codex-unmat-ref', pane, prefixRef)).toEqual({
        [pane]: {
          sessionId: idRefMain,
          resolvedFromPrefix: prefixRef,
          lastResponseAt: null,
          launchFlags: [],
        },
      })
      expect(runCodexPrefixProbe('codex-unmat-snap', pane, prefixSnap)).toEqual({
        [pane]: {
          sessionId: idSnapMain,
          resolvedFromPrefix: prefixSnap,
          lastResponseAt: null,
          launchFlags: [],
        },
      })
    } finally {
      proc.kill()
      await proc.exited
      rmSync(baseDir, { recursive: true, force: true })
    }
  },
)

test.skipIf(process.platform !== 'linux' || !Bun.which('python3'))(
  'avoids stale closed session in tui-thread-reference-capabilities and resolves active lock via logs_2.sqlite',
  async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agentboard-codex-logs-'))
    const cwd = join(baseDir, 'ws')
    const locksDir = join(baseDir, 'thread-writer-locks')
    const refDir = join(baseDir, 'tui-thread-reference-capabilities')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(locksDir, { recursive: true })
    mkdirSync(refDir, { recursive: true })
    const codexBin = join(baseDir, 'codex')
    symlinkSync(Bun.which('python3')!, codexBin)

    const prefix = '02a27a77'
    const idStale = `${prefix}-0000-7801-8e0a-6c2576988010`
    const idNewMain = `${prefix}-1111-7801-8e0a-6c2576988011`
    const idNewAux = `${prefix}-2222-7903-91fe-59e854d2ed12`
    writeFileSync(join(refDir, idStale), '')

    const proc = await spawnCodexWithLocks(
      codexBin,
      cwd,
      { ...process.env, CODEX_HOME: baseDir, CODEX_SQLITE_HOME: baseDir },
      [
        join(locksDir, `${idNewMain}.lock`),
        join(locksDir, `${idNewAux}.lock`),
      ],
    )
    try {
      const pane = `300:@2:${proc.pid}`
      expect(runCodexPrefixProbe('codex-logs-absent', pane, prefix)).toEqual({
        [pane]: {
          sessionId: null,
          lastResponseAt: null,
          launchFlags: [],
        },
      })

      const logsDb = new Database(join(baseDir, 'logs_2.sqlite'))
      logsDb.exec('CREATE TABLE logs (thread_id TEXT, feedback_log_body TEXT)')
      logsDb.query('INSERT INTO logs (thread_id, feedback_log_body) VALUES (?, ?)').run(
        idNewMain,
        'session start originator=codex-tui',
      )
      logsDb.close()

      expect(runCodexPrefixProbe('codex-logs-hit', pane, prefix)).toEqual({
        [pane]: {
          sessionId: idNewMain,
          resolvedFromPrefix: prefix,
          lastResponseAt: null,
          launchFlags: [],
        },
      })
    } finally {
      proc.kill()
      await proc.exited
      rmSync(baseDir, { recursive: true, force: true })
    }
  },
)

test.skipIf(process.platform !== 'linux' || !Bun.which('python3'))(
  'returns null when two active Codex locks both appear in tui-thread-reference-capabilities',
  async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agentboard-codex-conflict-'))
    const cwd = join(baseDir, 'ws')
    const locksDir = join(baseDir, 'thread-writer-locks')
    const refDir = join(baseDir, 'tui-thread-reference-capabilities')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(locksDir, { recursive: true })
    mkdirSync(refDir, { recursive: true })
    const codexBin = join(baseDir, 'codex')
    symlinkSync(Bun.which('python3')!, codexBin)

    const prefix = '02b27a78'
    const idA = `${prefix}-1111-7801-8e0a-6c2576988021`
    const idB = `${prefix}-2222-7903-91fe-59e854d2ed22`
    writeFileSync(join(refDir, idA), '')
    writeFileSync(join(refDir, idB), '')

    const proc = await spawnCodexWithLocks(
      codexBin,
      cwd,
      { ...process.env, CODEX_HOME: baseDir, CODEX_SQLITE_HOME: baseDir },
      [
        join(locksDir, `${idA}.lock`),
        join(locksDir, `${idB}.lock`),
      ],
    )
    try {
      const pane = `300:@3:${proc.pid}`
      expect(runCodexPrefixProbe('codex-tui-conflict', pane, prefix)).toEqual({
        [pane]: {
          sessionId: null,
          lastResponseAt: null,
          launchFlags: [],
        },
      })
    } finally {
      proc.kill()
      await proc.exited
      rmSync(baseDir, { recursive: true, force: true })
    }
  },
)

test.skipIf(process.platform !== 'linux' || !Bun.which('python3'))(
  'excludes archived, exec, and subagent IDs from state_5.sqlite even when present in artifacts and active locks',
  async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agentboard-codex-excl-'))
    const cwd = join(baseDir, 'ws')
    const locksDir = join(baseDir, 'thread-writer-locks')
    const refDir = join(baseDir, 'tui-thread-reference-capabilities')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(locksDir, { recursive: true })
    mkdirSync(refDir, { recursive: true })
    const codexBin = join(baseDir, 'codex')
    symlinkSync(Bun.which('python3')!, codexBin)

    const prefix = '02c27a79'
    const idArchived = `${prefix}-0001-7801-8e0a-6c2576988031`
    const idExec = `${prefix}-0002-7801-8e0a-6c2576988032`
    const idSubagent = `${prefix}-0003-7801-8e0a-6c2576988033`
    const db = new Database(join(baseDir, 'state_5.sqlite'))
    db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, archived INTEGER, source TEXT, cwd TEXT)')
    const ins = db.query('INSERT INTO threads (id, rollout_path, archived, source, cwd) VALUES (?, ?, ?, ?, ?)')
    ins.run(idArchived, join(baseDir, 'archived.jsonl'), 1, 'cli', cwd)
    ins.run(idExec, join(baseDir, 'exec.jsonl'), 0, 'exec', cwd)
    ins.run(idSubagent, join(baseDir, 'subagent.jsonl'), 0, '{"subagent":{"thread_spawn":{"parent_thread_id":"p","depth":1}}}', cwd)
    db.close()

    const logsDb = new Database(join(baseDir, 'logs_2.sqlite'))
    logsDb.exec('CREATE TABLE logs (thread_id TEXT, feedback_log_body TEXT)')
    const logIns = logsDb.query('INSERT INTO logs (thread_id, feedback_log_body) VALUES (?, ?)')
    for (const id of [idArchived, idExec, idSubagent]) {
      writeFileSync(join(refDir, id), '')
      logIns.run(id, 'originator=codex-tui')
    }
    logsDb.close()

    const proc = await spawnCodexWithLocks(
      codexBin,
      cwd,
      { ...process.env, CODEX_HOME: baseDir, CODEX_SQLITE_HOME: baseDir },
      [idArchived, idExec, idSubagent].map((id) => join(locksDir, `${id}.lock`)),
    )
    try {
      const pane = `300:@4:${proc.pid}`
      expect(runCodexPrefixProbe('codex-excluded', pane, prefix)).toEqual({
        [pane]: {
          sessionId: null,
          lastResponseAt: null,
          launchFlags: [],
        },
      })
    } finally {
      proc.kill()
      await proc.exited
      rmSync(baseDir, { recursive: true, force: true })
    }
  },
)

test.skipIf(process.platform !== 'linux' || !Bun.which('python3'))(
  'supports separated CODEX_SQLITE_HOME with state_6.sqlite and CODEX_HOME artifacts',
  async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agentboard-codex-split-'))
    const homeDir = join(baseDir, 'home')
    const sqliteDir = join(baseDir, 'sqlite')
    const cwd = join(baseDir, 'ws')
    const locksDir = join(homeDir, 'thread-writer-locks')
    const refDir = join(homeDir, 'tui-thread-reference-capabilities')
    mkdirSync(sqliteDir, { recursive: true })
    mkdirSync(cwd, { recursive: true })
    mkdirSync(locksDir, { recursive: true })
    mkdirSync(refDir, { recursive: true })
    const codexBin = join(baseDir, 'codex')
    symlinkSync(Bun.which('python3')!, codexBin)

    const prefixUnmat = '02d27a80'
    const idUnmatMain = `${prefixUnmat}-1111-7801-8e0a-6c2576988041`
    const idUnmatAux = `${prefixUnmat}-2222-7903-91fe-59e854d2ed42`
    const idOldV5 = `${prefixUnmat}-9999-7801-8e0a-6c2576988049`
    writeFileSync(join(refDir, idUnmatMain), '')

    const prefixV6 = '02e27a81'
    const idFromV6 = `${prefixV6}-1111-7801-8e0a-6c2576988051`

    // Seed an older state_5.sqlite entry to verify state_6.sqlite takes precedence.
    const db5 = new Database(join(sqliteDir, 'state_5.sqlite'))
    db5.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, archived INTEGER, source TEXT, cwd TEXT)')
    db5.query('INSERT INTO threads (id, rollout_path, archived, source, cwd) VALUES (?, ?, ?, ?, ?)').run(
      idOldV5,
      join(sqliteDir, 'old.jsonl'),
      0,
      'cli',
      cwd,
    )
    db5.close()

    const db6 = new Database(join(sqliteDir, 'state_6.sqlite'))
    db6.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, archived INTEGER, source TEXT, cwd TEXT)')
    db6.query('INSERT INTO threads (id, rollout_path, archived, source, cwd) VALUES (?, ?, ?, ?, ?)').run(
      idFromV6,
      join(sqliteDir, 'v6.jsonl'),
      0,
      'vscode',
      cwd,
    )
    db6.close()

    const proc = await spawnCodexWithLocks(
      codexBin,
      cwd,
      { ...process.env, CODEX_HOME: homeDir, CODEX_SQLITE_HOME: sqliteDir },
      [
        join(locksDir, `${idUnmatMain}.lock`),
        join(locksDir, `${idUnmatAux}.lock`),
      ],
    )
    try {
      const pane = `300:@5:${proc.pid}`
      expect(runCodexPrefixProbe('codex-split-unmat', pane, prefixUnmat)).toEqual({
        [pane]: {
          sessionId: idUnmatMain,
          resolvedFromPrefix: prefixUnmat,
          lastResponseAt: null,
          launchFlags: [],
        },
      })
      expect(runCodexPrefixProbe('codex-split-v6', pane, prefixV6)).toEqual({
        [pane]: {
          sessionId: idFromV6,
          resolvedFromPrefix: prefixV6,
          lastResponseAt: null,
          launchFlags: [],
        },
      })
    } finally {
      proc.kill()
      await proc.exited
      rmSync(baseDir, { recursive: true, force: true })
    }
  },
)

test.skipIf(process.platform !== 'linux' || !Bun.which('python3'))(
  'single-lock fallback accepts one active flock lock and rejects one unlocked stale lock file on Linux',
  async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agentboard-codex-singlelock-'))
    const cwd = join(baseDir, 'ws')
    const locksDir = join(baseDir, 'thread-writer-locks')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(locksDir, { recursive: true })
    const codexBin = join(baseDir, 'codex')
    symlinkSync(Bun.which('python3')!, codexBin)

    const prefixActive = '02f27a82'
    const idActive = `${prefixActive}-1111-7801-8e0a-6c2576988061`
    const prefixStale = '02f27a83'
    const idStale = `${prefixStale}-2222-7801-8e0a-6c2576988062`
    writeFileSync(join(locksDir, `${idStale}.lock`), '')

    const proc = await spawnCodexWithLocks(
      codexBin,
      cwd,
      { ...process.env, CODEX_HOME: baseDir, CODEX_SQLITE_HOME: baseDir },
      [join(locksDir, `${idActive}.lock`)],
    )
    try {
      const pane = `300:@6:${proc.pid}`
      expect(runCodexPrefixProbe('codex-single-active', pane, prefixActive)).toEqual({
        [pane]: {
          sessionId: idActive,
          resolvedFromPrefix: prefixActive,
          lastResponseAt: null,
          launchFlags: [],
        },
      })
      expect(runCodexPrefixProbe('codex-single-stale', pane, prefixStale)).toEqual({
        [pane]: {
          sessionId: null,
          lastResponseAt: null,
          launchFlags: [],
        },
      })
    } finally {
      proc.kill()
      await proc.exited
      rmSync(baseDir, { recursive: true, force: true })
    }
  },
)


test.skipIf(process.platform !== 'linux' || !Bun.which('python3'))(
  'discovers Antigravity session ID and lastResponseAt from presence lock and transcript',
  async () => {
    const home = mkdtempSync(join(tmpdir(), 'agentboard-agy-probe-'))
    const presenceDir = join(home, 'presence')
    const id = 'de7c68aa-f628-4882-bfb0-9e21a821c5fa'
    const reply = '2026-11-25T19:40:20Z'
    mkdirSync(presenceDir, { recursive: true })
    const transcriptDir = join(home, 'brain', id, '.system_generated', 'logs')
    mkdirSync(transcriptDir, { recursive: true })
    writeFileSync(join(transcriptDir, 'transcript.jsonl'), [
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-25T19:39:00Z', content: 'hi' },
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: reply, content: 'Visible assistant reply' },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-25T19:41:00Z', tool_calls: [{ name: 'run_command' }] },
      { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-25T19:42:00Z', synthetic_reason: 'auto', content: 'synthetic' },
    ].map(entry => JSON.stringify(entry)).join('\n') + '\n')
    const lockFile = join(presenceDir, id + '.lock')
    writeFileSync(lockFile, '')
    const executable = join(home, 'agy')
    symlinkSync(Bun.which('python3')!, executable)
    const proc = Bun.spawn([
      executable, '-c',
      'import os, sys, time; fd = os.open(sys.argv[1], os.O_RDWR); time.sleep(30)',
      lockFile,
    ], {
      stdout: 'ignore',
      stderr: 'ignore',
      env: { ...process.env, AGENTBOARD_ANTIGRAVITY_HOME: home },
    })
    try {
      const pane = '100:@5:' + proc.pid
      // Wait briefly for child process to open the lock file
      const deadline = Date.now() + 2000
      while (Date.now() < deadline) {
        const cmd = "tmux() { printf '%s\\n' '" + pane + "'; }; " +
          remoteHarnessProbeCommand('agy-test', [pane])
        const probe = Bun.spawnSync(['sh', '-c', cmd], { stdout: 'pipe', stderr: 'pipe' })
        expect(probe.exitCode).toBe(0)
        const line = probe.stdout.toString().split('\n')[1]
        if (line) {
          const parsed = JSON.parse(line)
          if (parsed[pane]?.sessionId === id) {
            expect(parsed).toEqual({
              [pane]: { agentType: 'antigravity', sessionId: id, lastResponseAt: reply, launchFlags: [] },
            })
            return
          }
        }
        await Bun.sleep(50)
      }
      throw new Error('Timed out waiting for Antigravity remote probe to observe presence lock')
    } finally {
      proc.kill()
      await proc.exited
      rmSync(home, { recursive: true, force: true })
    }
  },
)

describe('parseTmuxWindows', () => {
  const defaultPrefix = 'agentboard'
  const noPrefixes: string[] = []

  test('resolves Claude behind a versioned pane command through its active process', () => {
    const fields = ['main', '0', '@1', 'shell', '/tmp/project', '1706745600', '1706745000', 'zsh']
    const paneKeys = new Map<string, string>()
    const [session] = parseTmuxWindows(
      'mac-host', windowLine(fields) + joinTmuxFields(['', '2.1.331', '4242']), defaultPrefix, noPrefixes, paneKeys,
    )
    const id = 'de7c68aa-f628-4882-bfb0-9e21a821c5ec'
    expect(session.agentType).toBeUndefined()
    expect(paneKeys.get(session.id)).toBe('1954:@1:4242')
    applyRemoteHarnessMetadata([session], paneKeys, JSON.stringify({ '1954:@1:4243': id }))
    expect(session.agentSessionId).toBeUndefined()
    applyRemoteHarnessMetadata([session], paneKeys, JSON.stringify({ '1954:@1:4242': null }))
    expect(session.agentType).toBe('claude')
    expect(session.agentSessionId).toBeUndefined()
    const lastResponseAt = '2024-01-29T00:00:00Z'
    applyRemoteHarnessMetadata([session], paneKeys, JSON.stringify({ '1954:@1:4242': { sessionId: id, lastResponseAt } }))
    expect(session.agentSessionId).toBe(id)
    expect(session.lastResponseAt).toBe(lastResponseAt)
    expect(session.lastActivity).toBe('2024-02-01T00:00:00.000Z')
  })

  test('parses Antigravity --conversation flags and applies remote Antigravity metadata', () => {
    const id1 = '0f041e8e-64eb-46ab-a33f-fc96bb27ae33'
    const id2 = 'bb598a9c-e78a-4348-914a-153e8b658ff9'
    const paneKeys = new Map<string, string>()
    const output = [
      windowLine(['dataset', '0', '@1', 'agy', '/work', '1706745600', '1706745000', `agy --dangerously-skip-permissions --conversation=${id1}`]) + joinTmuxFields(['', 'agy', '5001']),
      windowLine(['agy', '0', '@2', 'zsh', '/work', '1706745600', '1706745000', 'zsh']) + joinTmuxFields(['', 'agy', '5002']),
      windowLine(['wrapped', '0', '@3', 'zsh', '/work', '1706745600', '1706745000', 'zsh']) + joinTmuxFields(['', 'zsh', '5003']),
    ].join('\n')
    const sessions = parseTmuxWindows('remote-host', output, defaultPrefix, noPrefixes, paneKeys)
    expect(sessions[0].agentType).toBe('antigravity')
    expect(sessions[0].agentSessionId).toBe(id1)
    expect(paneKeys.get(sessions[0].id)).toBe('1954:@1:5001')
    expect(sessions[1].agentType).toBe('antigravity')
    expect(sessions[1].agentSessionId).toBeUndefined()
    expect(paneKeys.get(sessions[1].id)).toBe('1954:@2:5002')
    expect(sessions[2].agentType).toBeUndefined()
    expect(paneKeys.get(sessions[2].id)).toBe('1954:@3:5003')

    const ts1 = '2026-11-26T06:56:36Z'
    const ts2 = '2026-11-26T06:48:37Z'
    applyRemoteHarnessMetadata(sessions, paneKeys, JSON.stringify({
      '1954:@1:5001': { agentType: 'antigravity', sessionId: id1, lastResponseAt: ts1 },
      '1954:@2:5002': { agentType: 'antigravity', sessionId: id2, lastResponseAt: ts2 },
      '1954:@3:5003': { agentType: 'antigravity', sessionId: null, lastResponseAt: null },
    }))
    expect(sessions[0].agentSessionId).toBe(id1)
    expect(sessions[0].lastResponseAt).toBe(ts1)
    expect(sessions[1].agentSessionId).toBe(id2)
    expect(sessions[1].lastResponseAt).toBe(ts2)
    expect(sessions[2].agentType).toBe('antigravity')
    expect(sessions[2].agentSessionId).toBeUndefined()
  })

  test('parses cpa-gemini --resume session IDs on remote windows', () => {
    const uuid = '1f041e8e-64eb-46ab-a33f-fc96bb27ae34'
    const hexId = '45bc2eead3d049a789e879e5442a28d6'
    const output = [
      windowLine([
        'gemini',
        '0',
        '@1',
        'gemini-win',
        '/work',
        '1706745600',
        '1706745000',
        `cpa-gemini --model gemini4-neon --resume ${uuid}`,
      ]),
      windowLine([
        'gemini',
        '1',
        '@2',
        'gemini-hex',
        '/work',
        '1706745600',
        '1706745000',
        `cpa-gemini --resume=${hexId}`,
      ]),
    ].join('\n')
    const sessions = parseTmuxWindows('remote-host', output, defaultPrefix, noPrefixes)
    expect(sessions[0].agentType).toBe('gemini')
    expect(sessions[0].agentSessionId).toBe(uuid)
    expect(sessions[1].agentType).toBe('gemini')
    expect(sessions[1].agentSessionId).toBe(hexId)
  })

  test('parses valid tmux output with multiple windows', () => {
    const output = [
      windowLine(['main', '0', '@1', 'window-name', '/home/user/project', '1706745600', '1706745000', 'claude']),
      windowLine(['main', '1', '@2', 'editor', '/home/user/code', '1706745700', '1706745100', 'vim']),
    ].join('\n')

    const sessions = parseTmuxWindows('remote-host', output, defaultPrefix, noPrefixes)

    expect(sessions).toHaveLength(2)
    expect(sessions[0].id).toBe('remote:remote-host:main:@1')
    expect(sessions[0].name).toBe('main') // external sessions use sessionName
    expect(sessions[0].source).toBe('external')
    expect(sessions[0].tmuxWindow).toBe('main:@1')
    expect(sessions[0].projectPath).toBe('/home/user/project')
    expect(sessions[0].host).toBe('remote-host')
    expect(sessions[0].remote).toBe(true)
    expect(sessions[0].remoteTmuxIdentity).toBe('$1:1954:1706744900')
    expect(sessions[0].agentType).toBe('claude')

    expect(sessions[1].id).toBe('remote:remote-host:main:@2')
    expect(sessions[1].name).toBe('main') // external sessions use sessionName
    expect(sessions[1].source).toBe('external')
    expect(sessions[1].tmuxWindow).toBe('main:@2')
    expect(sessions[1].remoteTmuxIdentity).toBe(sessions[0].remoteTmuxIdentity)
  })

  test('unwraps bash -lc/-lic wrappers from pane_start_command', () => {
    const output = [
      windowLine(['main', '0', '@1', 'window-name', '/home/user/project', '1706745600', '1706745000', 'bash -lic claude']),
      windowLine(['main', '1', '@2', 'editor', '/home/user/code', '1706745700', '1706745100', "bash -lc 'claude --model opus'"]),
      windowLine(['main', '2', '@3', 'shell', '/home/user', '1706745800', '1706745200', 'bash -lic bash']),
    ].join('\n')

    const sessions = parseTmuxWindows('remote-host', output, defaultPrefix, noPrefixes)

    expect(sessions).toHaveLength(3)
    expect(sessions[0].command).toBe('claude')
    expect(sessions[0].agentType).toBe('claude')

    expect(sessions[1].command).toBe('claude --model opus')
    expect(sessions[1].agentType).toBe('claude')

    expect(sessions[2].command).toBe('bash')
    expect(sessions[2].agentType).toBeUndefined()
  })

  test('unwraps ${SHELL:-/bin/sh} -lic wait-loop pane_start_command to extract Codex agentType and agentSessionId', () => {
    const startCommand =
      "\"${SHELL:-/bin/sh}\" -lic 'PATH=\"$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH\"; _w=0; while ! command -v '\\''codex'\\'' >/dev/null 2>&1 && [ $_w -lt 90 ]; do [ $_w -eq 0 ] && printf \"[agentboard] Waiting for %s...\\n\" '\\''codex'\\''; sleep 2; hash -r 2>/dev/null || true; _w=$((_w+1)); done; codex resume 01a27a71-bcf9-7692-ac1e-4eeef74eed91'; exec \"${SHELL:-/bin/sh}\" -l"
    const output =
      windowLine(['test', '0', '@0', 'test', '/app', '1706745600', '1706745000', startCommand]) +
      joinTmuxFields(['', 'codex', '217'])
    const sessions = parseTmuxWindows('remote-host', output, defaultPrefix, noPrefixes)
    expect(sessions).toHaveLength(1)
    expect(sessions[0].agentType).toBe('codex')
    expect(sessions[0].agentSessionId).toBe('01a27a71-bcf9-7692-ac1e-4eeef74eed91')
  })


  test('unwraps outer-quoted remote RAW pane_start_command with \\$ and \\" escapes', () => {
    const rawStartCmd =
      "\"\\\"\\${SHELL:-/bin/sh}\\\" -lic 'PATH=\\\"\\$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:\\$PATH\\\"; _w=0; while ! command -v codex >/dev/null 2>&1 && [ \\$_w -lt 90 ]; do [ \\$_w -eq 0 ] && printf \\\"[agentboard] Waiting for %s...\\\\n\\\" codex; sleep 2; hash -r 2>/dev/null || true; _w=$((_w+1)); done; codex resume 01a27a71-bcf9-7692-ac1e-4eeef74eed91'; exec \\\"\\${SHELL:-/bin/sh}\\\" -l\""
    const output =
      windowLine(['test', '0', '@0', 'test', '/app', '1706745600', '1706745000', rawStartCmd]) +
      joinTmuxFields(['', 'codex', '217'])
    const sessions = parseTmuxWindows('remote-host', output, defaultPrefix, noPrefixes)
    expect(sessions).toHaveLength(1)
    expect(sessions[0].agentType).toBe('codex')
    expect(sessions[0].agentSessionId).toBe('01a27a71-bcf9-7692-ac1e-4eeef74eed91')
  })

  test('unwraps double-quoted pane_start_command from tmux', () => {
    // Some tmux versions wrap #{pane_start_command} in double quotes
    const output = [
      windowLine(['main', '0', '@1', 'window-name', '/home/user/project', '1706745600', '1706745000', '"bash -lic claude"']),
      windowLine(['main', '1', '@2', 'editor', '/home/user/code', '1706745700', '1706745100', '"bash -lic \'claude --model opus\'"']),
      windowLine(['main', '2', '@3', 'shell', '/home/user', '1706745800', '1706745200', '"claude"']),
    ].join('\n')

    const sessions = parseTmuxWindows('remote-host', output, defaultPrefix, noPrefixes)

    expect(sessions).toHaveLength(3)
    expect(sessions[0].command).toBe('claude')
    expect(sessions[0].agentType).toBe('claude')

    expect(sessions[1].command).toBe('claude --model opus')
    expect(sessions[1].agentType).toBe('claude')

    // Plain quoted command without bash wrapper — just strips quotes
    expect(sessions[2].command).toBe('claude')
    expect(sessions[2].agentType).toBe('claude')
  })

  test('skips malformed lines with fewer than 11 fields', () => {
    const output = [
      'incomplete\tline\tonly',
      windowLine(['main', '0', '@1', 'window', '/path', '1706745600', '1706745000', 'claude']),
      'also\tincomplete',
    ].join('\n')

    const sessions = parseTmuxWindows('host', output, defaultPrefix, noPrefixes)

    expect(sessions).toHaveLength(1)
    expect(sessions[0].name).toBe('main') // external session uses sessionName
  })

  test('handles empty output', () => {
    const sessions = parseTmuxWindows('host', '', defaultPrefix, noPrefixes)
    expect(sessions).toHaveLength(0)
  })

  test('handles whitespace-only output', () => {
    const sessions = parseTmuxWindows('host', '   \n  \n   ', defaultPrefix, noPrefixes)
    expect(sessions).toHaveLength(0)
  })

  test('handles lines with empty optional fields', () => {
    // Empty window name and command
    const output = windowLine(['session', '0', '@1', '', '/path', '1706745600', '1706745000', ''])

    const sessions = parseTmuxWindows('host', output, defaultPrefix, noPrefixes)

    expect(sessions).toHaveLength(1)
    expect(sessions[0].name).toBe('session')
    expect(sessions[0].command).toBeUndefined()
  })

  test('uses fallback timestamp for invalid activity/created values', () => {
    const output = windowLine(['session', '0', '@1', 'window', '/path', 'invalid', 'badtime', 'claude'])

    const before = Date.now()
    const sessions = parseTmuxWindows('host', output, defaultPrefix, noPrefixes)
    const after = Date.now()

    expect(sessions).toHaveLength(1)
    const activityTime = new Date(sessions[0].lastActivity).getTime()
    const createdTime = new Date(sessions[0].createdAt).getTime()

    expect(activityTime).toBeGreaterThanOrEqual(before)
    expect(activityTime).toBeLessThanOrEqual(after)
    expect(createdTime).toBeGreaterThanOrEqual(before)
    expect(createdTime).toBeLessThanOrEqual(after)
  })

  test('filters proxy sessions using tmuxSessionPrefix, not broad includes', () => {
    const output = [
      // This IS a proxy session for prefix "agentboard"
      windowLine(['agentboard-ws-abc123', '0', '@1', 'proxy', '/tmp', '1706745600', '1706745000', 'ssh']),
      // This is NOT a proxy session — legitimate session name containing "-ws-"
      windowLine(['my-ws-project', '0', '@2', 'work', '/home/user', '1706745600', '1706745000', 'claude']),
      // Normal session
      windowLine(['dev', '0', '@3', 'dev-win', '/home/user/dev', '1706745600', '1706745000', 'claude']),
    ].join('\n')

    const sessions = parseTmuxWindows('host', output, 'agentboard', noPrefixes)

    expect(sessions).toHaveLength(2)
    expect(sessions[0].name).toBe('my-ws-project') // external uses sessionName
    expect(sessions[1].name).toBe('dev') // external uses sessionName
  })

  test('filters proxy sessions with custom tmuxSessionPrefix', () => {
    const output = [
      windowLine(['myboard-ws-conn1', '0', '@1', 'proxy', '/tmp', '1706745600', '1706745000', 'ssh']),
      windowLine(['agentboard-ws-conn2', '0', '@2', 'proxy2', '/tmp', '1706745600', '1706745000', 'ssh']),
      windowLine(['main', '0', '@3', 'work', '/home/user', '1706745600', '1706745000', 'claude']),
    ].join('\n')

    // With prefix "myboard", only myboard-ws-* is filtered
    const sessions = parseTmuxWindows('host', output, 'myboard', noPrefixes)

    expect(sessions).toHaveLength(2)
    expect(sessions[0].name).toBe('agentboard-ws-conn2') // external uses sessionName
    expect(sessions[1].name).toBe('main') // external uses sessionName
  })

  test('includes all sessions when discoverPrefixes is empty', () => {
    const output = [
      windowLine(['agentboard', '0', '@1', 'main-win', '/home', '1706745600', '1706745000', 'claude']),
      windowLine(['dev-project', '0', '@2', 'dev-win', '/home', '1706745600', '1706745000', 'claude']),
      windowLine(['random', '0', '@3', 'rand-win', '/home', '1706745600', '1706745000', 'vim']),
    ].join('\n')

    const sessions = parseTmuxWindows('host', output, 'agentboard', [])

    expect(sessions).toHaveLength(3)
  })

  test('filters by discoverPrefixes, always includes tmuxSessionPrefix session', () => {
    const output = [
      windowLine(['agentboard', '0', '@1', 'main-win', '/home', '1706745600', '1706745000', 'claude']),
      windowLine(['dev-project', '0', '@2', 'dev-win', '/home', '1706745600', '1706745000', 'claude']),
      windowLine(['billy-work', '0', '@3', 'billy-win', '/home', '1706745600', '1706745000', 'claude']),
      windowLine(['random', '0', '@4', 'rand-win', '/home', '1706745600', '1706745000', 'vim']),
    ].join('\n')

    const sessions = parseTmuxWindows('host', output, 'agentboard', ['dev-', 'billy-'])

    expect(sessions).toHaveLength(3)
    expect(sessions.map(s => s.name)).toEqual(['main-win', 'dev-project', 'billy-work'])
  })

  test('excludes proxy sessions and non-matching sessions together', () => {
    const output = [
      windowLine(['agentboard', '0', '@1', 'main-win', '/home', '1706745600', '1706745000', 'claude']),
      windowLine(['agentboard-ws-abc', '0', '@2', 'proxy', '/tmp', '1706745600', '1706745000', 'ssh']),
      windowLine(['dev-project', '0', '@3', 'dev-win', '/home', '1706745600', '1706745000', 'claude']),
      windowLine(['unrelated', '0', '@4', 'other', '/home', '1706745600', '1706745000', 'vim']),
    ].join('\n')

    const sessions = parseTmuxWindows('host', output, 'agentboard', ['dev-'])

    expect(sessions).toHaveLength(2)
    expect(sessions.map(s => s.name)).toEqual(['main-win', 'dev-project'])
  })

  test('parses printable text like ||| inside fields without splitting', () => {
    const output = windowLine([
      'agentboard',
      '0',
      '@1',
      'window|||name',
      '/home/user/project|||branch',
      '1706745600',
      '1706745000',
      'codex ||| --search',
    ])

    const sessions = parseTmuxWindows('host', output, 'agentboard', noPrefixes)

    expect(sessions).toHaveLength(1)
    expect(sessions[0]).toEqual(
      expect.objectContaining({
        name: 'window|||name',
        projectPath: '/home/user/project|||branch',
        command: 'codex ||| --search',
      })
    )
  })
})

describe('buildRemoteSessionId', () => {
  test('uses windowId when present', () => {
    const id = buildRemoteSessionId('host', 'session', '0', '@123')
    expect(id).toBe('remote:host:session:@123')
  })

  test('falls back to windowIndex when windowId is empty', () => {
    const id = buildRemoteSessionId('host', 'session', '5', '')
    expect(id).toBe('remote:host:session:5')
  })

  test('falls back to windowIndex when windowId is undefined', () => {
    const id = buildRemoteSessionId('host', 'session', '3', undefined)
    expect(id).toBe('remote:host:session:3')
  })

  test('trims whitespace from windowId', () => {
    const id = buildRemoteSessionId('host', 'session', '0', '  @456  ')
    expect(id).toBe('remote:host:session:@456')
  })

  test('sanitizes unsafe characters in session name and suffix', () => {
    const id = buildRemoteSessionId('host', 'my session/test', '0', '@1')
    expect(id).toBe('remote:host:my_session_test:@1')
  })
})

describe('sanitizeForId', () => {
  test('passes through safe characters unchanged', () => {
    expect(sanitizeForId('abc-123_test.host:8080@user')).toBe('abc-123_test.host:8080@user')
  })

  test('replaces spaces with underscores', () => {
    expect(sanitizeForId('my session')).toBe('my_session')
  })

  test('replaces special characters with underscores', () => {
    expect(sanitizeForId('test/path;cmd&evil')).toBe('test_path_cmd_evil')
  })

  test('handles empty string', () => {
    expect(sanitizeForId('')).toBe('')
  })

  test('replaces multiple consecutive unsafe chars', () => {
    expect(sanitizeForId('a$$b')).toBe('a__b')
  })
})

describe('toIsoFromSeconds', () => {
  test('converts unix seconds to ISO string', () => {
    const result = toIsoFromSeconds('1706745600', 0)
    expect(result).toBe('2024-02-01T00:00:00.000Z')
  })

  test('uses fallback for undefined value', () => {
    const fallback = 1706745600000
    const result = toIsoFromSeconds(undefined, fallback)
    expect(result).toBe('2024-02-01T00:00:00.000Z')
  })

  test('uses fallback for empty string', () => {
    const fallback = 1706745600000
    const result = toIsoFromSeconds('', fallback)
    expect(result).toBe('2024-02-01T00:00:00.000Z')
  })

  test('uses fallback for non-numeric value', () => {
    const fallback = 1706745600000
    const result = toIsoFromSeconds('invalid', fallback)
    expect(result).toBe('2024-02-01T00:00:00.000Z')
  })

  test('uses fallback for zero', () => {
    const fallback = 1706745600000
    const result = toIsoFromSeconds('0', fallback)
    expect(result).toBe('2024-02-01T00:00:00.000Z')
  })

  test('uses fallback for negative values', () => {
    const fallback = 1706745600000
    const result = toIsoFromSeconds('-100', fallback)
    expect(result).toBe('2024-02-01T00:00:00.000Z')
  })
})

describe('splitSshOptions', () => {
  test('splits space-separated options', () => {
    const result = splitSshOptions('-o BatchMode=yes -o ConnectTimeout=3')
    expect(result).toEqual(['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=3'])
  })

  test('handles multiple spaces between options', () => {
    const result = splitSshOptions('-o   BatchMode=yes    -o ConnectTimeout=3')
    expect(result).toEqual(['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=3'])
  })

  test('returns empty array for empty string', () => {
    expect(splitSshOptions('')).toEqual([])
  })

  test('returns empty array for whitespace-only string', () => {
    expect(splitSshOptions('   ')).toEqual([])
  })

  test('trims individual options', () => {
    const result = splitSshOptions(' -o  StrictHostKeyChecking=no ')
    expect(result).toEqual(['-o', 'StrictHostKeyChecking=no'])
  })

  test('handles double-quoted arguments with spaces', () => {
    const result = splitSshOptions('-o "ProxyCommand ssh -W %h:%p bastion"')
    expect(result).toEqual(['-o', 'ProxyCommand ssh -W %h:%p bastion'])
  })

  test('handles single-quoted arguments with spaces', () => {
    const result = splitSshOptions("-o 'ProxyCommand ssh -W %h:%p bastion'")
    expect(result).toEqual(['-o', 'ProxyCommand ssh -W %h:%p bastion'])
  })

  test('handles mixed quoted and unquoted arguments', () => {
    const result = splitSshOptions('-i ~/.ssh/id_rsa -o "ProxyCommand ssh -W %h:%p jump" -o BatchMode=yes')
    expect(result).toEqual(['-i', '~/.ssh/id_rsa', '-o', 'ProxyCommand ssh -W %h:%p jump', '-o', 'BatchMode=yes'])
  })

  test('handles multiple quoted arguments', () => {
    const result = splitSshOptions('-o "Option One" -o "Option Two"')
    expect(result).toEqual(['-o', 'Option One', '-o', 'Option Two'])
  })
})

describe('isValidHostname', () => {
  test('accepts valid simple hostnames', () => {
    expect(isValidHostname('localhost')).toBe(true)
    expect(isValidHostname('my-server')).toBe(true)
    expect(isValidHostname('server1')).toBe(true)
    expect(isValidHostname('a')).toBe(true)
    expect(isValidHostname('A')).toBe(true)
  })

  test('accepts valid FQDNs', () => {
    expect(isValidHostname('host.example.com')).toBe(true)
    expect(isValidHostname('my-server.local')).toBe(true)
    expect(isValidHostname('sub.domain.example.org')).toBe(true)
  })

  test('accepts hostnames starting with digits (RFC 1123)', () => {
    expect(isValidHostname('123server')).toBe(true)
    expect(isValidHostname('1a2b3c')).toBe(true)
  })

  test('rejects hostnames starting with hyphen', () => {
    expect(isValidHostname('-invalid')).toBe(false)
    expect(isValidHostname('-')).toBe(false)
  })

  test('rejects hostnames ending with hyphen', () => {
    expect(isValidHostname('invalid-')).toBe(false)
  })

  test('rejects hostnames with spaces', () => {
    expect(isValidHostname('has space')).toBe(false)
    expect(isValidHostname(' leading')).toBe(false)
    expect(isValidHostname('trailing ')).toBe(false)
  })

  test('rejects hostnames with special characters', () => {
    expect(isValidHostname('special;char')).toBe(false)
    expect(isValidHostname('has@symbol')).toBe(false)
    expect(isValidHostname('under_score')).toBe(false)
  })

  test('rejects empty string', () => {
    expect(isValidHostname('')).toBe(false)
  })

  test('rejects hostnames exceeding 253 characters', () => {
    const longHostname = 'a'.repeat(254)
    expect(isValidHostname(longHostname)).toBe(false)
  })

  test('accepts hostname at exactly 253 characters', () => {
    // Create a valid 253-char hostname with proper label lengths
    // 63 + 1 + 63 + 1 + 63 + 1 + 61 = 253
    const label = 'a'.repeat(63)
    const hostname = `${label}.${label}.${label}.${'a'.repeat(61)}`
    expect(hostname.length).toBe(253)
    expect(isValidHostname(hostname)).toBe(true)
  })

  test('rejects labels exceeding 63 characters', () => {
    const longLabel = 'a'.repeat(64)
    expect(isValidHostname(longLabel)).toBe(false)
  })
})

// Helper to create a minimal Session for testing
function makeSession(overrides: Partial<Session> & { id: string; tmuxWindow: string }): Session {
  return {
    name: 'test',
    projectPath: '/home/user/project',
    status: 'unknown',
    lastActivity: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    agentType: 'claude',
    source: 'external',
    host: 'remote-host',
    remote: true,
    ...overrides,
  }
}

describe('buildBatchCaptureCommand', () => {
  const SEP = '__TEST_SEP__'

  test('returns empty string for empty sessions', () => {
    expect(buildBatchCaptureCommand([], SEP)).toBe('')
  })

  test('generates command for a single session', () => {
    const sessions = [makeSession({ id: 's1', tmuxWindow: 'main:0' })]
    const cmd = buildBatchCaptureCommand(sessions, SEP)

    expect(cmd).toContain('tmux -u display-message -t main:0')
    expect(cmd).toContain(`'#{pane_width}${TMUX_FIELD_SEPARATOR}#{pane_height}'`)
    expect(cmd).toContain('tmux -u capture-pane -t main:0 -p -J')
    expect(cmd).toContain(`echo ${SEP}`)
    expect(cmd).toContain('2>/dev/null')
  })

  test('generates batched command for multiple sessions', () => {
    const sessions = [
      makeSession({ id: 's1', tmuxWindow: 'main:0' }),
      makeSession({ id: 's2', tmuxWindow: 'dev:1' }),
    ]
    const cmd = buildBatchCaptureCommand(sessions, SEP)

    expect(cmd).toContain('tmux -u display-message -t main:0')
    expect(cmd).toContain('tmux -u capture-pane -t main:0 -p -J')
    expect(cmd).toContain('tmux -u display-message -t dev:1')
    expect(cmd).toContain('tmux -u capture-pane -t dev:1 -p -J')
    // Should have two separator echos
    const sepCount = cmd.split(SEP).length - 1
    expect(sepCount).toBe(2)
  })

  test('shell-quotes window targets with special characters', () => {
    const sessions = [makeSession({ id: 's1', tmuxWindow: "my session:0" })]
    const cmd = buildBatchCaptureCommand(sessions, SEP)

    // shellQuote wraps strings with spaces in single quotes
    expect(cmd).toContain("'my session:0'")
  })
})

describe('parseBatchCaptureOutput', () => {
  const SEP = '__TEST_SEP__'

  test('parses single session capture', () => {
    const sessions = [makeSession({ id: 's1', tmuxWindow: 'main:0' })]
    const output = `${joinTmuxFields(['120', '40'])}\n$ claude\nThinking about your request...\n${SEP}\n`

    const result = parseBatchCaptureOutput(output, sessions, SEP)

    expect(result.size).toBe(1)
    const pane = result.get('s1')!
    expect(pane.width).toBe(120)
    expect(pane.height).toBe(40)
    expect(pane.content).toContain('$ claude')
    expect(pane.content).toContain('Thinking about your request...')
  })

  test('parses multiple session captures', () => {
    const sessions = [
      makeSession({ id: 's1', tmuxWindow: 'main:0' }),
      makeSession({ id: 's2', tmuxWindow: 'dev:1' }),
    ]
    const output = [
      joinTmuxFields(['80', '24']),
      'content for session 1',
      SEP,
      joinTmuxFields(['200', '50']),
      'content for session 2',
      SEP,
    ].join('\n')

    const result = parseBatchCaptureOutput(output, sessions, SEP)

    expect(result.size).toBe(2)

    const pane1 = result.get('s1')!
    expect(pane1.width).toBe(80)
    expect(pane1.height).toBe(24)
    expect(pane1.content).toBe('content for session 1')

    const pane2 = result.get('s2')!
    expect(pane2.width).toBe(200)
    expect(pane2.height).toBe(50)
    expect(pane2.content).toBe('content for session 2')
  })

  test('skips empty segments (failed captures)', () => {
    const sessions = [
      makeSession({ id: 's1', tmuxWindow: 'main:0' }),
      makeSession({ id: 's2', tmuxWindow: 'dead:1' }),
      makeSession({ id: 's3', tmuxWindow: 'alive:2' }),
    ]
    // Second session failed (empty segment)
    const output = [
      joinTmuxFields(['80', '24']),
      'content 1',
      SEP,
      '', // empty segment for dead window
      SEP,
      joinTmuxFields(['100', '30']),
      'content 3',
      SEP,
    ].join('\n')

    const result = parseBatchCaptureOutput(output, sessions, SEP)

    expect(result.size).toBe(2)
    expect(result.has('s1')).toBe(true)
    expect(result.has('s2')).toBe(false)
    expect(result.has('s3')).toBe(true)
  })

  test('strips trailing empty lines from content', () => {
    const sessions = [makeSession({ id: 's1', tmuxWindow: 'main:0' })]
    const output = [
      joinTmuxFields(['80', '24']),
      'actual content',
      '',
      '',
      '',
      SEP,
    ].join('\n')

    const result = parseBatchCaptureOutput(output, sessions, SEP)
    const pane = result.get('s1')!
    expect(pane.content).toBe('actual content')
  })

  test('takes last 30 lines of content', () => {
    const sessions = [makeSession({ id: 's1', tmuxWindow: 'main:0' })]
    const contentLines = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`)
    const output = [joinTmuxFields(['80', '24']), ...contentLines, SEP].join('\n')

    const result = parseBatchCaptureOutput(output, sessions, SEP)
    const pane = result.get('s1')!
    const lines = pane.content.split('\n')
    expect(lines).toHaveLength(30)
    expect(lines[0]).toBe('line 21')
    expect(lines[29]).toBe('line 50')
  })

  test('defaults dimensions to 80x24 for invalid numeric values', () => {
    const sessions = [makeSession({ id: 's1', tmuxWindow: 'main:0' })]
    const output = `${joinTmuxFields(['bad', 'dims'])}\ncontent\n${SEP}\n`

    const result = parseBatchCaptureOutput(output, sessions, SEP)
    const pane = result.get('s1')!
    expect(pane.width).toBe(80)
    expect(pane.height).toBe(24)
  })

  test('handles empty output', () => {
    const sessions = [makeSession({ id: 's1', tmuxWindow: 'main:0' })]
    const result = parseBatchCaptureOutput('', sessions, SEP)
    expect(result.size).toBe(0)
  })
})

describe('enrichSessionsWithStatus', () => {
  beforeEach(() => {
    remoteContentCache.clear()
  })

  test('sets status to waiting on first capture (no previous cache)', () => {
    const sessions = [makeSession({ id: 's1', tmuxWindow: 'main:0' })]
    const captures = new Map([
      ['s1', { content: '$ claude\nReady for input', width: 80, height: 24 }],
    ])

    enrichSessionsWithStatus(sessions, captures, 1000, 4000)

    expect(sessions[0].status).toBe('waiting')
    expect(remoteContentCache.has('s1')).toBe(true)
  })

  test('sets status to working when content changes', () => {
    // First call — establishes cache
    const sessions1 = [makeSession({ id: 's1', tmuxWindow: 'main:0' })]
    const captures1 = new Map([
      ['s1', { content: 'initial content', width: 80, height: 24 }],
    ])
    enrichSessionsWithStatus(sessions1, captures1, 1000, 4000)
    expect(sessions1[0].status).toBe('waiting')

    // Second call — content changed
    const sessions2 = [makeSession({ id: 's1', tmuxWindow: 'main:0' })]
    const captures2 = new Map([
      ['s1', { content: 'new different content', width: 80, height: 24 }],
    ])
    enrichSessionsWithStatus(sessions2, captures2, 2000, 4000)

    expect(sessions2[0].status).toBe('working')
  })

  test('sets status to waiting when content unchanged and grace period expired', () => {
    const sessions = [makeSession({ id: 's1', tmuxWindow: 'main:0' })]
    const content = 'stable content'

    // First call
    const captures1 = new Map([['s1', { content, width: 80, height: 24 }]])
    enrichSessionsWithStatus(sessions, captures1, 1000, 4000)

    // Second call — content changed to establish hasEverChanged
    const captures2 = new Map([['s1', { content: 'changed!', width: 80, height: 24 }]])
    enrichSessionsWithStatus(sessions, captures2, 2000, 4000)

    // Third call — content stable, but within grace period
    const captures3 = new Map([['s1', { content: 'changed!', width: 80, height: 24 }]])
    enrichSessionsWithStatus(sessions, captures3, 3000, 4000)
    expect(sessions[0].status).toBe('working') // still within 4s grace

    // Fourth call — content stable, grace period expired
    const captures4 = new Map([['s1', { content: 'changed!', width: 80, height: 24 }]])
    enrichSessionsWithStatus(sessions, captures4, 7000, 4000)
    expect(sessions[0].status).toBe('waiting')
  })

  test('sets status to permission when prompt detected', () => {
    const sessions = [makeSession({ id: 's1', tmuxWindow: 'main:0' })]
    const content = '❯ 1. Yes\n2. No\nEsc to cancel'

    // First call — establishes cache
    const captures1 = new Map([
      ['s1', { content: 'initial', width: 80, height: 24 }],
    ])
    enrichSessionsWithStatus(sessions, captures1, 1000, 4000)

    // Second call — permission prompt, content unchanged (grace expired)
    const captures2 = new Map([
      ['s1', { content, width: 80, height: 24 }],
    ])
    enrichSessionsWithStatus(sessions, captures2, 10000, 4000)

    // The content changed from 'initial' to the prompt, so this is 'working'
    expect(sessions[0].status).toBe('working')

    // Third call — same permission prompt, unchanged, grace expired
    const captures3 = new Map([
      ['s1', { content, width: 80, height: 24 }],
    ])
    enrichSessionsWithStatus(sessions, captures3, 20000, 4000)

    expect(sessions[0].status).toBe('permission')
  })

  test('skips sessions without captures', () => {
    const sessions = [
      makeSession({ id: 's1', tmuxWindow: 'main:0' }),
      makeSession({ id: 's2', tmuxWindow: 'dev:1' }),
    ]
    // Only s1 has a capture
    const captures = new Map([
      ['s1', { content: 'content', width: 80, height: 24 }],
    ])

    enrichSessionsWithStatus(sessions, captures, 1000, 4000)

    expect(sessions[0].status).toBe('waiting')
    expect(sessions[1].status).toBe('unknown') // unchanged
  })

  test('updates remoteContentCache', () => {
    const sessions = [makeSession({ id: 's1', tmuxWindow: 'main:0' })]
    const captures = new Map([
      ['s1', { content: 'cached content', width: 100, height: 50 }],
    ])

    enrichSessionsWithStatus(sessions, captures, 5000, 4000)

    const cached = remoteContentCache.get('s1')!
    expect(cached.content).toBe('cached content')
    expect(cached.width).toBe(100)
    expect(cached.height).toBe(50)
    expect(cached.lastChanged).toBe(5000)
  })
})

describe('cleanupRemoteContentCache', () => {
  beforeEach(() => {
    remoteContentCache.clear()
  })

  test('removes entries not in active sessions', () => {
    remoteContentCache.set('s1', {
      content: 'a', width: 80, height: 24, lastChanged: 0, hasEverChanged: false,
    })
    remoteContentCache.set('s2', {
      content: 'b', width: 80, height: 24, lastChanged: 0, hasEverChanged: false,
    })
    remoteContentCache.set('s3', {
      content: 'c', width: 80, height: 24, lastChanged: 0, hasEverChanged: false,
    })

    const activeSessions = [
      makeSession({ id: 's1', tmuxWindow: 'main:0' }),
      makeSession({ id: 's3', tmuxWindow: 'dev:2' }),
    ]

    cleanupRemoteContentCache(activeSessions)

    expect(remoteContentCache.has('s1')).toBe(true)
    expect(remoteContentCache.has('s2')).toBe(false)
    expect(remoteContentCache.has('s3')).toBe(true)
  })

  test('clears all entries when no active sessions', () => {
    remoteContentCache.set('s1', {
      content: 'a', width: 80, height: 24, lastChanged: 0, hasEverChanged: false,
    })

    cleanupRemoteContentCache([])

    expect(remoteContentCache.size).toBe(0)
  })

  test('handles empty cache gracefully', () => {
    cleanupRemoteContentCache([
      makeSession({ id: 's1', tmuxWindow: 'main:0' }),
    ])

    expect(remoteContentCache.size).toBe(0)
  })
})

function withSshEnv(overrides: Record<string, string | undefined>, fn: () => void) {
  const keys = [
    'AGENTBOARD_REMOTE_SSH_MULTIPLEX',
    'AGENTBOARD_REMOTE_SSH_CONNECT_TIMEOUT',
    'AGENTBOARD_REMOTE_SSH_KEEPALIVE_INTERVAL',
    'AGENTBOARD_REMOTE_SSH_KEEPALIVE_COUNT',
  ]
  const saved = new Map<string, string | undefined>(keys.map(k => [k, process.env[k]]))
  for (const k of keys) delete process.env[k]
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    fn()
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

describe('remoteSshOptions channel isolation and keepalive', () => {
  test('isolates control and pty ControlPath sockets and enforces default 15s connect timeout and 30s x 6 keepalive', () => {
    withSshEnv({}, () => {
      const ctl = remoteSshOptions('remote-host', [], 'control')
      const pty = remoteSshOptions('remote-host', [], 'pty')

      for (const opts of [ctl, pty]) {
        const joined = opts.join(' ')
        expect(joined).toContain('ConnectTimeout=15')
        expect(joined).toContain('ServerAliveInterval=30')
        expect(joined).toContain('ServerAliveCountMax=6')
      }

      const ctlPath = ctl.find(arg => arg.startsWith('ControlPath='))
      const ptyPath = pty.find(arg => arg.startsWith('ControlPath='))
      if (process.getuid) {
        expect(ctlPath).toMatch(/^ControlPath=\/tmp\/agentboard-ssh-\d+\/ctl-[0-9a-f]{12}-%C$/)
        expect(ptyPath).toMatch(/^ControlPath=\/tmp\/agentboard-ssh-\d+\/pty-[0-9a-f]{12}-%C$/)
        expect(ctlPath).not.toBe(ptyPath)
      }
    })
  })

  test('keeps default ConnectTimeout=15 and ServerAliveInterval=30 when multiplexing is disabled', () => {
    withSshEnv({ AGENTBOARD_REMOTE_SSH_MULTIPLEX: '0' }, () => {
      const opts = remoteSshOptions('remote-host', [], 'control')
      expect(opts.join(' ')).toContain('ConnectTimeout=15')
      expect(opts.join(' ')).toContain('ServerAliveInterval=30')
      expect(opts.join(' ')).toContain('ServerAliveCountMax=6')
      expect(opts.some(arg => arg.startsWith('ControlPath='))).toBe(false)
    })
  })

  test('places extra SSH options before default ConnectTimeout and ServerAlive settings (OpenSSH first-wins)', () => {
    withSshEnv({}, () => {
      const extra = ['-o', 'ConnectTimeout=42', '-o', 'ServerAliveInterval=90', '-o', 'ServerAliveCountMax=10']
      const opts = remoteSshOptions('remote-host', extra, 'control')
      expect(opts.indexOf('BatchMode=yes')).toBeLessThan(opts.indexOf('ConnectTimeout=42'))
      expect(opts.indexOf('ConnectTimeout=42')).toBeLessThan(opts.indexOf('ConnectTimeout=15'))
      expect(opts.indexOf('ServerAliveInterval=90')).toBeLessThan(opts.indexOf('ServerAliveInterval=30'))
      expect(opts.indexOf('ServerAliveCountMax=10')).toBeLessThan(opts.indexOf('ServerAliveCountMax=6'))
    })
  })

  test('omits ConnectTimeout and ServerAlive CLI flags when env overrides are set to 0', () => {
    withSshEnv(
      {
        AGENTBOARD_REMOTE_SSH_CONNECT_TIMEOUT: '0',
        AGENTBOARD_REMOTE_SSH_KEEPALIVE_INTERVAL: '0',
      },
      () => {
        const opts = remoteSshOptions('remote-host', [], 'control')
        expect(opts.join(' ')).toContain('BatchMode=yes')
        expect(opts.some(arg => arg.startsWith('ConnectTimeout='))).toBe(false)
        expect(opts.some(arg => arg.startsWith('ServerAliveInterval='))).toBe(false)
        expect(opts.some(arg => arg.startsWith('ServerAliveCountMax='))).toBe(false)
      },
    )
  })

  test('changes ControlPath namespace hash when connect timeout or keepalive env vars change', () => {
    let defaultPath: string | undefined
    let timeoutPath: string | undefined
    let keepalivePath: string | undefined
    withSshEnv({}, () => {
      defaultPath = remoteSshOptions('remote-host', [], 'control').find(arg => arg.startsWith('ControlPath='))
    })
    withSshEnv({ AGENTBOARD_REMOTE_SSH_CONNECT_TIMEOUT: '25' }, () => {
      timeoutPath = remoteSshOptions('remote-host', [], 'control').find(arg => arg.startsWith('ControlPath='))
    })
    withSshEnv({ AGENTBOARD_REMOTE_SSH_KEEPALIVE_INTERVAL: '45' }, () => {
      keepalivePath = remoteSshOptions('remote-host', [], 'control').find(arg => arg.startsWith('ControlPath='))
    })
    if (process.getuid) {
      expect(defaultPath).toBeDefined()
      expect(timeoutPath).toBeDefined()
      expect(keepalivePath).toBeDefined()
      expect(timeoutPath).not.toBe(defaultPath)
      expect(keepalivePath).not.toBe(defaultPath)
      expect(timeoutPath).not.toBe(keepalivePath)
    }
  })

  test('resetRemoteSshControlMaster sends ssh -O exit on control channel', async () => {
    const calls: string[][] = []
    const fakeSpawn = ((args: string[]) => {
      calls.push(args)
      return { exited: Promise.resolve(0), kill() {} }
    }) as unknown as typeof Bun.spawn
    const res = await resetRemoteSshControlMaster('remote-host', [], fakeSpawn)
    expect(res.controlReset).toBe(true)
    expect(calls.some(args => args[0] === 'ssh' && args.includes('-O') && args.includes('exit') && args.at(-1) === 'remote-host')).toBe(true)
  })
})

describe('orphan agentboard-ws-* view session cleanup', () => {
  function row14(sessionName: string, createdSec: number, attached: string) {
    return joinTmuxFields([
      sessionName, '0', '@1', 'win', '/work', '1706745600', String(createdSec),
      'bash', '$1', '1954', String(createdSec), 'bash', '4000', attached,
    ])
  }

  test('identifies only detached ${prefix}-ws-* sessions past grace window and never touches user sessions', () => {
    const nowSec = 1706745600
    const output = [
      row14('paper', nowSec - 86400, '0'),
      row14('agentbus', nowSec - 86400, '0'),
      row14('agentboard', nowSec - 86400, '0'),
      row14('my-ws-project', nowSec - 86400, '0'),
      row14('agentboard-ws-live-1', nowSec - 86400, '1'),
      row14('agentboard-ws-starting-2', nowSec - 3, '0'),
      row14('agentboard-ws-orphan-old', nowSec - 120, '0'),
    ].join('\n')

    const first = findOrphanWsSessions(output, 'agentboard', new Set(), nowSec, 15)
    expect(first.orphans).toEqual(['agentboard-ws-orphan-old'])
    expect([...first.detached].sort()).toEqual(['agentboard-ws-orphan-old', 'agentboard-ws-starting-2'])

    // If starting-2 is still detached on the next poll, it is reaped even with clock skew
    const second = findOrphanWsSessions(output, 'agentboard', first.detached, nowSec, 15)
    expect(second.orphans.sort()).toEqual(['agentboard-ws-orphan-old', 'agentboard-ws-starting-2'])

    const cmd = buildReapOrphanWsCommand(['agentboard-ws-orphan-old', 'paper', 'agentbus'], 'agentboard')
    expect(cmd).toContain('display-message -p -t =agentboard-ws-orphan-old:')
    expect(cmd).toContain('kill-session -t =agentboard-ws-orphan-old')
    expect(cmd).toContain('agentboard-ws-orphan-old;')
    expect(cmd).not.toContain('paper')
    expect(cmd).not.toContain('agentbus')
  })
})
describe('applyRemoteHarnessMetadata', () => {
  function makeSession(overrides: Partial<Session> = {}): Session {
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
      ...overrides,
    }
  }

  test('writes sanitized harnessLaunchFlags and filters invalid or oversized tokens', () => {
    const session = makeSession({ agentType: 'claude' })
    const paneKeys = new Map([[session.id, '1954:@1:4242']])
    const id = 'de7c68aa-f628-4882-bfb0-9e21a821c5ec'
    const maxLenValid = 'x'.repeat(256)
    const tooLong = 'y'.repeat(257)
    const manyFlags = Array.from({ length: 26 }, (_, i) => `flag-${i}`)

    applyRemoteHarnessMetadata(
      [session],
      paneKeys,
      JSON.stringify({
        '1954:@1:4242': {
          sessionId: id,
          launchFlags: [
            '--dangerously-skip-permissions',
            '',
            123,
            null,
            'bad\nflag',
            'bad\rflag',
            'bad\0flag',
            tooLong,
            maxLenValid,
          ],
        },
      }),
    )

    expect(session.agentSessionId).toBe(id)
    expect(session.harnessLaunchFlags).toEqual([
      '--dangerously-skip-permissions',
      maxLenValid,
    ])

    applyRemoteHarnessMetadata(
      [session],
      paneKeys,
      JSON.stringify({
        '1954:@1:4242': {
          sessionId: id,
          launchFlags: manyFlags,
        },
      }),
    )
    expect(session.harnessLaunchFlags).toHaveLength(24)
    expect(session.harnessLaunchFlags).toEqual(manyFlags.slice(0, 24))
  })

  test('writes harnessLaunchFlags even when sessionId is not ready', () => {
    const claudePending = makeSession({ id: 'remote:remote-host:work:@1', agentType: 'claude' })
    const codexMismatched = makeSession({
      id: 'remote:remote-host:work:@2',
      tmuxWindow: 'work:@2',
      agentType: 'codex',
      agentSessionId: '11111111-1111-1111-1111-111111111111',
    })
    const paneKeys = new Map([
      [claudePending.id, '1954:@1:5001'],
      [codexMismatched.id, '1954:@2:5002'],
    ])

    applyRemoteHarnessMetadata(
      [claudePending, codexMismatched],
      paneKeys,
      JSON.stringify({
        '1954:@1:5001': {
          sessionId: null,
          launchFlags: ['--dangerously-skip-permissions', '--model', 'opus'],
        },
        '1954:@2:5002': {
          sessionId: '22222222-2222-2222-2222-222222222222',
          launchFlags: ['--dangerously-bypass-approvals-and-sandbox'],
        },
      }),
    )

    expect(claudePending.agentSessionId).toBeUndefined()
    expect(claudePending.harnessLaunchFlags).toEqual(['--dangerously-skip-permissions', '--model', 'opus'])
    expect(codexMismatched.agentSessionId).toBe('11111111-1111-1111-1111-111111111111')
    expect(codexMismatched.harnessLaunchFlags).toEqual(['--dangerously-bypass-approvals-and-sandbox'])
  })

  test('clears harnessLaunchFlags on empty array and preserves on omitted launchFlags', () => {
    const session = makeSession({
      agentType: 'antigravity',
      harnessLaunchFlags: ['--dangerously-skip-permissions'],
    })
    const paneKeys = new Map([[session.id, '1954:@1:6001']])

    applyRemoteHarnessMetadata([session], paneKeys, JSON.stringify({
      '1954:@1:6001': { agentType: 'antigravity', sessionId: null },
    }))
    expect(session.harnessLaunchFlags).toEqual(['--dangerously-skip-permissions'])

    applyRemoteHarnessMetadata([session], paneKeys, JSON.stringify({
      '1954:@1:6001': { agentType: 'antigravity', sessionId: null, launchFlags: [] },
    }))
    expect(session.harnessLaunchFlags).toEqual([])
  })

  test('adopts Codex resolvedFromPrefix when matching short ID and blocks cross-pane duplicates or mismatches', () => {
    const validId = '01a27a71-bcf9-7692-ac1e-4eeef74eed91'
    const responseAt = '2026-12-01T12:00:00Z'
    const okSession = makeSession({
      id: 'remote:remote-host:work:@1',
      agentType: 'codex',
      codexFooterShortId: '01a27a71',
    })
    const mismatchSession = makeSession({
      id: 'remote:remote-host:work:@2',
      tmuxWindow: 'work:@2',
      agentType: 'codex',
      codexFooterShortId: '01a27a72',
    })
    const paneKeys = new Map([
      [okSession.id, '1954:@1:7001'],
      [mismatchSession.id, '1954:@2:7002'],
    ])

    applyRemoteHarnessMetadata(
      [okSession, mismatchSession],
      paneKeys,
      JSON.stringify({
        '1954:@1:7001': {
          sessionId: validId,
          resolvedFromPrefix: '01a27a71',
          lastResponseAt: responseAt,
          launchFlags: ['--yolo'],
        },
        '1954:@2:7002': {
          sessionId: validId,
          resolvedFromPrefix: '01a27a71',
          lastResponseAt: responseAt,
          launchFlags: ['--full-auto'],
        },
      }),
    )

    // Cross-pane duplicate resolvedFromPrefix claim must be ignored on both panes
    expect(okSession.agentSessionId).toBeUndefined()
    expect(okSession.codexFooterSessionId).toBeUndefined()
    expect(okSession.harnessLaunchFlags).toEqual(['--yolo'])
    expect(mismatchSession.agentSessionId).toBeUndefined()
    expect(mismatchSession.harnessLaunchFlags).toEqual(['--full-auto'])

    // Single unique claim matching codexFooterShortId is adopted
    applyRemoteHarnessMetadata(
      [okSession, mismatchSession],
      paneKeys,
      JSON.stringify({
        '1954:@1:7001': {
          sessionId: validId,
          resolvedFromPrefix: '01a27a71',
          lastResponseAt: responseAt,
          launchFlags: ['--yolo'],
        },
        '1954:@2:7002': {
          sessionId: '01a27a99-1111-7692-ac1e-4eeef74eed99',
          resolvedFromPrefix: '01a27a72',
          launchFlags: ['--full-auto'],
        },
      }),
    )

    expect(okSession.agentSessionId).toBe(validId)
    expect(okSession.codexFooterSessionId).toBe(validId)
    expect(okSession.lastResponseAt).toBe(responseAt)
    // Prefix mismatch (01a27a99 does not start with 01a27a72-) must not be adopted
    expect(mismatchSession.agentSessionId).toBeUndefined()
    expect(mismatchSession.codexFooterSessionId).toBeUndefined()
  })
  test.skipIf(process.platform !== 'linux' || !Bun.which('python3'))('Codex probe recognizes async AgentMessage, prefers newer of rollout vs thread_history_1.sqlite, and scans beyond 2 MB', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'agentboard-codex-history-'))
    const executable = join(directory, 'codex')
    symlinkSync(process.platform === 'linux' ? '/bin/sleep' : '/usr/bin/sleep', executable)
    const proc = Bun.spawn([executable, '30'], {
      stdout: 'ignore', stderr: 'ignore', env: { ...process.env, CODEX_HOME: directory, CODEX_SQLITE_HOME: directory },
    })
    try {
      const pane = '100:@9:' + proc.pid
      const id = '01a2bb3c-2cb2-7a11-802d-d1c5899ad56a'
      const rollout = join(directory, 'rollout-' + id + '.jsonl')
      const asyncAt = '2026-12-28T10:00:00.000Z'
      const historyNewerMs = Date.parse('2026-12-28T12:34:56.789Z')
      const padLine = JSON.stringify({
        timestamp: '2026-12-28T11:00:00.000Z',
        type: 'response_item',
        payload: { type: 'function_call_output', output: 'z'.repeat(4096) },
      })
      writeFileSync(rollout, [
        JSON.stringify({
          timestamp: asyncAt,
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: { type: 'AgentMessage', phase: 'final_answer', delivery: 'async', content: [{ type: 'Text', text: 'async answer' }] },
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-28T10:30:00.000Z',
          type: 'event_msg',
          payload: { type: 'item_completed', item: { type: 'Reasoning', content: [{ type: 'Text', text: 'ignore me' }] } },
        }),
        ...Array.from({ length: 650 }, () => padLine),
      ].join('\n'))
      const stateDb = new Database(join(directory, 'state_5.sqlite'))
      stateDb.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)')
      stateDb.query('INSERT INTO threads VALUES (?, ?)').run(id, rollout)
      stateDb.close()

      const runProbe = () => {
        const cmd = "tmux() { printf '%s\\n' '" + pane + "'; }; " +
          remoteHarnessProbeCommand('codex-history', [pane], { [pane]: id })
        const res = Bun.spawnSync(['sh', '-c', cmd], { stdout: 'pipe', stderr: 'pipe' })
        expect(res.exitCode).toBe(0)
        return JSON.parse(res.stdout.toString().split('\n')[1])[pane]
      }

      // Case 1: rollout-only (>2 MB away) finds async AgentMessage
      expect(runProbe().lastResponseAt).toBe(asyncAt)

      // Case 2: thread_history_1.sqlite has newer agentMessage -> picks history DB
      const historyDb = new Database(join(directory, 'thread_history_1.sqlite'))
      historyDb.exec('CREATE TABLE thread_items (thread_id TEXT, item_type TEXT, rollout_ordinal INTEGER, created_at_ms INTEGER, completed_at_ms INTEGER, item_json TEXT)')
      historyDb.query('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?)').run(
        id,
        'agentMessage',
        10,
        historyNewerMs - 1000,
        historyNewerMs,
        JSON.stringify({ phase: 'final_answer', delivery: 'async', text: 'from history' }),
      )
      historyDb.close()
      expect(runProbe().lastResponseAt).toBe('2026-12-28T12:34:56.789Z')

      // Case 3: rollout has an even newer message -> picks rollout
      const rolloutNewerAt = '2026-12-28T14:00:00.000Z'
      writeFileSync(rollout, JSON.stringify({
        timestamp: rolloutNewerAt,
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'newer rollout' }] },
      }) + '\n')
      expect(runProbe().lastResponseAt).toBe(rolloutNewerAt)
    } finally {
      proc.kill()
      await proc.exited
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('parseTmuxWindows ignores stale resume command when shell-fallback window returned to plain shell', () => {
    const staleId = '01a27a71-bcf9-7692-ac1e-4eeef74eed91'
    const startCmd = `"\${SHELL:-/bin/sh}" -lic 'codex resume ${staleId}'; exec "\${SHELL:-/bin/sh}" -l`
    const escapedStartCmd = '"\\"\\${SHELL:-/bin/sh}\\" -lic \'codex resume ' + staleId + '\'; exec \\"\\${SHELL:-/bin/sh}\\" -l"'
    const output = [
      windowLine(['s1', '0', '@1', 'w1', '/app', '1706745600', '1706745000', startCmd]) + joinTmuxFields(['', 'bash', '1001']),
      windowLine(['s2', '0', '@2', 'w2', '/app', '1706745600', '1706745000', startCmd]) + joinTmuxFields(['', 'zsh', '1002']),
      windowLine(['s3', '0', '@3', 'w3', '/app', '1706745600', '1706745000', startCmd]) + joinTmuxFields(['', 'codex', '1003']),
      windowLine(['s4', '0', '@4', 'w4', '/app', '1706745600', '1706745000', startCmd]) + joinTmuxFields(['', '', '1004']),
      windowLine(['s5', '0', '@5', 'w5', '/app', '1706745600', '1706745000', escapedStartCmd]) + joinTmuxFields(['', 'bash', '1005']),
    ].join('\n')
    const sessions = parseTmuxWindows('remote-host', output, 'agentboard', [])
    expect(sessions[0].agentType).toBeUndefined()
    expect(sessions[0].agentSessionId).toBeUndefined()
    expect(sessions[1].agentType).toBeUndefined()
    expect(sessions[1].agentSessionId).toBeUndefined()
    expect(sessions[2].agentType).toBe('codex')
    expect(sessions[2].agentSessionId).toBe(staleId)
    expect(sessions[3].agentType).toBe('codex')
    expect(sessions[3].agentSessionId).toBe(staleId)
    expect(sessions[4].agentType).toBeUndefined()
    expect(sessions[4].agentSessionId).toBeUndefined()
  })

  test('applyRemoteHarnessMetadata sets liveAgentSessionId only for verified IDs, not fromHint', () => {
    const codexId = '01a27a71-bcf9-7692-ac1e-4eeef74eed91'
    const claudeId = '11111111-2222-3333-4444-555555555555'
    const agyRealId = '22222222-3333-4444-5555-666666666666'
    const agyHintId = '33333333-4444-5555-6666-777777777777'
    const make = (id: string, agentType: Session['agentType'], extra: Partial<Session> = {}): Session => ({
      id,
      name: id,
      tmuxWindow: id,
      source: 'external',
      projectPath: '/app',
      status: 'waiting',
      lastActivity: '2026-12-28T00:00:00.000Z',
      createdAt: '2026-12-28T00:00:00.000Z',
      command: '',
      remote: true,
      host: 'remote-host',
      agentType,
      ...extra,
    })
    const sCodex = make('s-codex', 'codex', { codexFooterShortId: '01a27a71' })
    const sClaude = make('s-claude', 'claude')
    const sAgyReal = make('s-agy-real', 'antigravity')
    const sAgyHint = make('s-agy-hint', 'antigravity')
    const paneKeys = new Map([
      ['s-codex', '100:@1:1'],
      ['s-claude', '100:@2:2'],
      ['s-agy-real', '100:@3:3'],
      ['s-agy-hint', '100:@4:4'],
    ])
    applyRemoteHarnessMetadata(
      [sCodex, sClaude, sAgyReal, sAgyHint],
      paneKeys,
      JSON.stringify({
        '100:@1:1': { sessionId: codexId, resolvedFromPrefix: '01a27a71' },
        '100:@2:2': { sessionId: claudeId },
        '100:@3:3': { agentType: 'antigravity', sessionId: agyRealId },
        '100:@4:4': { agentType: 'antigravity', sessionId: agyHintId, fromHint: true },
      }),
    )
    expect(sCodex.liveAgentSessionId).toBe(codexId)
    expect(sClaude.liveAgentSessionId).toBe(claudeId)
    expect(sAgyReal.liveAgentSessionId).toBe(agyRealId)
    expect(sAgyHint.agentSessionId).toBe(agyHintId)
    expect(sAgyHint.liveAgentSessionId).toBeUndefined()
  })

  test('pollHost drops contradicting bound codexId when previous codexFooterShortId mismatches', async () => {
    const originalSpawn = Bun.spawn
    const capturedCmds: string[] = []
    const staleId = '01a27a71-bcf9-7692-ac1e-4eeef74eed91'
    const newShort = '01a2bd38'
    const tmuxLine = windowLine(['work', '0', '@7', 'work', '/app', '1706745600', '1706745000', 'codex']) +
      joinTmuxFields(['', 'codex', '7007'])
    Bun.spawn = ((args: string[]) => {
      const cmd = args.join(' ')
      capturedCmds.push(cmd)
      const isList = cmd.includes('list-windows') && !cmd.includes('python3')
      return {
        exited: Promise.resolve(0),
        stdout: new Response(isList ? tmuxLine : '').body,
        stderr: new Response('').body,
        kill() {},
      } as unknown as ReturnType<typeof Bun.spawn>
    }) as unknown as typeof Bun.spawn
    try {
      const poller = new RemoteSessionPoller({
        hosts: ['remote-host'],
        pollIntervalMs: 60_000,
        timeoutMs: 4_000,
        staleAfterMs: 30_000,
        tmuxSessionPrefix: 'agentboard',
        discoverPrefixes: [],
        boundCodexId: () => staleId,
        loadSnapshot: () => ({
          host: 'remote-host',
          ok: true,
          updatedAt: Date.now(),
          sessions: [{
            id: 'remote:remote-host:work:@7',
            name: 'work',
            tmuxWindow: 'work:@7',
            source: 'external',
            projectPath: '/app',
            status: 'waiting',
            lastActivity: toIsoFromSeconds('1706745600', Date.now()),
            createdAt: toIsoFromSeconds('1706745000', Date.now()),
            command: 'codex',
            remote: true,
            host: 'remote-host',
            remoteTmuxIdentity: '$1:1954:1706744900',
            agentType: 'codex',
            agentSessionId: staleId,
            codexIdentityPane: '1954:@7:7007',
            codexFooterShortId: newShort,
          }],
        }),
      })
      await (poller as unknown as { pollOne: (h: string) => Promise<void> }).pollOne('remote-host')
      const probeCmd = capturedCmds.find(c => c.includes('python3')) ?? ''
      expect(probeCmd).toContain(newShort)
      expect(probeCmd).not.toContain(staleId)
    } finally {
      Bun.spawn = originalSpawn
    }
  })

  test('parseTmuxWindows falls back to session_created when window_creation_time is empty', () => {
    const emptyCreated = windowLine(['work', '0', '@1', 'work', '/app', '1706745600', '', 'claude']) +
      joinTmuxFields(['', 'claude', '1001'])
    const explicitCreated = windowLine(['work', '1', '@2', 'work2', '/app', '1706745600', '1706745000', 'claude']) +
      joinTmuxFields(['', 'claude', '1002'])
    const sessions = parseTmuxWindows('remote-host', [emptyCreated, explicitCreated].join('\n'), 'agentboard', [])
    expect(sessions).toHaveLength(2)
    expect(sessions[0].createdAt).toBe(toIsoFromSeconds('1706744900', 0))
    expect(sessions[1].createdAt).toBe(toIsoFromSeconds('1706745000', 0))
  })

  test('pollOne preserves verified harness metadata on transient capture failure and clears it once capture succeeds without harness', async () => {
    const originalSpawn = Bun.spawn
    const claudeId = '675f1263-2432-406c-ad5e-0fbcf9b77cb0'
    const claudeAt = '2026-12-29T07:11:26.076Z'
    const staleCodexId = '01a2b6b5-1803-7940-ae0a-8aa6f93ebab2'
    const liveCodexId = '01a2bc02-8196-70a2-84da-a1e2135d4024'
    const codexAt = '2026-12-29T04:04:47.019Z'
    const listOutput = [
      windowLine(['infra', '0', '@12', 'infra', '/app', '1706745600', '', 'exec "${SHELL:-/bin/sh}" -l']) +
        joinTmuxFields(['', '2.1.358-deadbeef', '49759']),
      windowLine(['dir', '0', '@0', 'dir', '/app', '1706745600', '', `codex resume ${staleCodexId}`]) +
        joinTmuxFields(['', 'codex', '444']),
    ].join('\n')

    let captureExitCode = 1
    Bun.spawn = ((args: string[]) => {
      const cmd = args.join(' ')
      const isList = cmd.includes('list-windows') && !cmd.includes('python3')
      if (isList) {
        return {
          exited: Promise.resolve(0),
          stdout: new Response(listOutput).body,
          stderr: new Response('').body,
          kill() {},
        } as unknown as ReturnType<typeof Bun.spawn>
      }
      if (captureExitCode !== 0) {
        return {
          exited: Promise.resolve(captureExitCode),
          stdout: new Response('Internal error (trace_id: abcdef)\r\n').body,
          stderr: new Response('').body,
          kill() {},
        } as unknown as ReturnType<typeof Bun.spawn>
      }
      const markerMatch = cmd.match(/([0-9a-f-]{36}:harness)/i)
      const marker = markerMatch?.[1] ?? 'm:harness'
      return {
        exited: Promise.resolve(0),
        stdout: new Response(`${marker}\n{}\n`).body,
        stderr: new Response('').body,
        kill() {},
      } as unknown as ReturnType<typeof Bun.spawn>
    }) as unknown as typeof Bun.spawn

    try {
      const createdAt = toIsoFromSeconds('1706744900', 0)
      const poller = new RemoteSessionPoller({
        hosts: ['remote-host'],
        pollIntervalMs: 60_000,
        timeoutMs: 4_000,
        staleAfterMs: 30_000,
        tmuxSessionPrefix: 'agentboard',
        discoverPrefixes: [],
        loadSnapshot: () => ({
          host: 'remote-host',
          ok: true,
          updatedAt: Date.now(),
          sessions: [
            {
              id: 'remote:remote-host:infra:@12',
              name: 'infra',
              tmuxWindow: 'infra:@12',
              source: 'external',
              projectPath: '/app',
              status: 'waiting',
              lastActivity: toIsoFromSeconds('1706745600', 0),
              createdAt,
              command: 'exec "${SHELL:-/bin/sh}" -l',
              remote: true,
              host: 'remote-host',
              remoteTmuxIdentity: '$1:1954:1706744900',
              agentType: 'claude',
              agentSessionId: claudeId,
              liveAgentSessionId: claudeId,
              lastResponseAt: claudeAt,
              harnessLaunchFlags: ['--dangerously-skip-permissions'],
            },
            {
              id: 'remote:remote-host:dir:@0',
              name: 'dir',
              tmuxWindow: 'dir:@0',
              source: 'external',
              projectPath: '/app',
              status: 'waiting',
              lastActivity: toIsoFromSeconds('1706745600', 0),
              createdAt,
              command: `codex resume ${staleCodexId}`,
              remote: true,
              host: 'remote-host',
              remoteTmuxIdentity: '$1:1954:1706744900',
              agentType: 'codex',
              agentSessionId: liveCodexId,
              liveAgentSessionId: liveCodexId,
              codexFooterSessionId: liveCodexId,
              codexIdentityPane: '1954:@0:444',
              lastResponseAt: codexAt,
            },
          ],
        }),
      })

      await (poller as unknown as { pollOne: (h: string) => Promise<void> }).pollOne('remote-host')
      const afterFail = new Map(poller.getSessions().map(s => [s.id, s]))
      const infraAfterFail = afterFail.get('remote:remote-host:infra:@12')!
      expect(infraAfterFail.agentType).toBe('claude')
      expect(infraAfterFail.agentSessionId).toBe(claudeId)
      expect(infraAfterFail.liveAgentSessionId).toBe(claudeId)
      expect(infraAfterFail.lastResponseAt).toBe(claudeAt)
      expect(infraAfterFail.harnessLaunchFlags).toEqual(['--dangerously-skip-permissions'])

      const dirAfterFail = afterFail.get('remote:remote-host:dir:@0')!
      expect(dirAfterFail.agentSessionId).toBe(liveCodexId)
      expect(dirAfterFail.liveAgentSessionId).toBe(liveCodexId)
      expect(dirAfterFail.codexFooterSessionId).toBe(liveCodexId)
      expect(dirAfterFail.lastResponseAt).toBe(codexAt)

      captureExitCode = 0
      await (poller as unknown as { pollOne: (h: string) => Promise<void> }).pollOne('remote-host')
      const afterRecover = new Map(poller.getSessions().map(s => [s.id, s]))
      const infraAfterRecover = afterRecover.get('remote:remote-host:infra:@12')!
      expect(infraAfterRecover.agentType).toBeUndefined()
      expect(infraAfterRecover.agentSessionId).toBeUndefined()
      expect(infraAfterRecover.lastResponseAt).toBeUndefined()
    } finally {
      Bun.spawn = originalSpawn
    }
  })

  test.skipIf(process.platform !== 'linux' || !Bun.which('python3'))('remoteHarnessProbeCommand auto-discovers codex behind a shell wrapper', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'agentboard-codex-wrapper-'))
    const codexBin = join(directory, 'codex')
    symlinkSync('/bin/sleep', codexBin)
    const wrapper = join(directory, 'wrapper.sh')
    writeFileSync(wrapper, `#!/bin/sh\n"${codexBin}" 30\n`)
    const proc = Bun.spawn(['/bin/sh', wrapper], { stdout: 'ignore', stderr: 'ignore' })
    try {
      await new Promise(resolve => setTimeout(resolve, 150))
      const pane = '100:@19:' + proc.pid
      const marker = 'marker:harness'
      const cmd = "tmux() { printf '%s\\n' '" + pane + "'; }; " + remoteHarnessProbeCommand(marker, [pane], {}, {}, {})
      const res = Bun.spawnSync(['/bin/sh', '-c', cmd], { stdout: 'pipe', stderr: 'pipe' })
      expect(res.exitCode).toBe(0)
      const payload = res.stdout.toString().split('\n')[1] ?? ''
      const parsed = payload ? JSON.parse(payload) : {}
      expect(parsed[pane]).toEqual({
        agentType: 'codex',
        sessionId: null,
        lastResponseAt: null,
        launchFlags: [],
      })
    } finally {
      proc.kill()
      await proc.exited
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('pollOne resolves wrapper-launched codex via footer on poll 1, reuses single SSH on poll 2, and clears on exit', async () => {
    const originalSpawn = Bun.spawn
    const fullId = '01a2c092-1111-7692-ac1e-4eeef74eed92'
    const shortId = '01a2c092'
    const firstAt = '2026-12-29T07:05:00.000Z'
    const secondAt = '2026-12-29T07:09:00.000Z'
    const tmuxLine = windowLine(['gate', '0', '@19', 'gate', '/app', '1706745600', '', 'exec "${SHELL:-/bin/sh}" -l']) +
      joinTmuxFields(['', 'bash', '366122'])
    const pane = '1954:@19:366122'

    let mode: 'poll1' | 'poll2' | 'exited' = 'poll1'
    let spawnCount = 0
    const probeCmds: string[] = []
    Bun.spawn = ((args: string[]) => {
      spawnCount += 1
      const cmd = args.join(' ')
      const isList = cmd.includes('list-windows') && !cmd.includes('python3')
      if (isList) {
        return {
          exited: Promise.resolve(0),
          stdout: new Response(tmuxLine).body,
          stderr: new Response('').body,
          kill() {},
        } as unknown as ReturnType<typeof Bun.spawn>
      }
      probeCmds.push(cmd)
      const markerMatch = cmd.match(/([0-9a-f-]{36}):harness/i)
      const sep = markerMatch?.[1] ?? 'sep'
      const marker = `${sep}:harness`
      const isFollowUp = !cmd.includes('capture-pane')
      if (mode === 'poll1') {
        if (!isFollowUp) {
          const payload = JSON.stringify({
            [pane]: { agentType: 'codex', sessionId: null, lastResponseAt: null, launchFlags: ['--yolo'] },
          })
          return {
            exited: Promise.resolve(0),
            stdout: new Response(`› \n  gpt-5.4 · ${shortId}\n${sep}\n${marker}\n${payload}\n`).body,
            stderr: new Response('').body,
            kill() {},
          } as unknown as ReturnType<typeof Bun.spawn>
        }
        const payload = JSON.stringify({
          [pane]: { agentType: 'codex', sessionId: fullId, resolvedFromPrefix: shortId, lastResponseAt: firstAt, launchFlags: ['--yolo'] },
        })
        return {
          exited: Promise.resolve(0),
          stdout: new Response(`${marker}\n${payload}\n`).body,
          stderr: new Response('').body,
          kill() {},
        } as unknown as ReturnType<typeof Bun.spawn>
      }
      if (mode === 'poll2') {
        const payload = JSON.stringify({
          [pane]: { sessionId: fullId, lastResponseAt: secondAt, launchFlags: ['--yolo'] },
        })
        return {
          exited: Promise.resolve(0),
          stdout: new Response(`› \n  gpt-5.4 · ${shortId}\n${sep}\n${marker}\n${payload}\n`).body,
          stderr: new Response('').body,
          kill() {},
        } as unknown as ReturnType<typeof Bun.spawn>
      }
      return {
        exited: Promise.resolve(0),
        stdout: new Response(`user@host:/app$ \n${sep}\n${marker}\n{}\n`).body,
        stderr: new Response('').body,
        kill() {},
      } as unknown as ReturnType<typeof Bun.spawn>
    }) as unknown as typeof Bun.spawn

    try {
      const poller = new RemoteSessionPoller({
        hosts: ['remote-host'],
        pollIntervalMs: 60_000,
        timeoutMs: 4_000,
        staleAfterMs: 30_000,
        tmuxSessionPrefix: 'agentboard',
        discoverPrefixes: [],
      })

      await (poller as unknown as { pollOne: (h: string) => Promise<void> }).pollOne('remote-host')
      let s = poller.getSessions()[0]
      expect(s.agentType).toBe('codex')
      expect(s.agentSessionId).toBe(fullId)
      expect(s.liveAgentSessionId).toBe(fullId)
      expect(s.codexFooterSessionId).toBe(fullId)
      expect(s.lastResponseAt).toBe(firstAt)
      expect(s.harnessLaunchFlags).toEqual(['--yolo'])

      mode = 'poll2'
      spawnCount = 0
      probeCmds.length = 0
      await (poller as unknown as { pollOne: (h: string) => Promise<void> }).pollOne('remote-host')
      expect(spawnCount).toBe(2)
      expect(probeCmds[0]).toContain(fullId)
      s = poller.getSessions()[0]
      expect(s.agentType).toBe('codex')
      expect(s.agentSessionId).toBe(fullId)
      expect(s.liveAgentSessionId).toBe(fullId)
      expect(s.lastResponseAt).toBe(secondAt)

      mode = 'exited'
      await (poller as unknown as { pollOne: (h: string) => Promise<void> }).pollOne('remote-host')
      s = poller.getSessions()[0]
      expect(s.agentType).toBeUndefined()
      expect(s.agentSessionId).toBeUndefined()
      expect(s.liveAgentSessionId).toBeUndefined()
      expect(s.lastResponseAt).toBeUndefined()
    } finally {
      Bun.spawn = originalSpawn
    }
  })
})

describe('RemoteSessionPoller host failure tracking', () => {
  test('accumulates consecutiveFailures across sshResetThreshold resets, preserves recentFailures after recovery, and omits fields for clean hosts', async () => {
    const originalSpawn = Bun.spawn
    const spawnCalls: string[][] = []
    Bun.spawn = ((args: string[]) => {
      spawnCalls.push(args)
      return {
        exited: Promise.resolve(0),
        kill() {},
      } as unknown as ReturnType<typeof Bun.spawn>
    }) as unknown as typeof Bun.spawn

    try {
      const poller = new RemoteSessionPoller({
        hosts: ['host-a', 'host-healthy'],
        pollIntervalMs: 60_000,
        timeoutMs: 4_000,
        staleAfterMs: 30_000,
        tmuxSessionPrefix: 'agentboard',
        discoverPrefixes: [],
        sshResetThreshold: 2,
      })

      const record = (snapshot: {
        host: string
        sessions: Session[]
        ok: boolean
        error?: string
        sshError?: boolean
        updatedAt: number
      }) => (poller as unknown as {
        recordSnapshotAndHeal: (s: typeof snapshot) => Promise<void>
      }).recordSnapshotAndHeal(snapshot)

      const now = Date.now()

      // Clean host never failed -> optional failure fields omitted
      await record({ host: 'host-healthy', sessions: [], ok: true, updatedAt: now })
      const clean = poller.getHostStatus('host-healthy')
      expect(clean.ok).toBe(true)
      expect(clean.error).toBeUndefined()
      expect('consecutiveFailures' in clean).toBe(false)
      expect('recentFailures' in clean).toBe(false)
      expect('lastError' in clean).toBe(false)
      expect('lastErrorAt' in clean).toBe(false)

      // Old failure outside 10m window should not count toward recentFailures
      await record({
        host: 'host-a',
        sessions: [],
        ok: false,
        sshError: false,
        error: 'stale old error',
        updatedAt: now - 11 * 60_000,
      })

      // Failure 1
      await record({
        host: 'host-a',
        sessions: [],
        ok: false,
        sshError: true,
        error: 'ssh timed out 1',
        updatedAt: now - 5_000,
      })
      const after1 = poller.getHostStatus('host-a')
      expect(after1.ok).toBe(false)
      expect(after1.consecutiveFailures).toBe(2)
      expect(after1.recentFailures).toBe(1)
      expect(after1.lastError).toBe('ssh timed out 1')
      expect(after1.lastErrorAt).toBe(new Date(now - 5_000).toISOString())

      // Failure 2 triggers sshResetThreshold (2) -> resets consecutiveSshErrors and calls resetRemoteSshControlMaster,
      // while consecutiveFailures MUST keep incrementing instead of resetting to 0
      await record({
        host: 'host-a',
        sessions: [],
        ok: false,
        sshError: true,
        error: 'ssh timed out 2',
        updatedAt: now - 3_000,
      })
      expect(spawnCalls.some(args => args[0] === 'ssh' && args.includes('-O') && args.includes('exit'))).toBe(true)
      const after2 = poller.getHostStatus('host-a')
      expect(after2.ok).toBe(false)
      expect(after2.consecutiveFailures).toBe(3)
      expect(after2.recentFailures).toBe(2)
      expect(after2.lastError).toBe('ssh timed out 2')

      // Recovery clears consecutiveFailures while keeping recentFailures, lastError, and lastErrorAt within 10m window
      await record({
        host: 'host-a',
        sessions: [],
        ok: true,
        updatedAt: now - 1_000,
      })
      const recovered = poller.getHostStatus('host-a')
      expect(recovered.ok).toBe(true)
      expect(recovered.error).toBeUndefined()
      expect('consecutiveFailures' in recovered).toBe(false)
      expect(recovered.recentFailures).toBe(2)
      expect(recovered.lastError).toBe('ssh timed out 2')
      expect(recovered.lastErrorAt).toBe(new Date(now - 3_000).toISOString())
    } finally {
      Bun.spawn = originalSpawn
    }
  })
})
