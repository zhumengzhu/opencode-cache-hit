import { describe, test, expect } from "bun:test"
import {
  emptySessionSnapshot,
  aggregateFromSessionObject,
  aggregateSessionFromMessages,
  cacheHitRatio,
  subAgentHasStats,
  sidebarShouldShow,
  computePerCallHitTrend,
  perMessageHitPercent,
  toSubAgentSummary,
  aggregateSubAgents,
  withModelFallback,
  reconcileMainSessionSnapshot,
  summarizeHistoryUsage,
  isInputOnlyContextStub,
  isCompletedTokenlessReplay,
  contextOccupancy,
  latestContextTokens,
} from "../src/stats.ts"
import type { SubAgentSummary } from "../src/types.ts"

describe("aggregateFromSessionObject", () => {
  test("empty session returns zero snapshot", () => {
    expect(aggregateFromSessionObject({})).toEqual(emptySessionSnapshot())
  })

  test("reads aggregate fields from session object", () => {
    const snap = aggregateFromSessionObject({
      model: { id: "anthropic/claude-sonnet-4-20250514", providerID: "anthropic" },
      cost: 0.123,
      tokens: {
        input: 1000,
        output: 500,
        reasoning: 100,
        cache: { read: 8000, write: 2000 },
      },
    })
    expect(snap.model).toBe("anthropic/claude-sonnet-4-20250514")
    expect(snap.providerID).toBe("anthropic")
    expect(snap.cost).toBe(0.123)
    expect(snap.input).toBe(1000)
    expect(snap.output).toBe(500)
    expect(snap.reasoning).toBe(100)
    expect(snap.cacheRead).toBe(8000)
    expect(snap.cacheWrite).toBe(2000)
  })

  test("handles missing tokens and model", () => {
    const snap = aggregateFromSessionObject({ cost: 0.05 })
    expect(snap.cost).toBe(0.05)
    expect(snap.model).toBe("")
    expect(snap.input).toBe(0)
    expect(snap.cacheRead).toBe(0)
  })
})

describe("aggregateSessionFromMessages", () => {
  test("empty input", () => {
    expect(aggregateSessionFromMessages([])).toEqual(emptySessionSnapshot())
  })

  test("accumulates assistant fields", () => {
    const snap = aggregateSessionFromMessages([
      {
        role: "assistant",
        modelID: "deepseek-v4-flash",
        cost: 0.005,
        tokens: { input: 100, output: 50, cache: { read: 500 } },
      },
    ])
    expect(snap.cost).toBe(0.005)
    expect(snap.cacheRead).toBe(500)
  })

  test("excludes summary and compaction messages from totals", () => {
    const snap = aggregateSessionFromMessages([
      { role: "assistant", summary: true, tokens: { input: 100, output: 10, cache: { read: 90 } }, cost: 1 },
      { role: "assistant", agent: "compaction", tokens: { input: 200, output: 20, cache: { read: 180 } }, cost: 2 },
      { role: "assistant", modelID: "gpt-5.6", tokens: { input: 10, output: 5, cache: { read: 90 } }, cost: 0.1 },
    ])
    expect(snap.input).toBe(10)
    expect(snap.output).toBe(5)
    expect(snap.cacheRead).toBe(90)
    expect(snap.cost).toBe(0.1)
  })
})

