/** Tracks first streaming part timestamp per message for TTFT (UI + timeline). */

export const STREAM_PART_TYPES = new Set(["text", "reasoning", "tool"])

type FirstPartSource = "sdk" | "tui"

type FirstPartEntry = {
  time: number
  source?: FirstPartSource
}

export type FirstPartTimeTracker = {
  handlePart: (
    messageID: string,
    partType: string,
    startTime: number,
    source?: FirstPartSource,
  ) => boolean
  /** Seed a known first-part timestamp (e.g. from disk rehydration) without forcing a synthetic part type or unknown source. */
  seed: (messageID: string, startTime: number, source?: FirstPartSource) => boolean
  getSource: (messageID: string) => FirstPartSource | undefined
  /** Live read-only view of messageID -> first-part timestamp (ms), backed by the tracker's single Map. */
  get: () => ReadonlyMap<string, number>
  dispose: () => void
}

/**
 * Global FIFO cap across all visited sessions over the plugin's lifetime.
 *
 * Retained across main-session switches (not partitioned per session, because
 * `part` / `delta` events only carry `messageID`) so switching A -> B -> A keeps
 * TTFT and generation-speed denominators intact. Once an entry is evicted,
 * `get().get(id)` / `getSource(id)` return `undefined`, `generationDurationMs`
 * falls back to `completed - created` (folding TTFT into the speed denominator),
 * and sidebar TTFT renders `"—"`.
 */
const DEFAULT_MAX_ENTRIES = 500

export function createFirstPartTimeTracker(opts?: { maxEntries?: number }): FirstPartTimeTracker {
  let disposed = false
  const maxEntries = opts?.maxEntries ?? DEFAULT_MAX_ENTRIES
  const entries = new Map<string, FirstPartEntry>()

  function* mapEntries<T>(pick: (key: string, entry: FirstPartEntry) => T): MapIterator<T> {
    for (const [key, entry] of entries) yield pick(key, entry)
    return undefined
  }

  const timeView: ReadonlyMap<string, number> = {
    get size() {
      return entries.size
    },
    has: (messageID) => entries.has(messageID),
    get: (messageID) => entries.get(messageID)?.time,
    forEach: (cb, thisArg) => {
      entries.forEach((entry, key) => cb.call(thisArg, entry.time, key, timeView))
    },
    entries: () => mapEntries((key, entry) => [key, entry.time]),
    keys: () => entries.keys(),
    values: () => mapEntries((_key, entry) => entry.time),
    [Symbol.iterator]: () => timeView.entries(),
  }

  const evictIfNeeded = () => {
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value
      if (oldest === undefined) return
      entries.delete(oldest)
    }
  }

  const seed = (
    messageID: string,
    startTime: number,
    source?: FirstPartSource,
  ): boolean => {
    if (disposed || !messageID || !Number.isFinite(startTime)) return false

    const existing = entries.get(messageID)
    if (existing) {
      if (existing.source === "tui" && source === "sdk") {
        entries.set(messageID, { time: startTime, source })
        return true
      }
      return false
    }

    entries.set(messageID, { time: startTime, source })
    evictIfNeeded()
    return true
  }

  const handlePart = (
    messageID: string,
    partType: string,
    startTime: number,
    source: FirstPartSource = "sdk",
  ): boolean => {
    if (!STREAM_PART_TYPES.has(partType)) return false
    return seed(messageID, startTime, source)
  }

  return {
    handlePart,
    seed,
    getSource: (messageID) => entries.get(messageID)?.source,
    get: () => timeView,
    dispose: () => {
      disposed = true
      entries.clear()
    },
  }
}

/** Earliest stream part start from api.state.part() when part events were missed. */
export function earliestPartStart(
  parts: ReadonlyArray<{ type: string; time?: { start?: number } }> | undefined,
  created: number,
): number | undefined {
  if (!parts?.length) return undefined
  let earliest: number | undefined
  for (const p of parts) {
    if (!STREAM_PART_TYPES.has(p.type)) continue
    const start = p.time?.start
    if (typeof start !== "number" || start <= created) continue
    if (earliest === undefined || start < earliest) earliest = start
  }
  return earliest
}
