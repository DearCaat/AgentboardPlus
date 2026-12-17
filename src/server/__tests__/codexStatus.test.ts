import { describe, expect, test } from 'bun:test'
import { codexFooterSessionId, codexFooterShortId, codexStatusPanelNeedsSessionTab, codexStatusSessionId } from '../codexStatus'

const session = '01234567-abcd-7890-9234-9876543210ab'
const otherSession = '01234568-abcd-7890-9234-9876543210ab'
const card = (id: string) => [
  '/status',
  '',
  '  >_ OpenAI Codex (v0.171.0)',
  '',
  '  Model:               gpt-5.4',
  '  Directory:           /app',
  '  Session:             ' + id,
  '',
  '  Token usage:         0 total (0 input + 0 output)',
  '› /status      show current session configuration and token usage',
].join('\n')

describe('Codex status session ID', () => {
  test('uses the last submitted card and returns the full UUID', () => {
    expect(codexStatusSessionId(card(otherSession) + '\n' + card(session))).toBe(session)
  })

  test('reads a status card from a version with a border', () => {
    const output = '› /status\n╭────────╮\n' + card(session).split('\n').slice(2, 7)
      .map((line) => '│' + line + '  │').join('\n') + '\n╰────────╯'
    expect(codexStatusSessionId(output)).toBe(session)
  })

  test('allows /status to remain in the composer after rendering the card', () => {
    expect(codexStatusSessionId(card(session) + '\n› /status')).toBe(session)
  })

  test('rejects transcript IDs, incomplete cards and ambiguous session rows', () => {
    expect(codexStatusSessionId('Session: ' + session)).toBeUndefined()
    expect(codexStatusSessionId(card(session.slice(0, -1)))).toBeUndefined()
    expect(codexStatusSessionId('› /status')).toBeUndefined()
    expect(codexStatusSessionId(card(session).replace('  Session:', '  Session: ' + otherSession + '\n  Session:'))).toBeUndefined()
  })

  test('reads 0.178.0 3-tab >_ Session status panel and rejects non-Session tabs', () => {
    const sessionTab = [
      '  >_ Session status                                                                                           v0.178.0',
      '',
      '   Overview   Configuration   Session',
      '',
      '  Collaboration mode:  Default',
      '  Session:             01a281e4-638f-7f43-b905-5a50a07b17a2',
      '',
      '  ←/→ tabs · ↑/↓/j/k select · c copy all · esc close',
    ].join('\n')
    expect(codexStatusSessionId(sessionTab)).toBe('01a281e4-638f-7f43-b905-5a50a07b17a2')

    const overviewTab = [
      '  >_ Session status                                                                                           v0.178.0',
      '',
      '   Overview   Configuration   Session',
      '',
      '  Model:               gpt-5.4',
      '  Directory:           /app',
      '',
      '  ←/→ tabs · ↑/↓/j/k select · c copy all · esc close',
    ].join('\n')
    expect(codexStatusSessionId(overviewTab)).toBeUndefined()

    const configTab = [
      '  >_ Session status                                                                                           v0.178.0',
      '',
      '   Overview   Configuration   Session',
      '',
      '  Approval policy:     never',
      '  Sandbox:             danger-full-access',
      '',
      '  ←/→ tabs · ↑/↓/j/k select · c copy all · esc close',
    ].join('\n')
    expect(codexStatusSessionId(configTab)).toBeUndefined()

    expect(codexStatusSessionId('  Session:             01a281e4-638f-7f43-b905-5a50a07b17a2')).toBeUndefined()

    expect(codexStatusPanelNeedsSessionTab(overviewTab)).toBe(true)
    expect(codexStatusPanelNeedsSessionTab(configTab)).toBe(true)
    expect(codexStatusPanelNeedsSessionTab(sessionTab)).toBe(false)
    expect(codexStatusPanelNeedsSessionTab(card(session))).toBe(false)
  })
})

describe('Codex status line thread ID', () => {
  test('reads a full ID from the native footer below the composer', () => {
    expect(codexFooterSessionId('› Ask Codex to do anything\n\x20\x20gpt-5.4 · ' + session + '\n  ← for agents · ? for shortcuts\n')).toBe(session)
    expect(codexFooterSessionId('› Ask Codex to do anything\n  ' + session + '\n  ? for shortcuts')).toBe(session)
  })

  test('ignores IDs in conversation history, draft and ambiguous footers', () => {
    expect(codexFooterSessionId('  gpt-5.4 · ' + session + '\n› Draft\n  ? for shortcuts')).toBeUndefined()
    expect(codexFooterSessionId('› ' + session + '\n  ' + session + ' · ' + otherSession)).toBeUndefined()
    expect(codexFooterSessionId('› Draft\n  gpt-5.4 · ' + session.slice(0, -1))).toBeUndefined()
  })

  test('reads full UUID from double-space separated Codex 0.178.0 footer', () => {
    const pane = [
      '› Ask Codex to do anything',
      '────────',
      '  GPT-6.3-Astra (persistent)  /app  01a281e4-638f-7f43-b905-5a50a07b17a2  ',
      '  ← for agents · ? for shortcuts',
    ].join('\n')
    expect(codexFooterSessionId(pane)).toBe('01a281e4-638f-7f43-b905-5a50a07b17a2')
  })

  test('reads 8-char short ID from Codex 0.178.0 footer and rejects non-ID tokens', () => {
    const shortPane = [
      '› Ask Codex to do anything',
      '────────',
      '  GPT-6.3-Astra (persistent)  /app  01a27a71  ',
      '  ← for agents · ? for shortcuts',
    ].join('\n')
    expect(codexFooterShortId(shortPane)).toBe('01a27a71')
    expect(codexFooterShortId('› Draft\n  gpt-5.4 · 01A27A71\n  ? for shortcuts')).toBe('01a27a71')

    // Pure alphabetic 8-char words are rejected
    expect(codexFooterShortId('› Draft\n  GPT-6.3  /app  deadbeef\n  ? for shortcuts')).toBeUndefined()
    expect(codexFooterShortId('› Draft\n  GPT-6.3  /app  abstract\n  ? for shortcuts')).toBeUndefined()

    // Multiple 8-char hex tokens in footer are ambiguous
    expect(codexFooterShortId('› Draft\n  01a27a71  01a27a72\n  ? for shortcuts')).toBeUndefined()

    // When full UUID is present in footer, codexFooterShortId defers to it
    const fullPane = [
      '› Ask Codex to do anything',
      '────────',
      '  GPT-6.3-Astra (persistent)  /app  01a281e4-638f-7f43-b905-5a50a07b17a2  ',
      '  ← for agents · ? for shortcuts',
    ].join('\n')
    expect(codexFooterShortId(fullPane)).toBeUndefined()
  })
})