describe("reconcileMainSessionSnapshot", () => {
  const messageTotals = {
    ...emptySessionSnapshot(),
    model: "messages-model",
    input: 100,
    output: 20,
    reasoning: 5,
    cacheRead: 900,
    cacheWrite: 10,
    cost: 0.25,
  }

  test("uses complete message totals when the session aggregate is stale in any additive field", () => {
    const staleCost = { ...emptySessionSnapshot(), input: 500, cost: 0 }
    expect(reconcileMainSessionSnapshot(staleCost, messageTotals, []).cost).toBe(0.25)

    const staleReasoning = { ...emptySessionSnapshot(), reasoning: 1, cost: 1 }
    expect(reconcileMainSessionSnapshot(staleReasoning, messageTotals, []).reasoning).toBe(5)

    const staleWrite = { ...emptySessionSnapshot(), cacheWrite: 1, cost: 1 }
    expect(reconcileMainSessionSnapshot(staleWrite, messageTotals, []).cacheWrite).toBe(10)
  })

  test("keeps the base when it dominates even an incomplete message subset", () => {
    const completeBase = {
      ...emptySessionSnapshot(),
      input: 500,
      output: 20,
      reasoning: 5,
      cacheRead: 900,
      cacheWrite: 10,
      cost: 0.25,
    }
    expect(reconcileMainSessionSnapshot(completeBase, messageTotals, [])).toBe(completeBase)
    const staleBase = { ...emptySessionSnapshot(), input: 1 }
    expect(reconcileMainSessionSnapshot(staleBase, messageTotals, [])).toEqual(messageTotals)
  })

  test("uses message totals when session.get has no stats yet", () => {
    expect(reconcileMainSessionSnapshot(emptySessionSnapshot(), messageTotals, [])).toBe(messageTotals)
  })

  test("prefers billing-shaped message totals over a context-only session base with lower output/cache", () => {
    const contextBase = {
      ...emptySessionSnapshot(),
      input: 337_161,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
    }
    const billingMessages = {
      ...emptySessionSnapshot(),
      input: 75_000,
      output: 4_200,
      reasoning: 1_100,
      cacheRead: 1_400_000,
      cacheWrite: 0,
      cost: 0.24,
    }
    expect(reconcileMainSessionSnapshot(contextBase, billingMessages, [])).toBe(billingMessages)
  })

  test("preserves legitimate cost:0 input-only usage before messages load or on free models", () => {
    const freeInputBase = {
      ...emptySessionSnapshot(),
      input: 15_000,
      cost: 0,
    }
    expect(reconcileMainSessionSnapshot(freeInputBase, emptySessionSnapshot(), [])).toBe(freeInputBase)
    expect(
      reconcileMainSessionSnapshot(freeInputBase, emptySessionSnapshot(), [
        { role: "assistant", finish: "abort", time: { created: 1000, completed: 2000 } },
      ]),
    ).toBe(freeInputBase)
    expect(
      reconcileMainSessionSnapshot(
        { ...freeInputBase, cost: 0.1 },
        emptySessionSnapshot(),
        [{ role: "assistant", finish: "stop", time: { created: 1000, completed: 2000 } }],
      ).cost,
    ).toBe(0.1)
  })

  test("rejects input-only cost:0 context stub only when corroborated by completed tokenless replay", () => {
    const stub = { ...emptySessionSnapshot(), input: 261_300, cost: 0 }
    const replay = [{ role: "assistant" as const, finish: "stop", time: { created: 1000, completed: 2000 } }]
    expect(isInputOnlyContextStub(stub, replay)).toBe(true)
    expect(reconcileMainSessionSnapshot(stub, emptySessionSnapshot(), replay)).toEqual(emptySessionSnapshot())
  })

  test("summarizeHistoryUsage distinguishes contextTokens, abort finishes, and tokenless replays", () => {
    const summary = summarizeHistoryUsage([
      { role: "assistant", contextTokens: 240_000, time: { created: 1000, completed: 1500 } },
      { role: "assistant", finish: "error", time: { created: 2000, completed: 2500 } },
      { role: "assistant", finish: "abort", time: { created: 3000, completed: 3500 } },
    ])
    expect(summary).toEqual({
      hasUsage: false,
      hasNonInputUsage: false,
      hasContextTokens: true,
      hasStickyWorthy: true,
      hasCompletedTokenlessReplay: false,
    })
    expect(
      isCompletedTokenlessReplay({ role: "assistant", finish: "abort", time: { created: 1, completed: 2 } }),
    ).toBe(false)
    expect(
      isCompletedTokenlessReplay({ role: "assistant", finish: "stop", time: { created: 1, completed: 2 } }),
    ).toBe(true)
  })
})

