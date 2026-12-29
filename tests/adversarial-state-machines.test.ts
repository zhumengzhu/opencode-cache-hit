import { describe, expect, test } from "bun:test"
import { isValidDayStr, isValidRecord } from "../scripts/timeline-dashboard.ts"
import { createFirstPartTimeTracker } from "../src/first-part-time.ts"
import { DEFAULT_TIMELINE } from "../src/plugin-config.ts"
import {
  previewStickyHistory,
  reconcileStickyHistory,
  recordLiveStickyMessage,
  type StickyHistoryStore,
} from "../src/session-messages.ts"
import { createTimelineCollector } from "../src/timeline/collector.ts"
import { mergeRecordInto, type DedupeCandidate } from "../src/timeline/dedupe.ts"
import type { LlmCallRecord } from "../src/timeline/types.ts"
import { createToolTimingTracker } from "../src/tool-timing.ts"
import type { AssistantMessage } from "../src/types.ts"

function baseRecord(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 1,
    recordedAt: "2026-06-15T10:00:00.000Z",
    sessionId: "ses_1",
    rootSessionId: "ses_1",
    scope: "main",
    messageKey: "ses_1:msg_1",
    modelId: "claude-sonnet-4-5",
    created: "2026-06-15T10:00:00.000Z",
    isComplete: true,
    input: 100,
    output: 50,
    reasoning: 0,
    cacheRead: 200,
    cacheWrite: 0,
    cost: 0.01,
    hitPercent: 66.7,
    skippedForHit: false,
    ...over,
  }
}

function makeAssistantMessage(over: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    id: "msg_1",
    role: "assistant",
    modelID: "claude-sonnet-4-5",
    providerID: "anthropic",
    cost: 0.05,
    time: { created: 1_700_000_000_000, completed: 1_700_000_002_000 },
    tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 200, write: 0 } },
    ...over,
  }
}

describe("adversarial matrix: date & record validation", () => {
  const invalidDayStrings = [
    "",
    "zzzz",
    "__proto__",
    "constructor",
    "prototype",
    "2026-00-10",
    "2026-13-01",
    "2026-02-29", // 2026 is not a leap year
    "2026-02-31",
    "2026-04-31",
    "2026-6-1",
    "2026-06-01 ",
    " 2026-06-01",
  ]

  test("isValidDayStr rejects all malformed/impossible calendar dates and accepts leap day", () => {
    for (const s of invalidDayStrings) {
      expect(isValidDayStr(s)).toBe(false)
    }
    expect(isValidDayStr("2024-02-29")).toBe(true)
    expect(isValidDayStr("2026-12-31")).toBe(true)
  })

  test("isValidRecord rejects malformed created dates and invalid contextTokens", () => {
    const badCreated = [
      "",
      "zzzz",
      "__proto__",
      "constructor",
      "2026-02-31T00:00:00Z",
      "2026-06-15 10:00:00",
      "2026-06-15 ",
      "NaN",
    ]
    for (const created of badCreated) {
      expect(isValidRecord(baseRecord({ created }))).toBe(false)
    }

    const badContextTokens = [0, -1, -100, Number.NaN, Number.POSITIVE_INFINITY, "200000", null]
    for (const contextTokens of badContextTokens) {
      expect(isValidRecord(baseRecord({ contextTokens }))).toBe(false)
    }

    expect(isValidRecord(baseRecord())).toBe(true)
    expect(isValidRecord(baseRecord({ contextTokens: 120_000 }))).toBe(true)
  })
})

describe("adversarial matrix: mergeRecordInto", () => {
  type Row = DedupeCandidate & { tag: string }

  test("complete record beats incomplete regardless of arrival order or newer incomplete timestamp", () => {
    const rows: Row[] = []
    const idx = new Map<string, number>()

    expect(
      mergeRecordInto(rows, idx, {
        messageKey: "ses:m1",
        isComplete: false,
        recordedAt: "2026-06-15T10:05:00.000Z",
        tag: "incomplete-newer",
      }),
    ).toBe("inserted")

    expect(
      mergeRecordInto(rows, idx, {
        messageKey: "ses:m1",
        isComplete: true,
        recordedAt: "2026-06-15T10:00:00.000Z",
        tag: "complete-older",
      }),
    ).toBe("updated")

    expect(rows).toHaveLength(1)
    expect(rows[0]!.tag).toBe("complete-older")

    // Later incomplete arriving after complete must be ignored
    expect(
      mergeRecordInto(rows, idx, {
        messageKey: "ses:m1",
        isComplete: false,
        recordedAt: "2026-06-15T10:10:00.000Z",
        tag: "incomplete-latest",
      }),
    ).toBe("ignored")
    expect(rows[0]!.tag).toBe("complete-older")
  })

  test("handles prototype-property messageKeys safely without polluting Object.prototype", () => {
    const rows: Row[] = []
    const idx = new Map<string, number>()
    for (const key of ["__proto__", "constructor", "toString", "valueOf"]) {
      expect(
        mergeRecordInto(rows, idx, {
          messageKey: key,
          isComplete: true,
          recordedAt: "2026-06-15T10:00:00.000Z",
          tag: key,
        }),
      ).toBe("inserted")
    }
    expect(rows).toHaveLength(4)
    expect(({} as Record<string, unknown>).tag).toBeUndefined()
  })
})

