import { describe, expect, test } from "bun:test"
import {
  completeRecordFingerprint,
  createCompletedRecordDeduper,
  mergeRecordInto,
  type DedupeCandidate,
} from "../src/timeline/dedupe.ts"
import type { LlmCallRecord } from "../src/timeline/types.ts"

type Row = DedupeCandidate & { value: number }

function makeRecord(overrides: Partial<LlmCallRecord> = {}): LlmCallRecord {
  return {
    schema: 1,
    producer: "opencode/1.2.0",
    recordedAt: "2026-12-22T10:00:00.000-08:00",
    sessionId: "ses_1",
    rootSessionId: "ses_1",
    scope: "main",
    messageKey: "ses_1:msg_1",
    modelId: "claude-sonnet-4",
    providerId: "anthropic",
    created: "2026-12-22T09:59:58.000-08:00",
    completedAt: "2026-12-22T10:00:00.000-08:00",
    durationMs: 2000,
    isComplete: true,
    input: 100,
    output: 50,
    reasoning: 0,
    cacheRead: 900,
    cacheWrite: 0,
    cost: 0.01,
    hitPercent: 90,
    skippedForHit: false,
    skippedForMetrics: false,
    ...overrides,
  }
}

describe("mergeRecordInto", () => {
  test("returns inserted, updated, and ignored statuses per dedupe policy", () => {
    const records: Row[] = []
    const indexByKey = new Map<string, number>()

    expect(
      mergeRecordInto(records, indexByKey, {
        messageKey: "s:m1",
        recordedAt: "2026-12-22T10:00:01.000-08:00",
        isComplete: false,
        value: 1,
      }),
    ).toBe("inserted")

    // Newer complete replaces incomplete
    expect(
      mergeRecordInto(records, indexByKey, {
        messageKey: "s:m1",
        recordedAt: "2026-12-22T10:00:02.000-08:00",
        isComplete: true,
        value: 2,
      }),
    ).toBe("updated")

    // Newer incomplete never replaces complete
    expect(
      mergeRecordInto(records, indexByKey, {
        messageKey: "s:m1",
        recordedAt: "2026-12-22T10:00:03.000-08:00",
        isComplete: false,
        value: 3,
      }),
    ).toBe("ignored")

    // Older complete never replaces newer complete
    expect(
      mergeRecordInto(records, indexByKey, {
        messageKey: "s:m1",
        recordedAt: "2026-12-22T10:00:01.500-08:00",
        isComplete: true,
        value: 4,
      }),
    ).toBe("ignored")

    // Newer complete replaces older complete
    expect(
      mergeRecordInto(records, indexByKey, {
        messageKey: "s:m1",
        recordedAt: "2026-12-22T10:00:04.000-08:00",
        isComplete: true,
        value: 5,
      }),
    ).toBe("updated")

    expect(records).toHaveLength(1)
    expect(records[0].value).toBe(5)
  })

  test("complete record beats incomplete record even when complete has an earlier recordedAt", () => {
    const records: Row[] = []
    const indexByKey = new Map<string, number>()

    expect(
      mergeRecordInto(records, indexByKey, {
        messageKey: "s:m1",
        recordedAt: "2026-12-22T10:00:05.000-08:00",
        isComplete: false,
        value: 1,
      }),
    ).toBe("inserted")

    expect(
      mergeRecordInto(records, indexByKey, {
        messageKey: "s:m1",
        recordedAt: "2026-12-22T10:00:01.000-08:00",
        isComplete: true,
        value: 2,
      }),
    ).toBe("updated")

    expect(records).toHaveLength(1)
    expect(records[0].value).toBe(2)
  })

  test("inserts records without messageKey without indexing", () => {
    const records: Row[] = []
    const indexByKey = new Map<string, number>()
    expect(mergeRecordInto(records, indexByKey, { value: 1 })).toBe("inserted")
    expect(mergeRecordInto(records, indexByKey, { value: 2 })).toBe("inserted")
    expect(records).toHaveLength(2)
    expect(indexByKey.size).toBe(0)
  })
})

describe("completeRecordFingerprint", () => {
  test("ignores recordedAt but changes when content fields change", () => {
    const base = makeRecord()
    const laterRecordedAt = makeRecord({ recordedAt: "2026-12-22T10:05:00.000-08:00" })
    const withTtft = makeRecord({ ttftMs: 420, ttftSource: "sdk" })
    const withCost = makeRecord({ cost: 0.25 })

    expect(completeRecordFingerprint(base)).toBe(completeRecordFingerprint(laterRecordedAt))
    expect(completeRecordFingerprint(base)).not.toBe(completeRecordFingerprint(withTtft))
    expect(completeRecordFingerprint(base)).not.toBe(completeRecordFingerprint(withCost))
  })
})

describe("createCompletedRecordDeduper", () => {
  test("evicts oldest key FIFO, updates existing keys in place, ignores zero capacity, and clears", () => {
    const deduper = createCompletedRecordDeduper(2)
    const a1 = makeRecord({ messageKey: "s:a", cost: 0.01 })
    const a2 = makeRecord({ messageKey: "s:a", cost: 0.02 })
    const b1 = makeRecord({ messageKey: "s:b", cost: 0.01 })
    const c1 = makeRecord({ messageKey: "s:c", cost: 0.01 })

    expect(deduper.isDuplicate(a1)).toBe(false)
    deduper.remember(a1)
    expect(deduper.isDuplicate(a1)).toBe(true)
    expect(deduper.isDuplicate(b1)).toBe(false)
    deduper.remember(b1)
    expect(deduper.size).toBe(2)

    // Updating an existing key keeps capacity without evicting "s:b"
    expect(deduper.isDuplicate(a2)).toBe(false)
    deduper.remember(a2)
    expect(deduper.size).toBe(2)
    expect(deduper.isDuplicate(a1)).toBe(false)
    expect(deduper.isDuplicate(a2)).toBe(true)
    expect(deduper.isDuplicate(b1)).toBe(true)

    // Inserting a third key evicts oldest ("s:a")
    expect(deduper.isDuplicate(c1)).toBe(false)
    deduper.remember(c1)
    expect(deduper.size).toBe(2)
    expect(deduper.isDuplicate(a2)).toBe(false)
    expect(deduper.isDuplicate(b1)).toBe(true)

    deduper.clear()
    expect(deduper.size).toBe(0)
    expect(deduper.isDuplicate(b1)).toBe(false)

    const disabled = createCompletedRecordDeduper(0)
    disabled.remember(a1)
    expect(disabled.size).toBe(0)
    expect(disabled.isDuplicate(a1)).toBe(false)
  })
})
