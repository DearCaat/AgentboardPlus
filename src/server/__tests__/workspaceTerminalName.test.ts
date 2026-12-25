import { describe, expect, test } from 'bun:test'
import {
  candidateTmuxSessionName,
  isDuplicateTmuxSessionError,
  isReservedTmuxSessionName,
  pickAvailableTmuxSessionName,
} from '../workspaceTerminalName'

describe('workspaceTerminalName', () => {
  describe('isDuplicateTmuxSessionError', () => {
    test('matches duplicate session errors case-insensitively', () => {
      expect(isDuplicateTmuxSessionError('duplicate session: my-work')).toBe(true)
      expect(isDuplicateTmuxSessionError('Duplicate Session')).toBe(true)
      expect(isDuplicateTmuxSessionError('tmux: duplicate session: ops\n')).toBe(true)
    })

    test('rejects unrelated errors', () => {
      expect(isDuplicateTmuxSessionError('')).toBe(false)
      expect(isDuplicateTmuxSessionError('can\'t find session: my-work')).toBe(false)
      expect(isDuplicateTmuxSessionError('connection refused')).toBe(false)
      expect(isDuplicateTmuxSessionError('duplicate-session')).toBe(false)
    })
  })

  describe('candidateTmuxSessionName', () => {
    test('returns baseName unchanged when attempt <= 1', () => {
      expect(candidateTmuxSessionName('my-work', 1)).toBe('my-work')
      expect(candidateTmuxSessionName('my-work', 0)).toBe('my-work')
    })

    test('appends numeric suffix when attempt >= 2', () => {
      expect(candidateTmuxSessionName('my-work', 2)).toBe('my-work-2')
      expect(candidateTmuxSessionName('my-work', 12)).toBe('my-work-12')
    })

    test('truncates 80-char names to keep candidate within 80 chars', () => {
      const full = 'a'.repeat(80)
      const second = candidateTmuxSessionName(full, 2)
      expect(second.length).toBe(80)
      expect(second).toBe(`${'a'.repeat(78)}-2`)

      const tenth = candidateTmuxSessionName(full, 10)
      expect(tenth.length).toBe(80)
      expect(tenth).toBe(`${'a'.repeat(77)}-10`)
    })
  })

  describe('isReservedTmuxSessionName', () => {
    test('matches exact reserved name and -ws- proxy prefix', () => {
      expect(isReservedTmuxSessionName('agentboard', 'agentboard')).toBe(true)
      expect(isReservedTmuxSessionName('agentboard-ws-123', 'agentboard')).toBe(true)
      expect(isReservedTmuxSessionName('agentboard-2', 'agentboard')).toBe(false)
      expect(isReservedTmuxSessionName('other', 'agentboard')).toBe(false)
    })
  })

  describe('pickAvailableTmuxSessionName', () => {
    test('skips existing numbered suffixes and returns next free slot', () => {
      const existing = new Set(['my-work', 'my-work-2', 'my-work-3'])
      expect(pickAvailableTmuxSessionName('my-work', existing, 'agentboard')).toBe('my-work-4')
    })

    test('skips reserved tmux session names', () => {
      expect(pickAvailableTmuxSessionName('agentboard', new Set(['agentboard']), 'agentboard')).toBe('agentboard-2')
      expect(pickAvailableTmuxSessionName('agentboard-ws', new Set(['agentboard-ws']), 'agentboard')).toBeNull()
      expect(pickAvailableTmuxSessionName('ab-ws', new Set(['ab-ws']), 'ab', [], 80, 3)).toBeNull()
    })

    test('enforces discoverPrefixes', () => {
      expect(pickAvailableTmuxSessionName('dev-box', new Set(['dev-box']), 'agentboard', ['dev-'])).toBe('dev-box-2')
      expect(pickAvailableTmuxSessionName('ops-box', new Set(['ops-box']), 'agentboard', ['dev-'])).toBeNull()
    })

    test('returns null when all attempts are exhausted', () => {
      const existing = new Set(['my-work', 'my-work-2', 'my-work-3', 'my-work-4'])
      expect(pickAvailableTmuxSessionName('my-work', existing, 'agentboard', [], 80, 4)).toBeNull()
    })
  })
})
