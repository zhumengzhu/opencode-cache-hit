import type { LlmCallRecord } from "./types.ts"

export type DedupeCandidate = {
  messageKey?: string
  recordedAt?: string
  isComplete?: boolean
}

export type MergeRecordStatus = "inserted" | "updated" | "ignored"

/**
 * Merge one parsed record into `records`/`indexByKey`, collapsing duplicate `messageKey`
 * entries to the newest `recordedAt` while always preferring a complete record over an
 * incomplete one regardless of arrival order.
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
      // Same message logged repeatedly (mid-stream flushes or concurrent writers):
      // complete records always beat incomplete ones; when completeness matches, keep
      // the newest by parsed recordedAt (strings carry local offsets and rotation
      // backups sort oldest last).
      const prev = records[prevIdx]
      const prevComplete = Boolean(prev.isComplete)
      const nextComplete = Boolean(parsed.isComplete)
      if (prevComplete && !nextComplete) return "ignored"
      if (prevComplete === nextComplete) {
        const at = Date.parse(typeof parsed.recordedAt === "string" ? parsed.recordedAt : "") || 0
        const prevAt = Date.parse(typeof prev.recordedAt === "string" ? prev.recordedAt : "") || 0
        if (at < prevAt) return "ignored"
      }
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

export type CompletedRecordDeduper = {
  /** Return `true` if an identical snapshot for `rec.messageKey` is already recorded. */
  isDuplicate: (rec: LlmCallRecord) => boolean
  /** Record a successfully appended completed snapshot in a fixed-capacity FIFO map. */
  remember: (rec: LlmCallRecord) => void
  clear: () => void
  readonly size: number
}

export function createCompletedRecordDeduper(maxEntries: number): CompletedRecordDeduper {
  const fingerprints = new Map<string, string>()
  return {
    isDuplicate: (rec) => {
      const key = rec.messageKey
      if (!key || maxEntries <= 0) return false
      return fingerprints.get(key) === completeRecordFingerprint(rec)
    },
    remember: (rec) => {
      const key = rec.messageKey
      if (!key || maxEntries <= 0) return
      const fp = completeRecordFingerprint(rec)
      if (!fingerprints.has(key) && fingerprints.size >= maxEntries) {
        const oldest = fingerprints.keys().next().value
        if (oldest !== undefined) fingerprints.delete(oldest)
      }
      fingerprints.set(key, fp)
    },
    clear: () => fingerprints.clear(),
    get size() {
      return fingerprints.size
    },
  }
}
