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

export type CompletedDedupeReceipt = {
  /** Revert this accepted fingerprint if its async append fails (no-op if superseded). */
  rollback: () => void
}

export type CompletedRecordDeduper = {
  /**
   * Track a completed record's content fingerprint in a fixed-capacity FIFO map.
   * Returns `null` when an identical snapshot for `rec.messageKey` is already recorded;
   * otherwise records it and returns a rollback receipt for write failures.
   */
  accept: (rec: LlmCallRecord) => CompletedDedupeReceipt | null
  clear: () => void
  readonly size: number
}

export function createCompletedRecordDeduper(maxEntries: number): CompletedRecordDeduper {
  const fingerprints = new Map<string, string>()
  return {
    accept: (rec) => {
      const key = rec.messageKey
      if (!key || maxEntries <= 0) return { rollback: () => {} }
      const fp = completeRecordFingerprint(rec)
      const prevFp = fingerprints.get(key)
      if (prevFp === fp) return null
      if (prevFp === undefined && fingerprints.size >= maxEntries) {
        const oldest = fingerprints.keys().next().value
        if (oldest !== undefined) fingerprints.delete(oldest)
      }
      fingerprints.set(key, fp)
      return {
        rollback: () => {
          if (fingerprints.get(key) !== fp) return
          if (prevFp === undefined) fingerprints.delete(key)
          else fingerprints.set(key, prevFp)
        },
      }
    },
    clear: () => fingerprints.clear(),
    get size() {
      return fingerprints.size
    },
  }
}
