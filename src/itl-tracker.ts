/**
 * Tracks chunk arrival timestamps during streaming to compute ITL (Inter-Token Latency).
 *
 * ITL = time between consecutive `message.part.delta` events for text/reasoning chunks.
 * While TPOT is a turn-level average, ITL captures micro-fluctuations: a turn with
 * stable 50ms/tok looks very different from one that alternates 10ms/200ms chunks.
 *
 * Stores pre-computed P50/P90 to the timeline JSONL (raw samples are discarded).
 * Internal buffer capped at 500 timestamps to bound memory in long generations.
 */
export type ItlQuantiles = {
  p50: number
  p90: number
  /** Number of inter-chunk intervals used (sample count). */
  count: number
}

export type ItlTracker = {
  /** Record a chunk arrival for the given message. Optional timestamp for testing. */
  trackChunk: (messageId: string, timestampMs?: number) => void
  /** Get P50/P90 inter-chunk intervals (ms) for a completed message, or undefined. */
  getQuantiles: (messageId: string) => ItlQuantiles | undefined
  /** Freeze computed quantiles, drop raw samples, and mark evictable ahead of active turns. */
  markComplete: (messageId: string) => void
  /** Remove all tracking state for a single message. */
  delete: (messageId: string) => void
  /** Clear all per-message state (on dispose or manual reset). */
  reset: () => void
}

type ItlEntry =
  | { kind: "active"; samples: number[] }
  | { kind: "done"; quantiles: ItlQuantiles | undefined }

const MAX_SAMPLES = 500
const MAX_TRACKED_MESSAGES = 200

function quantile(sorted: number[], k: number): number {
  const idx = Math.max(0, Math.ceil(sorted.length * k) - 1)
  return sorted[idx]
}

function computeQuantiles(samples: number[]): ItlQuantiles | undefined {
  if (samples.length < 2) return undefined
  const deltas: number[] = []
  for (let i = 1; i < samples.length; i++) {
    const dt = samples[i] - samples[i - 1]
    if (dt > 0) deltas.push(dt)
  }
  if (deltas.length === 0) return undefined
  deltas.sort((a, b) => a - b)
  return {
    p50: quantile(deltas, 0.5),
    p90: quantile(deltas, 0.9),
    count: deltas.length,
  }
}

export function createItlTracker(): ItlTracker {
  const entries = new Map<string, ItlEntry>()

  function evictOne(): void {
    for (const [id, entry] of entries) {
      if (entry.kind === "done") {
        entries.delete(id)
        return
      }
    }
    const oldest = entries.keys().next().value
    if (oldest !== undefined) entries.delete(oldest)
  }

  function trackChunk(messageId: string, timestampMs?: number): void {
    const existing = entries.get(messageId)
    if (existing?.kind === "done") return
    let entry: { kind: "active"; samples: number[] }
    if (existing) {
      entry = existing
      // Refresh LRU position so slow active turns survive newer traffic.
      entries.delete(messageId)
      entries.set(messageId, entry)
    } else {
      entry = { kind: "active", samples: [] }
      entries.set(messageId, entry)
      while (entries.size > MAX_TRACKED_MESSAGES) evictOne()
    }
    if (entry.samples.length >= MAX_SAMPLES) return
    entry.samples.push(timestampMs ?? Date.now())
  }

  function getQuantiles(messageId: string): ItlQuantiles | undefined {
    const entry = entries.get(messageId)
    if (!entry) return undefined
    return entry.kind === "done" ? entry.quantiles : computeQuantiles(entry.samples)
  }

  function markComplete(messageId: string): void {
    const entry = entries.get(messageId)
    if (!entry || entry.kind === "done") return
    const done: ItlEntry = { kind: "done", quantiles: computeQuantiles(entry.samples) }
    entries.delete(messageId)
    entries.set(messageId, done)
  }

  function remove(messageId: string): void {
    entries.delete(messageId)
  }

  function reset(): void {
    entries.clear()
  }

  return { trackChunk, getQuantiles, markComplete, delete: remove, reset }
}
