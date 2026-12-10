import { useEffect, useState } from 'react'
import { getTerminalPerfSnapshot, type TerminalPerfSnapshot } from './terminalPerfMetrics'

export interface BrowserPerfSnapshot {
  fps: number | null
  maxFrameGapMs: number | null
  longTaskCount30s: number
  maxLongTaskMs30s: number
  lastLongTaskAgeMs: number | null
  jsHeapUsedBytes: number | null
  jsHeapLimitBytes: number | null
  terminal: TerminalPerfSnapshot
}

interface LongTaskRecord {
  at: number
  durationMs: number
}

const LONG_TASK_WINDOW_MS = 30_000
const FRAME_GAP_WINDOW_MS = 3_000
const SAMPLE_PUBLISH_MS = 500

const longTaskRing: LongTaskRecord[] = []
let longTaskObserverStarted = false

function pruneLongTasks(now: number): void {
  const cutoff = now - LONG_TASK_WINDOW_MS
  while (longTaskRing.length > 0 && longTaskRing[0]!.at < cutoff) {
    longTaskRing.shift()
  }
}

export function ensureLongTaskObserver(): void {
  if (longTaskObserverStarted) return
  if (typeof PerformanceObserver === 'undefined') return
  const supported = PerformanceObserver.supportedEntryTypes
  if (Array.isArray(supported) && !supported.includes('longtask')) return
  longTaskObserverStarted = true
  try {
    const observer = new PerformanceObserver((list) => {
      const now = performance.now()
      for (const entry of list.getEntries()) {
        if (entry.duration >= 50) {
          longTaskRing.push({ at: now, durationMs: Math.round(entry.duration) })
        }
      }
      pruneLongTasks(now)
    })
    observer.observe({ type: 'longtask', buffered: true })
  } catch {
    // Safari / Firefox / test runtimes without longtask support
  }
}

export function recordSyntheticLongTask(durationMs: number, now = performance.now()): void {
  longTaskRing.push({ at: now, durationMs: Math.round(durationMs) })
  pruneLongTasks(now)
}

export function clearLongTaskHistory(): void {
  longTaskRing.length = 0
}

export function getLongTaskStats(now = performance.now()): {
  longTaskCount30s: number
  maxLongTaskMs30s: number
  lastLongTaskAgeMs: number | null
} {
  pruneLongTasks(now)
  let maxDuration = 0
  let latestAt: number | null = null
  for (const item of longTaskRing) {
    if (item.durationMs > maxDuration) maxDuration = item.durationMs
    if (latestAt === null || item.at > latestAt) latestAt = item.at
  }
  return {
    longTaskCount30s: longTaskRing.length,
    maxLongTaskMs30s: maxDuration,
    lastLongTaskAgeMs: latestAt === null ? null : Math.max(0, Math.round(now - latestAt)),
  }
}

function readJsHeap(): { used: number | null; limit: number | null } {
  const perf = performance as Performance & {
    memory?: { usedJSHeapSize?: number; jsHeapSizeLimit?: number }
  }
  const mem = perf.memory
  if (!mem || typeof mem.usedJSHeapSize !== 'number') {
    return { used: null, limit: null }
  }
  return {
    used: mem.usedJSHeapSize,
    limit: typeof mem.jsHeapSizeLimit === 'number' ? mem.jsHeapSizeLimit : null,
  }
}

export function snapshotBrowserPerf(
  fps: number | null,
  maxFrameGapMs: number | null,
  now = performance.now(),
): BrowserPerfSnapshot {
  const longTasks = getLongTaskStats(now)
  const heap = readJsHeap()
  return {
    fps,
    maxFrameGapMs,
    ...longTasks,
    jsHeapUsedBytes: heap.used,
    jsHeapLimitBytes: heap.limit,
    terminal: getTerminalPerfSnapshot(now),
  }
}

/**
 * Starts the zero-overhead LongTask observer immediately (so freezes right before
 * opening the panel are preserved), and runs the rAF FPS/frame-gap loop ONLY while
 * `active` is true (i.e., while the ConnectionMenu popover is open).
 */
export function useBrowserPerf(active: boolean): BrowserPerfSnapshot {
  const [snapshot, setSnapshot] = useState<BrowserPerfSnapshot>(() => snapshotBrowserPerf(null, null))

  useEffect(() => {
    ensureLongTaskObserver()
  }, [])

  useEffect(() => {
    if (!active) return
    ensureLongTaskObserver()
    setSnapshot(snapshotBrowserPerf(null, null))

    let cancelled = false
    let rafId: number | null = null
    let lastFrameAt: number | null = null
    let framesSincePublish = 0
    let publishWindowStart = performance.now()
    const recentGaps: Array<{ at: number; gapMs: number }> = []

    const hasRaf = typeof requestAnimationFrame === 'function' && typeof cancelAnimationFrame === 'function'

    const onFrame = (now: number) => {
      if (cancelled) return
      framesSincePublish += 1
      if (lastFrameAt !== null) {
        const gapMs = Math.max(0, Math.round(now - lastFrameAt))
        recentGaps.push({ at: now, gapMs })
        const cutoff = now - FRAME_GAP_WINDOW_MS
        while (recentGaps.length > 0 && recentGaps[0]!.at < cutoff) {
          recentGaps.shift()
        }
      }
      lastFrameAt = now

      const elapsed = now - publishWindowStart
      if (elapsed >= SAMPLE_PUBLISH_MS) {
        const fps = Math.round((framesSincePublish * 1000) / elapsed)
        let maxGap = 0
        for (const entry of recentGaps) {
          if (entry.gapMs > maxGap) maxGap = entry.gapMs
        }
        setSnapshot(snapshotBrowserPerf(fps, recentGaps.length > 0 ? maxGap : null, now))
        framesSincePublish = 0
        publishWindowStart = now
      }
      rafId = requestAnimationFrame(onFrame)
    }

    if (hasRaf) {
      rafId = requestAnimationFrame(onFrame)
    }
    const fallbackTimer = setInterval(() => {
      if (cancelled) return
      if (!hasRaf) {
        setSnapshot(snapshotBrowserPerf(null, null))
      }
    }, 1000)

    return () => {
      cancelled = true
      if (rafId !== null && hasRaf) {
        cancelAnimationFrame(rafId)
      }
      clearInterval(fallbackTimer)
    }
  }, [active])

  return snapshot
}