describe("adversarial matrix: sticky history & zero-billing contextTokens", () => {
  test("preserves valid positive contextTokens on zero-billing ACP turn while rejecting 0/negative/NaN", () => {
    const store: StickyHistoryStore = new Map()
    const validZeroBilling = makeAssistantMessage({
      id: "m_valid",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      contextTokens: 250_000,
    })
    recordLiveStickyMessage(store, "ses_1", validZeroBilling)

    const makeEmptyServerRow = (id: string) =>
      makeAssistantMessage({
        id,
        cost: 0,
        tokens: undefined,
        contextTokens: undefined,
        time: { created: 1_700_000_000_000, completed: 1_700_000_002_001 },
      })

    const emptyServerRow = makeEmptyServerRow("m_valid")

    const preview = previewStickyHistory(store, "ses_1", [emptyServerRow])
    expect(preview[0]?.contextTokens).toBe(250_000)

    const reconciled = reconcileStickyHistory(store, "ses_1", [emptyServerRow], true)
    expect(reconciled[0]?.contextTokens).toBe(250_000)

    for (const badCtx of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
      const badStore: StickyHistoryStore = new Map()
      recordLiveStickyMessage(
        badStore,
        "ses_bad",
        makeAssistantMessage({
          id: "m_bad",
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          contextTokens: badCtx,
        }),
      )
      const serverRow = makeEmptyServerRow("m_bad")
      expect(previewStickyHistory(badStore, "ses_bad", [serverRow])[0]?.contextTokens).toBeUndefined()
      expect(reconcileStickyHistory(badStore, "ses_bad", [serverRow], true)[0]?.contextTokens).toBeUndefined()
    }
  })
})

describe("adversarial matrix: timeline collector tri-state & async failure races", () => {
  test("tri-state parent chain skips unknown, cycles, self-loops, and >8 hops; normalizes empty string", async () => {
    const written: LlmCallRecord[] = []
    const parents: Record<string, string | null | undefined> = {
      ses_empty_parent: "",
      ses_confirmed_root: null,
      ses_child_1hop: "ses_confirmed_root",
      ses_unknown: undefined,
      ses_missing_mid: "mid_1",
      mid_1: undefined,
      ses_self_loop: "ses_self_loop",
      cyc_a: "cyc_b",
      cyc_b: "cyc_a",
      // 8-hop chain (exact MAX_PARENT_HOPS = 8 boundary, valid child) and 9-hop chain (overflow, skipped)
      h0: "h1",
      h1: "h2",
      h2: "h3",
      h3: "h4",
      h4: "h5",
      h5: "h6",
      h6: "h7",
      h7: "h8",
      h8: "h9",
      h9: null,
    }

    const collector = createTimelineCollector({
      getConfig: () => ({ ...DEFAULT_TIMELINE, enabled: true }),
      getRootSessionId: () => "ses_active",
      getChildIds: () => [],
      getParentId: (id) => parents[id],
      firstPartTime: createFirstPartTimeTracker(),
      toolTiming: createToolTimingTracker(),
      append: async (_path, rec) => {
        written.push(rec)
      },
    })

    for (const sid of [
      "ses_empty_parent",
      "ses_confirmed_root",
      "ses_child_1hop",
      "h1",
      "ses_unknown",
      "ses_missing_mid",
      "ses_self_loop",
      "cyc_a",
      "h0",
    ]) {
      collector.handleMessage(sid, makeAssistantMessage({ id: `m_${sid}` }))
    }
    await Promise.resolve()

    expect(written.map((r) => [r.sessionId, r.scope, r.rootSessionId])).toEqual([
      ["ses_empty_parent", "main", "ses_empty_parent"],
      ["ses_confirmed_root", "main", "ses_confirmed_root"],
      ["ses_child_1hop", "child", "ses_confirmed_root"],
      ["h1", "child", "h9"],
    ])
  })

  test("overlapping async append failures never poison deduper for later redeliveries", async () => {
    const pending: Array<{ rec: LlmCallRecord; resolve: () => void; reject: (e: Error) => void }> = []
    const persisted: LlmCallRecord[] = []

    const collector = createTimelineCollector({
      getConfig: () => ({ ...DEFAULT_TIMELINE, enabled: true }),
      getRootSessionId: () => "ses_1",
      getChildIds: () => [],
      firstPartTime: createFirstPartTimeTracker(),
      toolTiming: createToolTimingTracker(),
      append: (_path, rec) =>
        new Promise<void>((resolve, reject) => {
          pending.push({
            rec,
            resolve: () => {
              persisted.push(rec)
              resolve()
            },
            reject,
          })
        }),
    })

    const snapA = makeAssistantMessage({ id: "m1", cost: 0.1 })
    const snapB = makeAssistantMessage({ id: "m1", cost: 0.2 })

    collector.handleMessage("ses_1", snapA)
    collector.handleMessage("ses_1", snapB)
    expect(pending).toHaveLength(2)

    // Both A and B fail
    pending[0]!.reject(new Error("disk full"))
    pending[1]!.reject(new Error("disk full"))
    await Promise.resolve()
    await Promise.resolve()

    // Redelivery of A must NOT be suppressed
    collector.handleMessage("ses_1", snapA)
    expect(pending).toHaveLength(3)
    pending[2]!.resolve()
    await Promise.resolve()

    expect(persisted).toHaveLength(1)
    expect(persisted[0]!.cost).toBe(0.1)
  })
})
