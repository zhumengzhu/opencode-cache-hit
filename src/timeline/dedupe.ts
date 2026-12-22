import type { LlmCallRecord } from "./types.ts"

export type DedupeCandidate = {
  messageKey?: string
  recordedAt?: string
  isComplete?: boolean
}

export type MergeRecordStatus = "inserted" | "updated" | "ignored"

/**
 * Merge one parsed record into `records`/`indexByKey`, collapsing duplicate `messageKey`
 * entries to the newest `recordedAt` while never letting an incomplete record replace a
 * complete one.
 */
export function mergeRecordInto<T extends DedupeCandidate>(
  records: T[],
  indexByKey: Map<string, number>,
  parsed: T,
): MergeRecordStatus {
  const key = typeof parsed.messageKey === "string" ? parsed.messageKey : ""
  if (key) {
    const prevIdx = indexByKey.get(key)
    if (prevIdx !== undefined) {
      // Same message logged repeatedly (mid-stream flushes or concurrent writers): keep the
      // newest by recordedAt — parsed, since the strings carry local offsets and paths sort
      // oldest rotation backups last — but never let an incomplete one replace a complete one.
      const prev = records[prevIdx]
      if (prev.isComplete && !parsed.isComplete) return "ignored"
      const at = Date.parse(typeof parsed.recordedAt === "string" ? parsed.recordedAt : "") || 0
      const prevAt = Date.parse(typeof prev.recordedAt === "string" ? prev.recordedAt : "") || 0
      if (at < prevAt) return "ignored"
      records[prevIdx] = parsed
      return "updated"
    }
    indexByKey.set(key, records.length)
  }
  records.push(parsed)
  return "inserted"
}

/** Content fingerprint of a completed record excluding `recordedAt`. */
export function completeRecordFingerprint(rec: LlmCallRecord): string {
  const { recordedAt: _recordedAt, ...content } = rec
  return JSON.stringify(content)
}

export type BoundedFifoMap<K, V> = {
  get: (key: K) => V | undefined
  set: (key: K, value: V) => void
  clear: () => void
  readonly size: number
}

/** Fixed-capacity FIFO map; updating an existing key preserves capacity without evicting. */
export function createBoundedFifoMap<K, V>(maxEntries: number): BoundedFifoMap<K, V> {
  const map = new Map<K, V>()
  return {
    get: (key) => map.get(key),
    set: (key, value) => {
      if (maxEntries <= 0) return
      if (!map.has(key) && map.size >= maxEntries) {
        const oldest = map.keys().next().value
        if (oldest !== undefined) map.delete(oldest)
      }
      map.set(key, value)
    },
    clear: () => map.clear(),
    get size() {
      return map.size
    },
  }
}
