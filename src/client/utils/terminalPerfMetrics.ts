/**
 * Lightweight, zero-React-rerender store for active xterm.js rendering and write
 * queue metrics. Updated on the terminal write hot-path using cheap numeric writes
 * and sampled only when the diagnostics panel is open.
 */

export type TerminalRendererKind = 'webgl' | 'dom' | 'unknown'

export interface TerminalPerfSnapshot {
  renderer: TerminalRendererKind
  cols: number | null
  rows: number | null
  pendingWrites: number
  lastWriteLatencyMs: number
  maxWriteLatencyMs30s: number
  rxBytesPerSec: number
}

const RATE_WINDOW_S = 3
const LATENCY_WINDOW_MS = 30_000

interface RateBucket {
  sec: number
  bytes: number
}

interface LatencySample {
  at: number
  ms: number
}

let rendererKind: TerminalRendererKind = 'unknown'
let termCols: number | null = null
let termRows: number | null = null
let pendingWriteCount = 0
let lastWriteMs = 0
const rateBuckets: RateBucket[] = Array.from({ length: RATE_WINDOW_S }, () => ({ sec: -1, bytes: 0 }))
const latencySamples: LatencySample[] = []

export function recordTerminalRenderer(kind: TerminalRendererKind): void {
  rendererKind = kind
}

export function recordTerminalDimensions(cols: number | null, rows: number | null): void {
  termCols = cols
  termRows = rows
}

export function recordTerminalWriteComplete(
  byteLength: number,
  latencyMs: number,
  remainingQueueLength: number,
  now = performance.now(),
): void {
  const safeLatency = Math.max(0, Math.round(latencyMs))
  lastWriteMs = safeLatency
  pendingWriteCount = Math.max(0, remainingQueueLength)

  const sec = Math.floor(now / 1000)
  const slot = rateBuckets[sec % RATE_WINDOW_S]!
  if (slot.sec !== sec) {
    slot.sec = sec
    slot.bytes = 0
  }
  slot.bytes += Math.max(0, byteLength)

  if (safeLatency > 0) {
    latencySamples.push({ at: now, ms: safeLatency })
    const cutoff = now - LATENCY_WINDOW_MS
    while (latencySamples.length > 0 && latencySamples[0]!.at < cutoff) {
      latencySamples.shift()
    }
  }
}

export function resetTerminalPerfMetrics(): void {
  rendererKind = 'unknown'
  termCols = null
  termRows = null
  pendingWriteCount = 0
  lastWriteMs = 0
  for (const bucket of rateBuckets) {
    bucket.sec = -1
    bucket.bytes = 0
  }
  latencySamples.length = 0
}

export function getTerminalPerfSnapshot(now = performance.now()): TerminalPerfSnapshot {
  const currentSec = Math.floor(now / 1000)
  const minSec = currentSec - RATE_WINDOW_S + 1
  let totalBytes = 0
  for (const slot of rateBuckets) {
    if (slot.sec >= minSec && slot.sec <= currentSec) {
      totalBytes += slot.bytes
    }
  }

  const cutoff = now - LATENCY_WINDOW_MS
  let maxLatency = 0
  for (const sample of latencySamples) {
    if (sample.at >= cutoff && sample.ms > maxLatency) {
      maxLatency = sample.ms
    }
  }

  return {
    renderer: rendererKind,
    cols: termCols,
    rows: termRows,
    pendingWrites: pendingWriteCount,
    lastWriteLatencyMs: lastWriteMs,
    maxWriteLatencyMs30s: maxLatency,
    rxBytesPerSec: Math.round(totalBytes / RATE_WINDOW_S),
  }
}
