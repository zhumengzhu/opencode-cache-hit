export type DedupeCandidate = {
  messageKey?: string
  recordedAt?: string
  isComplete?: boolean
}

/**
 * Append `rec` into `records`, collapsing duplicate `messageKey` entries to the newest
 * `recordedAt` while never letting an incomplete record replace a complete one.
 */
export function pushDedupedRecord<T extends DedupeCandidate>(
  records: T[],
  indexByKey: Map<string, number>,
  rec: T,
): void {
  const key = typeof rec.messageKey === "string" ? rec.messageKey : ""
  if (key) {
    const prevIdx = indexByKey.get(key)
    if (prevIdx !== undefined) {
      // Same message logged repeatedly (concurrent writers or mid-stream flushes): keep the
      // newest by recordedAt, but never let an incomplete record replace a complete one.
      const prev = records[prevIdx]
      if (prev.isComplete && !rec.isComplete) return
      const at = Date.parse(typeof rec.recordedAt === "string" ? rec.recordedAt : "") || 0
      const prevAt = Date.parse(typeof prev.recordedAt === "string" ? prev.recordedAt : "") || 0
      if (at < prevAt) return
      records[prevIdx] = rec
      return
    }
    indexByKey.set(key, records.length)
  }
  records.push(rec)
}
