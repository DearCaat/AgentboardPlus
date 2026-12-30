/**
 * terminalSelection - cleans multi-line xterm.js mouse / keyboard selections
 * using the same soft-wrap rejoin and common-indent stripping pipeline as the
 * frozen "Select text" snapshot layer.
 *
 * Note: xterm.js 6.0's `getSelectionPosition()` returns 0-based buffer cell
 * coordinates (`start.x` inclusive, `end.x` exclusive, `start.y` and `end.y`
 * inclusive). Cell columns are mapped to JS string offsets via each line's own
 * `translateToString(false, 0, col).length` so 2-cell CJK/emoji characters
 * never skew slice indices.
 */

import { findWrappedRows, type RowJoin } from './snapshotRejoin'
import { selectedSnapshotText } from './snapshotText'

export interface TerminalSelectionSource {
  cols: number
  rows: number
  getSelection(): string
  getSelectionPosition?(): {
    start: { x: number; y: number }
    end: { x: number; y: number }
  } | undefined
  buffer?: {
    active?: {
      type?: string
      viewportY?: number
      length: number
      getLine(y: number): {
        isWrapped: boolean
        translateToString(trimRight?: boolean, startColumn?: number, endColumn?: number): string
      } | undefined
    }
  }
}

export function extractTerminalSelectionText(
  terminal: TerminalSelectionSource,
  options: { rejoinWrapped: boolean; preserveRaw?: boolean },
): string {
  const raw = terminal.getSelection()
  if (!raw || options.preserveRaw) return raw

  const pos = terminal.getSelectionPosition?.()
  const buffer = terminal.buffer?.active
  if (!pos || !buffer || buffer.length === 0) return raw

  const ordered =
    pos.start.y < pos.end.y || (pos.start.y === pos.end.y && pos.start.x <= pos.end.x)
  const from = ordered ? pos.start : pos.end
  const to = ordered ? pos.end : pos.start

  // Single-line selection: keep exact user-selected slice verbatim.
  if (from.y === to.y) return raw
  if (from.y < 0 || to.y >= buffer.length) return raw

  const firstBufLine = buffer.getLine(from.y)
  const lastBufLine = buffer.getLine(to.y)
  if (!firstBufLine || !lastBufLine) return raw

  // Detect rectangular column selection (Alt+drag): stream selection always
  // takes the first line through its trimmed right edge, whereas column select
  // slices the first line at `to.x`.
  const rawLines = raw.split(/\r?\n/)
  const expectedStreamFirst = firstBufLine.translateToString(true, from.x)
  if (
    rawLines.length === to.y - from.y + 1 &&
    rawLines[0] !== expectedStreamFirst
  ) {
    return raw
  }

  // Include the full visible viewport around the selection so inferWrapWidth
  // measures the pane's true wrap width from all ordinary lines on screen.
  const viewportStart = Math.max(0, buffer.viewportY ?? 0)
  const viewportEnd = Math.min(buffer.length, viewportStart + Math.max(1, terminal.rows))
  const windowStart = Math.min(from.y, viewportStart)
  const windowEnd = Math.max(to.y + 1, viewportEnd)

  const lines: string[] = []
  const wrappedFromPrev: boolean[] = []
  for (let y = windowStart; y < windowEnd; y++) {
    const line = buffer.getLine(y)
    lines.push(line ? line.translateToString(true) : '')
    wrappedFromPrev.push(Boolean(line?.isWrapped))
  }

  const firstIdx = from.y - windowStart
  const lastIdx = to.y - windowStart
  const startCol = Math.min(
    firstBufLine.translateToString(false, 0, from.x).length,
    lines[firstIdx].length,
  )
  const endCol = Math.min(
    lastBufLine.translateToString(false, 0, to.x).length,
    lines[lastIdx].length,
  )

  const joins: RowJoin[] = options.rejoinWrapped
    ? findWrappedRows(lines, terminal.cols)
    : Array.from({ length: Math.max(0, lines.length - 1) }, (): RowJoin => null)

  for (let i = 0; i + 1 < lines.length; i++) {
    if (wrappedFromPrev[i + 1]) {
      joins[i] = ''
    }
  }

  const cleaned = selectedSnapshotText(
    lines,
    { line: firstIdx, col: startCol },
    { line: lastIdx, col: endCol },
    joins,
  )
  return cleaned || raw
}
