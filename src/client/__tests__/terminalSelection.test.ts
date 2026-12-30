import { describe, expect, test } from 'bun:test'
import { extractTerminalSelectionText, type TerminalSelectionSource } from '../utils/terminalSelection'
import { displayWidth } from '../utils/snapshotRejoin'

function makeBufferLine(text: string, isWrapped = false) {
  // Build cell-to-char mapping matching xterm.js 2-cell wide CJK behavior
  const chars = [...text]
  const colStarts: number[] = []
  let col = 0
  for (const ch of chars) {
    colStarts.push(col)
    col += Math.max(1, displayWidth(ch))
  }
  return {
    isWrapped,
    translateToString(trimRight = false, startColumn = 0, endColumn = Infinity) {
      let out = ''
      for (let i = 0; i < chars.length; i++) {
        const c = colStarts[i]
        if (c >= startColumn && c < endColumn) {
          out += chars[i]
        }
      }
      return trimRight ? out.replace(/[ \t]+$/, '') : out
    },
  }
}

function makeTerminal(
  rawLines: Array<string | { text: string; isWrapped?: boolean }>,
  cols: number,
  selection: { start: { x: number; y: number }; end: { x: number; y: number } } | undefined,
  rawSelection: string,
  type = 'alternate',
): TerminalSelectionSource {
  const lines = rawLines.map((entry) =>
    typeof entry === 'string' ? makeBufferLine(entry, false) : makeBufferLine(entry.text, entry.isWrapped ?? false)
  )
  return {
    cols,
    rows: lines.length,
    getSelection: () => rawSelection,
    getSelectionPosition: () => selection,
    buffer: {
      active: {
        type,
        viewportY: 0,
        length: lines.length,
        getLine: (y) => lines[y],
      },
    },
  }
}

describe('extractTerminalSelectionText', () => {
  test('rejoins wrapped Chinese TUI lines and strips 2-column gutter with wide-char cell coordinates', () => {
    const lines = [
      '  我实际调用了新版 mobius-1，完成了 25 个合',
      '  成测试请求，包括 box、span、extract。',
      '  下一步继续优化。',
    ]
    // Start at "实" (cell col 4: 2 spaces + "我"(2)), end after "请求" on line 1 (cell col 2 + 10 = 12)
    const raw = '实际调用了新版 mobius-1，完成了 25 个合\n  成测试请求'
    const terminal = makeTerminal(lines, 44, { start: { x: 4, y: 0 }, end: { x: 12, y: 1 } }, raw)
    expect(extractTerminalSelectionText(terminal, { rejoinWrapped: true }))
      .toBe('实际调用了新版 mobius-1，完成了 25 个合成测试请求')
  })

  test('strips common 2-column TUI gutter across multi-line paragraphs while keeping code indent', () => {
    const lines = [
      '  第一段中文',
      '  ',
      '  def foo():',
      '      return 42',
    ]
    const raw = lines.join('\n')
    const terminal = makeTerminal(lines, 50, { start: { x: 0, y: 0 }, end: { x: 50, y: 3 } }, raw)
    expect(extractTerminalSelectionText(terminal, { rejoinWrapped: true }))
      .toBe('第一段中文\n\ndef foo():\n    return 42')
  })

  test('honors xterm isWrapped even when rejoinWrapped is false (plain shell)', () => {
    const lines = [
      { text: 'https://example.com/very/long/path/that/', isWrapped: false },
      { text: 'wraps-in-shell', isWrapped: true },
    ]
    const raw = 'https://example.com/very/long/path/that/wraps-in-shell'
    const terminal = makeTerminal(lines, 40, { start: { x: 0, y: 0 }, end: { x: 14, y: 1 } }, raw, 'normal')
    expect(extractTerminalSelectionText(terminal, { rejoinWrapped: false }))
      .toBe('https://example.com/very/long/path/that/wraps-in-shell')
  })

  test('preserves single-line selection verbatim', () => {
    const lines = ['  hello world']
    const terminal = makeTerminal(lines, 40, { start: { x: 2, y: 0 }, end: { x: 7, y: 0 } }, 'hello')
    expect(extractTerminalSelectionText(terminal, { rejoinWrapped: true })).toBe('hello')
  })

  test('preserves rectangular column selection verbatim', () => {
    const lines = [
      '  col1   col2',
      '  val1   val2',
    ]
    // Column selection slices [2, 6) on BOTH rows, whereas stream selection would include "   col2" on row 0
    const raw = 'col1\nval1'
    const terminal = makeTerminal(lines, 40, { start: { x: 2, y: 0 }, end: { x: 6, y: 1 } }, raw)
    expect(extractTerminalSelectionText(terminal, { rejoinWrapped: true })).toBe('col1\nval1')
  })
})