describe("contextOccupancy and latestContextTokens", () => {
  test("contextOccupancy includes cache.write and rejects invalid explicit/raw values", () => {
    expect(
      contextOccupancy({
        role: "assistant",
        tokens: { input: 150_000, cache: { read: 40_000, write: 20_000 } },
      }),
    ).toBe(210_000)
    expect(
      contextOccupancy({
        role: "assistant",
        tokens: { input: 150_000, cache: { read: 40_000, write: 20_000 } },
        contextTokens: 0,
      }),
    ).toBe(210_000)
    expect(
      contextOccupancy({
        role: "assistant",
        tokens: { input: 150_000, cache: { read: 40_000, write: 20_000 } },
        contextTokens: -5,
      }),
    ).toBe(210_000)
    expect(
      contextOccupancy({
        role: "assistant",
        tokens: { input: -1, cache: { read: 40_000, write: 0 } },
      }),
    ).toBeUndefined()
    expect(
      contextOccupancy({
        role: "assistant",
        tokens: { input: 100, cache: { read: Number.NaN, write: 0 } },
      }),
    ).toBeUndefined()
  })

  test("prefers explicit contextTokens on the latest ACP multi-step turn", () => {
    const result = latestContextTokens(
      [
        {
          role: "assistant",
          tokens: { input: 5_000, output: 100, cache: { read: 80_000, write: 0 } },
        },
        {
          role: "assistant",
          tokens: { input: 100_000, output: 2_000, cache: { read: 250_000, write: 0 } },
          contextTokens: 90_000,
        },
      ],
      999_999,
    )
    expect(result).toBe(90_000)
  })

  test("falls back to input + cache.read + cache.write on non-ACP turns", () => {
    const result = latestContextTokens(
      [
        {
          role: "assistant",
          tokens: { input: 12_000, output: 500, cache: { read: 48_000, write: 1_000 } },
        },
      ],
      999_999,
    )
    expect(result).toBe(61_000)
  })

  test("skips user, compaction/summary, and zero-usage messages", () => {
    const result = latestContextTokens(
      [
        {
          role: "assistant",
          tokens: { input: 10_000, output: 200, cache: { read: 40_000, write: 0 } },
        },
        {
          role: "assistant",
          summary: true,
          tokens: { input: 200_000, output: 100, cache: { read: 50_000, write: 0 } },
        },
        {
          role: "assistant",
          tokens: { input: 0, output: 0, cache: { read: 0, write: 0 } },
        },
        { role: "user" },
      ],
      999_999,
    )
    expect(result).toBe(50_000)
  })

  test("returns contextTokens on zero-billing interrupted ACP turns", () => {
    const result = latestContextTokens(
      [
        {
          role: "assistant",
          tokens: { input: 50_000, output: 100, cache: { read: 0, write: 0 } },
        },
        {
          role: "assistant",
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          cost: 0,
          contextTokens: 337_161,
        },
      ],
      999_999,
    )
    expect(result).toBe(337_161)
  })

  test("picks the chronologically latest turn even when messages are out of order", () => {
    const result = latestContextTokens(
      [
        {
          id: "m_newer",
          role: "assistant",
          time: { created: 2_000, completed: 2_500 },
          tokens: { input: 100_000, output: 500, cache: { read: 200_000, write: 0 } },
          contextTokens: 90_000,
        },
        {
          id: "m_older",
          role: "assistant",
          time: { created: 1_000, completed: 1_500 },
          tokens: { input: 250_000, output: 500, cache: { read: 0, write: 0 } },
        },
      ],
      999_999,
    )
    expect(result).toBe(90_000)
  })

  test("returns fallback when no message has positive context occupancy or explicit contextTokens is 0", () => {
    expect(latestContextTokens([], 42_000)).toBe(42_000)
    expect(
      latestContextTokens(
        [{ role: "assistant", tokens: { input: 0, output: 10, cache: { read: 0, write: 0 } } }],
        42_000,
      ),
    ).toBe(42_000)
    expect(
      latestContextTokens(
        [{ role: "assistant", tokens: { input: 0, output: 0, cache: { read: 0, write: 0 } }, contextTokens: 0 }],
        42_000,
      ),
    ).toBe(42_000)
  })
})

describe("cacheHitRatio", () => {
  test("computes ratio", () => {
    expect(cacheHitRatio(800, 200)).toBe(0.8)
  })
})

describe("sidebarShouldShow", () => {
  test("visible with subs only", () => {
    expect(
      sidebarShouldShow(emptySessionSnapshot(), [
        { id: "x", model: "", providerID: "", cost: 0, input: 5, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      ]),
    ).toBe(true)
  })

  test("visible when main has stats", () => {
    expect(
      sidebarShouldShow({ ...emptySessionSnapshot(), cacheRead: 100 }, []),
    ).toBe(true)
  })

  test("hidden when no main stats and no subs", () => {
    expect(sidebarShouldShow(emptySessionSnapshot(), [])).toBe(false)
  })
})

describe("perMessageHitPercent", () => {
  test("null for summary or empty denom", () => {
    expect(perMessageHitPercent({ role: "assistant", summary: true })).toBeNull()
    expect(perMessageHitPercent({ role: "assistant", tokens: { input: 0 } })).toBeNull()
    expect(perMessageHitPercent({ role: "assistant", agent: "compaction", tokens: { input: 10, cache: { read: 90 } } })).toBeNull()
  })

  test("matches ratio", () => {
    expect(
      perMessageHitPercent({
        role: "assistant",
        tokens: { input: 10, cache: { read: 90 } },
      }),
    ).toBeCloseTo(90, 5)
  })
})

describe("computePerCallHitTrend", () => {
  test("trend between last two assistant turns", () => {
    const r = computePerCallHitTrend([
      { role: "assistant", tokens: { input: 100, output: 1, cache: { read: 0 } } },
      { role: "assistant", tokens: { input: 10, output: 1, cache: { read: 90 } } },
    ])
    expect(r.hitPercent).toBeCloseTo(90, 5)
    expect(r.trendPercent).toBeCloseTo(90, 5)
    expect(r.hasTrend).toBe(true)
    expect(r.state).toBe("steady")
  })

  test("does not compare different model lineages", () => {
    const r = computePerCallHitTrend([
      {
        role: "assistant",
        providerID: "openai",
        modelID: "gpt-sol",
        tokens: { input: 100, output: 1, cache: { read: 0 } },
      },
      {
        role: "assistant",
        providerID: "openai",
        modelID: "gpt-luna",
        tokens: { input: 10, output: 1, cache: { read: 90 } },
      },
    ])
    expect(r.hitPercent).toBeCloseTo(90, 5)
    expect(r.trendPercent).toBe(0)
    expect(r.hasTrend).toBe(false)
    expect(r.state).toBe("switch")
  })

  test("shows a trend after two calls on the new lineage", () => {
    const r = computePerCallHitTrend([
      {
        role: "assistant",
        providerID: "openai",
        modelID: "gpt-sol",
        tokens: { input: 100, output: 1, cache: { read: 0 } },
      },
      {
        role: "assistant",
        providerID: "openai",
        modelID: "gpt-luna",
        tokens: { input: 10, output: 1, cache: { read: 90 } },
      },
      {
        role: "assistant",
        providerID: "openai",
        modelID: "gpt-luna",
        tokens: { input: 50, output: 1, cache: { read: 50 } },
      },
    ])
    expect(r.trendPercent).toBeCloseTo(-40, 5)
    expect(r.hasTrend).toBe(true)
    expect(r.state).toBe("steady")
  })

  test("a newer input-only replay stub does not shadow a measured call", () => {
    const r = computePerCallHitTrend([
      {
        role: "assistant",
        providerID: "openai",
        modelID: "gpt-sol",
        tokens: { input: 100, output: 5, cache: { read: 0 } },
      },
      {
        role: "assistant",
        providerID: "openai",
        modelID: "gpt-luna",
        tokens: { input: 10, output: 5, cache: { read: 90 } },
      },
      {
        role: "assistant",
        providerID: "stub",
        modelID: "stub",
        time: { created: 9000, completed: 9000 },
        tokens: { input: 1, output: 0, cache: { read: 0 } },
      },
    ])
    expect(r.hitPercent).toBeCloseTo(90, 5)
    expect(r.state).toBe("switch")
  })
})

describe("aggregateSubAgents", () => {
  test("sums child sessions", () => {
    const total = aggregateSubAgents([
      { id: "a", model: "", providerID: "", cost: 1, input: 10, output: 2, reasoning: 0, cacheRead: 100, cacheWrite: 5 },
      { id: "b", model: "", providerID: "", cost: 2, input: 20, output: 3, reasoning: 1, cacheRead: 200, cacheWrite: 0 },
    ])
    expect(total.input).toBe(30)
    expect(total.cacheRead).toBe(300)
    expect(total.cacheWrite).toBe(5)
    expect(total.cost).toBe(3)
  })
})

describe("toSubAgentSummary", () => {
  test("maps snapshot fields", () => {
    const s = toSubAgentSummary("cid", {
      ...emptySessionSnapshot(),
      input: 1,
      cacheWrite: 2,
    })
    expect(s.id).toBe("cid")
    expect(s.cacheWrite).toBe(2)
    expect(s.speed).toBeUndefined()
  })

  test("includes speed when provided", () => {
    const s = toSubAgentSummary("cid", { ...emptySessionSnapshot(), input: 1 }, 42)
    expect(s.speed).toBe(42)
  })

  test("speed defaults to undefined when not provided", () => {
    const s = toSubAgentSummary("cid", emptySessionSnapshot())
    expect(s.speed).toBeUndefined()
  })
})

describe("subAgentHasStats", () => {
  test("detects activity", () => {
    expect(subAgentHasStats({ ...emptySessionSnapshot(), cacheRead: 1 })).toBe(true)
    expect(subAgentHasStats({ ...emptySessionSnapshot(), output: 10 })).toBe(true)
    expect(subAgentHasStats(emptySessionSnapshot())).toBe(false)
  })
})

describe("withModelFallback", () => {
  test("returns unchanged when model and providerID are present", () => {
    const snap = { ...emptySessionSnapshot(), model: "claude", providerID: "anthropic", cost: 1 }
    const result = withModelFallback(snap, [])
    expect(result.model).toBe("claude")
    expect(result.providerID).toBe("anthropic")
    expect(result.cost).toBe(1)
  })

  test("fills model from last assistant message without mutating input", () => {
    const snap = { ...emptySessionSnapshot(), cost: 5, cacheRead: 100 }
    const msgs: Parameters<typeof withModelFallback>[1] = [
      { role: "assistant", modelID: "gpt-5", providerID: "openai" },
      { role: "assistant", modelID: "claude", providerID: "anthropic" },
    ]
    const result = withModelFallback(snap, msgs)
    expect(result).not.toBe(snap)
    expect(result.model).toBe("claude")
    expect(result.providerID).toBe("anthropic")
    expect(result.cost).toBe(5)
    expect(result.cacheRead).toBe(100)
    expect(snap.model).toBe("")
    expect(snap.providerID).toBe("")
  })

  test("skips non-assistant messages", () => {
    const snap = { ...emptySessionSnapshot(), cost: 1 }
    const msgs: Parameters<typeof withModelFallback>[1] = [
      { role: "user" },
      { role: "assistant", modelID: "deepseek" },
    ]
    const result = withModelFallback(snap, msgs)
    expect(result.model).toBe("deepseek")
  })

  test("does nothing when messages have no model", () => {
    const snap = { ...emptySessionSnapshot(), cost: 1 }
    const result = withModelFallback(snap, [])
    expect(result.model).toBe("")
    expect(result.providerID).toBe("")
  })
})
