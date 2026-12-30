import { describe, test, expect } from "bun:test"
import { createFirstPartTimeTracker } from "../src/first-part-time.ts"
import { createToolTimingTracker } from "../src/tool-timing.ts"
import { createTimelineCollector } from "../src/timeline/collector.ts"
import { DEFAULT_TIMELINE, type TimelineConfig } from "../src/plugin-config.ts"
import { DEFAULT_SCHEDULE, type DynamicPricingConfig } from "../src/dynamic-pricing/types.ts"
import type { AssistantMessage } from "../src/types.ts"
import type { LlmCallRecord } from "../src/timeline/types.ts"

function msg(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    id: "a1",
    time: { created: 1700000000000, completed: 1700000002000 },
    tokens: { input: 10 },
    ...overrides,
  } as AssistantMessage
}

function collector(
  opts: Omit<Parameters<typeof createTimelineCollector>[0], "firstPartTime" | "toolTiming" | "getConfig"> & {
    config?: TimelineConfig
    getConfig?: () => TimelineConfig
    firstPartTime?: ReturnType<typeof createFirstPartTimeTracker>
    toolTiming?: ReturnType<typeof createToolTimingTracker>
  },
) {
  const firstPartTime = opts.firstPartTime ?? createFirstPartTimeTracker()
  const toolTiming = opts.toolTiming ?? createToolTimingTracker()
  const getConfig = opts.getConfig ?? (() => opts.config ?? DEFAULT_TIMELINE)
  const { config: _config, getConfig: _getConfig, ...rest } = opts
  return createTimelineCollector({ ...rest, getConfig, firstPartTime, toolTiming })
}

describe("createTimelineCollector (event-driven)", () => {
  test("writes toolDurations when toolTiming tracker has entries", async () => {
    const toolTiming = createToolTimingTracker()
    toolTiming.handleToolPart("a1", {
      type: "tool",
      tool: "bash",
      callID: "call_1",
      state: { status: "running", input: { command: "ls -la" }, time: { start: 1000 } },
    })
    toolTiming.handleToolPart("a1", {
      type: "tool",
      tool: "bash",
      callID: "call_1",
      state: { status: "completed", time: { start: 1000, end: 1150 } },
    })
    const appended: LlmCallRecord[] = []
    const c = collector({
      config: { ...DEFAULT_TIMELINE, enabled: true },
      getRootSessionId: () => "root1",
      getChildIds: () => [],
      toolTiming,
      append: async (_p, rec) => {
        appended.push(rec)
      },
    })
    c.handleMessage("root1", msg({ id: "a1", time: { created: 1700000000000, completed: 1700000003000 } }))
    await new Promise((r) => setTimeout(r, 50))
    expect(appended).toHaveLength(1)
    expect(appended[0].toolDurations).toEqual([
      { tool: "bash", summary: "ls -la", durationMs: 150 },
    ])
  })

  test("omits summary when config.toolSummary is false", async () => {
    const toolTiming = createToolTimingTracker({
      isSummaryEnabled: () => false,
    })
    toolTiming.handleToolPart("a1", {
      type: "tool",
      tool: "bash",
      callID: "call_1",
      state: { status: "running", input: { command: "ls -la" }, time: { start: 1000 } },
    })
    toolTiming.handleToolPart("a1", {
      type: "tool",
      tool: "bash",
      callID: "call_1",
      state: { status: "completed", time: { start: 1000, end: 1150 } },
    })
    const appended: LlmCallRecord[] = []
    const c = collector({
      config: { ...DEFAULT_TIMELINE, enabled: true, toolSummary: false },
      getRootSessionId: () => "root1",
      getChildIds: () => [],
      toolTiming,
      append: async (_p, rec) => {
        appended.push(rec)
      },
    })
    c.handleMessage("root1", msg({ id: "a1", time: { created: 1700000000000, completed: 1700000003000 } }))
    await new Promise((r) => setTimeout(r, 50))
    expect(appended).toHaveLength(1)
    expect(appended[0].toolDurations).toEqual([
      { tool: "bash", durationMs: 150 },
    ])
  })

  test("writes ttftMs when firstPartTime tracker has entry", async () => {
    const ttft = createFirstPartTimeTracker()
    ttft.handlePart("a1", "text", 1700000000500, "sdk")
    const appended: LlmCallRecord[] = []
    const c = collector({
      config: { ...DEFAULT_TIMELINE, enabled: true },
      getRootSessionId: () => "root1",
      getChildIds: () => [],
      firstPartTime: ttft,
      append: async (_p, rec) => {
        appended.push(rec)
      },
    })
    c.handleMessage("root1", msg({ id: "a1", time: { created: 1700000000000, completed: 1700000003000 } }))
    await new Promise((r) => setTimeout(r, 50))
    expect(appended).toHaveLength(1)
    expect(appended[0].ttftMs).toBe(500)
    expect(appended[0].ttftSource).toBe("sdk")
  })

  test("disabled is no-op", () => {
    const c = collector({
      config: { ...DEFAULT_TIMELINE, enabled: false },
      getRootSessionId: () => "r",
      getChildIds: () => [],
    })
    c.handleMessage("r", msg())
    expect(c.memoryRecords()).toEqual([])
  })

  test("writes complete message on handleMessage call", async () => {
    const appended: LlmCallRecord[] = []
    const c = collector({
      config: { ...DEFAULT_TIMELINE, enabled: true },
      getRootSessionId: () => "root1",
      getChildIds: () => [],
      append: async (_p, rec) => {
        appended.push(rec)
      },
    })
    c.handleMessage("root1", msg({ id: "a1", cost: 0.1 }))
    await new Promise((r) => setTimeout(r, 50))
    expect(appended).toHaveLength(1)
    expect(appended[0].messageKey).toBe("root1:a1")
    expect(appended[0].isComplete).toBe(true)
  })

  test("skips messages for unrelated sessions", () => {
    const appended: LlmCallRecord[] = []
    const c = collector({
      config: { ...DEFAULT_TIMELINE, enabled: true },
      getRootSessionId: () => "root1",
      getChildIds: () => ["child1"],
      append: async (_p, rec) => {
        appended.push(rec)
      },
    })
    c.handleMessage("unrelated-session", msg({ id: "x" }))
    expect(appended).toHaveLength(0)
  })

  test("skips incomplete messages when flushIncomplete is false", () => {
    const appended: LlmCallRecord[] = []
    const c = collector({
      config: { ...DEFAULT_TIMELINE, enabled: true },
      getRootSessionId: () => "r",
      getChildIds: () => [],
      append: async (_p, rec) => {
        appended.push(rec)
      },
    })
    c.handleMessage("r", msg({ id: "inc", time: { created: 1700000000000 } }))
    expect(appended).toHaveLength(0)
  })

  test("writes child session message with correct scope", async () => {
    const appended: LlmCallRecord[] = []
    const c = collector({
      config: { ...DEFAULT_TIMELINE, enabled: true },
      getRootSessionId: () => "root1",
      getChildIds: () => ["child1"],
      append: async (_p, rec) => {
        appended.push(rec)
      },
    })
    c.handleMessage("child1", msg({ id: "c1", cost: 0.05 }))
    await new Promise((r) => setTimeout(r, 50))
    expect(appended).toHaveLength(1)
    expect(appended[0].scope).toBe("child")
    expect(appended[0].rootSessionId).toBe("root1")
  })

  test("allows repeated incomplete flushes before completion when flushIncomplete is true", async () => {
    const appended: LlmCallRecord[] = []
    const c = collector({
      config: { ...DEFAULT_TIMELINE, enabled: true, flushIncomplete: true },
      getRootSessionId: () => "r",
      getChildIds: () => [],
      append: async (_p, rec) => {
        appended.push(rec)
      },
    })
    const incomplete = msg({ id: "m1", time: { created: 1700000000000 } })
    c.handleMessage("r", incomplete)
    c.handleMessage("r", incomplete)
    c.handleMessage("r", msg({ id: "m1" }))
    await Promise.resolve()
    c.handleMessage("r", msg({ id: "m1" }))
    expect(appended).toHaveLength(3)
    expect(appended.map((r) => r.isComplete)).toEqual([false, false, true])
  })

  test("resetForRootChange clears memory but not write behavior", () => {
    const c = collector({
      config: { ...DEFAULT_TIMELINE, enabled: true },
      getRootSessionId: () => "r",
      getChildIds: () => [],
      append: async () => {},
    })
    c.handleMessage("r", msg({ id: "m1" }))
    expect(c.memoryRecords()).toHaveLength(1)
    c.resetForRootChange()
    expect(c.memoryRecords()).toEqual([])
    // Can still handle messages after reset
    c.handleMessage("r", msg({ id: "m2" }))
    expect(c.memoryRecords()).toHaveLength(1)
  })

  test("disposed collector ignores messages", () => {
    const appended: LlmCallRecord[] = []
    const c = collector({
      config: { ...DEFAULT_TIMELINE, enabled: true },
      getRootSessionId: () => "r",
      getChildIds: () => [],
      append: async (_p, rec) => {
        appended.push(rec)
      },
    })
    c.dispose()
    c.handleMessage("r", msg())
    expect(appended).toHaveLength(0)
    expect(c.memoryRecords()).toEqual([])
  })

  test("respects logSummaryMessages config", () => {
    const appended: LlmCallRecord[] = []
    const c = collector({
      config: { ...DEFAULT_TIMELINE, enabled: true, logSummaryMessages: false },
      getRootSessionId: () => "r",
      getChildIds: () => [],
      append: async (_p, rec) => {
        appended.push(rec)
      },
    })
    c.handleMessage("r", msg({ id: "sum", summary: true }))
    expect(appended).toHaveLength(0)
    c.handleMessage("r", msg({ id: "normal" }))
    expect(appended).toHaveLength(1)
  })

  test("keeps compaction rows with an explicit metrics skip marker", async () => {
    const appended: LlmCallRecord[] = []
    const c = collector({
      config: { ...DEFAULT_TIMELINE, enabled: true, logSummaryMessages: true },
      getRootSessionId: () => "r",
      getChildIds: () => [],
      append: async (_p, rec) => {
        appended.push(rec)
      },
    })
    c.handleMessage("r", msg({ id: "compact", agent: "compaction" }))
    await new Promise((r) => setTimeout(r, 50))
    expect(appended).toHaveLength(1)
    expect(appended[0].skippedForMetrics).toBe(true)
    expect(appended[0].hitPercent).toBeNull()
  })

  test("sets scope to main for root session messages", async () => {
    const appended: LlmCallRecord[] = []
    const c = collector({
      config: { ...DEFAULT_TIMELINE, enabled: true },
      getRootSessionId: () => "root1",
      getChildIds: () => [],
      append: async (_p, rec) => {
        appended.push(rec)
      },
    })
    c.handleMessage("root1", msg({ id: "m1" }))
    await new Promise((r) => setTimeout(r, 50))
    expect(appended).toHaveLength(1)
    expect(appended[0].scope).toBe("main")
  })

  test("skips user messages", () => {
    const appended: LlmCallRecord[] = []
    const c = collector({
      config: { ...DEFAULT_TIMELINE, enabled: true },
      getRootSessionId: () => "r",
      getChildIds: () => [],
      append: async (_p, rec) => {
        appended.push(rec)
      },
    })
    c.handleMessage("r", msg({ role: "user" }))
    expect(appended).toHaveLength(0)
  })

  test("writes incomplete messages when flushIncomplete is true", () => {
    const appended: LlmCallRecord[] = []
    const c = collector({
      config: { ...DEFAULT_TIMELINE, enabled: true, flushIncomplete: true },
      getRootSessionId: () => "r",
      getChildIds: () => [],
      append: async (_p, rec) => {
        appended.push(rec)
      },
    })
    c.handleMessage("r", msg({ id: "inc", time: { created: 1700000000000 } }))
    expect(appended).toHaveLength(1)
    expect(appended[0].isComplete).toBe(false)
  })

  test("append failure does not crash collector", () => {
    let called = false
    const c = collector({
      config: { ...DEFAULT_TIMELINE, enabled: true },
      getRootSessionId: () => "r",
      getChildIds: () => [],
      append: async () => {
        called = true
        throw new Error("disk full")
      },
    })
    // Should not throw
    c.handleMessage("r", msg({ id: "m1" }))
    // Append was attempted, record added to memory before async write
    expect(called).toBe(true)
    expect(c.memoryRecords()).toHaveLength(1)
  })

  test("memoryRecords respects maxMemoryRows", () => {
    const c = collector({
      config: { ...DEFAULT_TIMELINE, enabled: true, maxMemoryRows: 2 },
      getRootSessionId: () => "r",
      getChildIds: () => [],
      append: async () => {},
    })
    c.handleMessage("r", msg({ id: "a" }))
    c.handleMessage("r", msg({ id: "b" }))
    c.handleMessage("r", msg({ id: "c" }))
    const records = c.memoryRecords()
    expect(records).toHaveLength(2)
    expect(records[0].messageKey).toContain("b")
    expect(records[1].messageKey).toContain("c")
  })

  test("computes record cost from dynamicPricing when msg.cost is 0", async () => {
    const appended: LlmCallRecord[] = []
    const rules: DynamicPricingConfig = {
      enabled: true,
      timezone: "Asia/Shanghai",
      schedule: DEFAULT_SCHEDULE,
      contextThreshold: 200_000,
      providers: {
        acp: {
          models: {
            "gemini-4-*": {
              cost: { input: 1.5, output: 7.5, cache: { read: 0.075, write: 0 } },
            },
          },
        },
      },
    }
    const c = createTimelineCollector({
      getConfig: () => ({ ...DEFAULT_TIMELINE, enabled: true }),
      getRootSessionId: () => "root1",
      getChildIds: () => [],
      firstPartTime: createFirstPartTimeTracker(),
      toolTiming: createToolTimingTracker(),
      getDynamicPricing: () => rules,
      getProviders: () => [],
      append: async (_p, rec) => {
        appended.push(rec)
      },
    })
    c.handleMessage(
      "root1",
      msg({
        id: "a1",
        providerID: "acp",
        modelID: "gemini-4-hydrogen",
        cost: 0,
        tokens: { input: 1_000_000, output: 100_000, cache: { read: 500_000, write: 0 } },
      }),
    )
    await new Promise((r) => setTimeout(r, 50))
    expect(appended).toHaveLength(1)
    expect(appended[0].cost).toBeCloseTo(1.5 + 0.75 + 0.0375, 6)
  })

  test("preserves non-zero msg.cost when OpenCode already computed cost", async () => {
    const appended: LlmCallRecord[] = []
    const rules: DynamicPricingConfig = {
      enabled: true,
      timezone: "Asia/Shanghai",
      schedule: DEFAULT_SCHEDULE,
      contextThreshold: 200_000,
      providers: {
        acp: {
          models: {
            "gemini-4-*": {
              cost: { input: 1.5, output: 7.5, cache: { read: 0.075, write: 0 } },
            },
          },
        },
      },
    }
    const c = createTimelineCollector({
      getConfig: () => ({ ...DEFAULT_TIMELINE, enabled: true }),
      getRootSessionId: () => "root1",
      getChildIds: () => [],
      firstPartTime: createFirstPartTimeTracker(),
      toolTiming: createToolTimingTracker(),
      getDynamicPricing: () => rules,
      getProviders: () => [],
      append: async (_p, rec) => {
        appended.push(rec)
      },
    })
    c.handleMessage(
      "root1",
      msg({
        id: "a2",
        providerID: "acp",
        modelID: "gemini-4-hydrogen",
        cost: 0.42,
        tokens: { input: 1_000_000, output: 0 },
      }),
    )
    await new Promise((r) => setTimeout(r, 50))
    expect(appended).toHaveLength(1)
    expect(appended[0].cost).toBe(0.42)
  })

  test("bills reasoning tokens at output rate in dynamicPricing fallback including reasoning-only turns", async () => {
    const appended: LlmCallRecord[] = []
    const rules: DynamicPricingConfig = {
      enabled: true,
      timezone: "Asia/Shanghai",
      schedule: DEFAULT_SCHEDULE,
      contextThreshold: 200_000,
      providers: {
        acp: {
          models: {
            "gemini-4-*": {
              cost: { input: 1.5, output: 7.5, cache: { read: 0.075, write: 0 } },
            },
          },
        },
      },
    }
    const c = createTimelineCollector({
      getConfig: () => ({ ...DEFAULT_TIMELINE, enabled: true }),
      getRootSessionId: () => "root1",
      getChildIds: () => [],
      firstPartTime: createFirstPartTimeTracker(),
      toolTiming: createToolTimingTracker(),
      getDynamicPricing: () => rules,
      getProviders: () => [],
      append: async (_p, rec) => {
        appended.push(rec)
      },
    })
    c.handleMessage(
      "root1",
      msg({
        id: "r1",
        providerID: "acp",
        modelID: "gemini-4-hydrogen",
        cost: 0,
        tokens: { input: 79_222, output: 7_572, reasoning: 3_270, cache: { read: 436_047, write: 0 } },
      }),
    )
    c.handleMessage(
      "root1",
      msg({
        id: "r2",
        providerID: "acp",
        modelID: "gemini-4-hydrogen",
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 100_000, cache: { read: 0, write: 0 } },
      }),
    )
    await new Promise((r) => setTimeout(r, 50))
    expect(appended).toHaveLength(2)
    expect(appended[0].cost).toBeCloseTo(0.232851525, 10)
    expect(appended[1].cost).toBeCloseTo(0.75, 10)
  })
  test("skips duplicate completed handleMessage calls for the same messageKey even across root switches", async () => {
    const appended: LlmCallRecord[] = []
    let activeRoot = "root1"
    const c = collector({
      config: { ...DEFAULT_TIMELINE, enabled: true },
      getRootSessionId: () => activeRoot,
      getChildIds: () => [],
      append: async (_p, rec) => {
        appended.push(rec)
      },
    })
    const completedMsg = msg({ id: "dup1", cost: 0.1 })
    c.handleMessage("root1", completedMsg)
    await Promise.resolve()
    c.handleMessage("root1", completedMsg)
    expect(c.memoryRecords()).toHaveLength(1)

    c.resetForRootChange()
    activeRoot = "root2"
    c.resetForRootChange()
    activeRoot = "root1"
    c.handleMessage("root1", completedMsg)

    await new Promise((r) => setTimeout(r, 50))
    expect(appended).toHaveLength(1)
    expect(c.memoryRecords()).toHaveLength(0)
  })

  test("writes updated complete record when ttftMs arrives after initial completion", async () => {
    const ttft = createFirstPartTimeTracker()
    const appended: LlmCallRecord[] = []
    const c = collector({
      config: { ...DEFAULT_TIMELINE, enabled: true },
      getRootSessionId: () => "root1",
      getChildIds: () => [],
      firstPartTime: ttft,
      append: async (_p, rec) => {
        appended.push(rec)
      },
    })
    const completedMsg = msg({ id: "late_ttft", time: { created: 1700000000000, completed: 1700000003000 } })
    c.handleMessage("root1", completedMsg)
    await Promise.resolve()
    ttft.handlePart("late_ttft", "text", 1700000000500, "sdk")
    c.handleMessage("root1", completedMsg)
    await Promise.resolve()
    // Identical repeat of the updated snapshot is skipped
    c.handleMessage("root1", completedMsg)

    await new Promise((r) => setTimeout(r, 50))
    expect(appended).toHaveLength(2)
    expect(appended[0].ttftMs).toBeUndefined()
    expect(appended[1].ttftMs).toBe(500)
    expect(appended[1].ttftSource).toBe("sdk")
  })

  test("writes updated complete record when tokens, cost, or finish change, and skips identical repeats", async () => {
    const appended: LlmCallRecord[] = []
    const c = collector({
      config: { ...DEFAULT_TIMELINE, enabled: true },
      getRootSessionId: () => "root1",
      getChildIds: () => [],
      append: async (_p, rec) => {
        appended.push(rec)
      },
    })
    const initial = msg({
      id: "corr1",
      cost: 0,
      tokens: { input: 1000, output: 0, cache: { read: 0, write: 0 } },
    })
    const corrected = msg({
      id: "corr1",
      cost: 0.25,
      finish: "stop",
      tokens: { input: 1000, output: 500, cache: { read: 9000, write: 0 } },
    })
    c.handleMessage("root1", initial)
    await Promise.resolve()
    c.handleMessage("root1", initial)
    c.handleMessage("root1", corrected)
    await Promise.resolve()
    c.handleMessage("root1", corrected)

    await new Promise((r) => setTimeout(r, 50))
    expect(appended).toHaveLength(2)
    expect(appended[0].output).toBe(0)
    expect(appended[0].cost).toBe(0)
    expect(appended[1].output).toBe(500)
    expect(appended[1].cacheRead).toBe(9000)
    expect(appended[1].cost).toBe(0.25)
    expect(appended[1].finish).toBe("stop")
    expect(appended[1].hitPercent).toBe(90)
  })

  test("does not record dedupe fingerprint when append fails so redelivery can succeed", async () => {
    const appended: LlmCallRecord[] = []
    let failNext = true
    const c = collector({
      config: { ...DEFAULT_TIMELINE, enabled: true },
      getRootSessionId: () => "root1",
      getChildIds: () => [],
      append: async (_p, rec) => {
        if (failNext) {
          failNext = false
          throw new Error("disk full")
        }
        appended.push(rec)
      },
    })
    const completedMsg = msg({ id: "retry_1", cost: 0.1 })
    c.handleMessage("root1", completedMsg)
    await new Promise((r) => setTimeout(r, 20))
    expect(appended).toHaveLength(0)

    c.handleMessage("root1", completedMsg)
    await new Promise((r) => setTimeout(r, 20))
    expect(appended).toHaveLength(1)
  })

  test("does not lose a record when an in-flight duplicate overlaps a failing append", async () => {
    const appended: LlmCallRecord[] = []
    const pending: Array<{ reject: (err: Error) => void; resolve: () => void; rec: LlmCallRecord }> = []
    let attempt = 0
    const c = collector({
      config: { ...DEFAULT_TIMELINE, enabled: true },
      getRootSessionId: () => "root1",
      getChildIds: () => [],
      append: (_p, rec) => {
        attempt += 1
        return new Promise<void>((resolve, reject) => {
          pending.push({
            rec,
            resolve: () => {
              appended.push(rec)
              resolve()
            },
            reject,
          })
        })
      },
    })
    const completedMsg = msg({ id: "inflight_dup", cost: 0.1 })
    c.handleMessage("root1", completedMsg)
    c.handleMessage("root1", completedMsg)
    expect(attempt).toBe(2)

    pending[0].reject(new Error("disk full"))
    pending[1].resolve()
    await new Promise((r) => setTimeout(r, 20))
    expect(appended).toHaveLength(1)
  })

  test("does not suppress first snapshot after two distinct overlapping appends both fail", async () => {
    const appended: LlmCallRecord[] = []
    const pending: Array<{ reject: (err: Error) => void; resolve: () => void }> = []
    const c = collector({
      config: { ...DEFAULT_TIMELINE, enabled: true },
      getRootSessionId: () => "root1",
      getChildIds: () => [],
      append: (_p, rec) => {
        return new Promise<void>((resolve, reject) => {
          pending.push({
            resolve: () => {
              appended.push(rec)
              resolve()
            },
            reject,
          })
        })
      },
    })
    const first = msg({ id: "overlap_fail", cost: 0.1 })
    const second = msg({ id: "overlap_fail", cost: 0.2 })
    c.handleMessage("root1", first)
    c.handleMessage("root1", second)

    pending[0].reject(new Error("disk full 1"))
    pending[1].reject(new Error("disk full 2"))
    await new Promise((r) => setTimeout(r, 20))
    expect(appended).toHaveLength(0)

    c.handleMessage("root1", first)
    expect(pending).toHaveLength(3)
    pending[2].resolve()
    await new Promise((r) => setTimeout(r, 20))
    expect(appended).toHaveLength(1)
    expect(appended[0].cost).toBe(0.1)
  })

  test("evicts oldest completed messageKeys FIFO after 4,096 entries and ignores calls after dispose", async () => {
    const appended: LlmCallRecord[] = []
    const c = collector({
      config: { ...DEFAULT_TIMELINE, enabled: true, maxMemoryRows: 10 },
      getRootSessionId: () => "root1",
      getChildIds: () => [],
      append: async (_p, rec) => {
        appended.push(rec)
      },
    })
    for (let i = 0; i < 4096; i++) {
      c.handleMessage("root1", msg({ id: `k_${i}` }))
    }
    await Promise.resolve()
    c.handleMessage("root1", msg({ id: "k_0" }))
    expect(appended).toHaveLength(4096)

    c.handleMessage("root1", msg({ id: "k_4096" }))
    await Promise.resolve()
    expect(appended).toHaveLength(4097)

    c.handleMessage("root1", msg({ id: "k_1" }))
    expect(appended).toHaveLength(4097)

    c.handleMessage("root1", msg({ id: "k_0" }))
    expect(appended).toHaveLength(4098)

    c.dispose()
    c.handleMessage("root1", msg({ id: "k_after_dispose" }))
    await new Promise((r) => setTimeout(r, 10))
    expect(appended).toHaveLength(4098)
  })

  test("records background main session when getParentId confirms root (null) and skips unknown (undefined)", async () => {
    const appended: LlmCallRecord[] = []
    let activeRoot = "root2"
    const parents = new Map<string, string | null>([
      ["bg_main", null],
      ["bg_home", null],
    ])
    const c = collector({
      config: { ...DEFAULT_TIMELINE, enabled: true },
      getRootSessionId: () => activeRoot,
      getChildIds: () => [],
      getParentId: (sid) => parents.get(sid),
      append: async (_p, rec) => {
        appended.push(rec)
      },
    })
    c.handleMessage("bg_main", msg({ id: "b1", cost: 0.2 }))
    c.handleMessage("bg_unknown_child", msg({ id: "b_skip", cost: 0.1 }))
    activeRoot = ""
    c.handleMessage("bg_home", msg({ id: "b2", cost: 0.3 }))
    await new Promise((r) => setTimeout(r, 50))
    expect(appended).toHaveLength(2)
    expect(appended[0].scope).toBe("main")
    expect(appended[0].sessionId).toBe("bg_main")
    expect(appended[0].rootSessionId).toBe("bg_main")
    expect(appended[1].scope).toBe("main")
    expect(appended[1].sessionId).toBe("bg_home")
    expect(appended[1].rootSessionId).toBe("bg_home")
  })

  test("resolves background child session root via getParentId and enforces strict tri-state contract", async () => {
    const appended: LlmCallRecord[] = []
    const parents: Record<string, string | null | undefined> = {
      child_a: "parent_a",
      grandchild_a: "child_a",
      parent_a: null,
      // Missing ancestor mid-chain -> must skip instead of treating pB as root
      leaf_missing: "mid_a",
      mid_a: "mid_b",
      mid_b: undefined,
      // Cycle and self-loop -> must skip instead of returning an arbitrary node or main
      loop_a: "loop_b",
      loop_b: "loop_a",
      self_a: "self_a",
      // Empty string parentID -> normalized to root (null), never rootSessionId: ""
      empty_parent: "",
      // Chain longer than MAX_PARENT_HOPS (8) without hitting null -> must skip
      h0: "h1",
      h1: "h2",
      h2: "h3",
      h3: "h4",
      h4: "h5",
      h5: "h6",
      h6: "h7",
      h7: "h8",
      h8: "h9",
      h9: "h10",
      h10: null,
    }
    const c = collector({
      config: { ...DEFAULT_TIMELINE, enabled: true },
      getRootSessionId: () => "other_root",
      getChildIds: () => [],
      getParentId: (sid) => parents[sid],
      append: async (_p, rec) => {
        appended.push(rec)
      },
    })
    c.handleMessage("grandchild_a", msg({ id: "g1" }))
    c.handleMessage("leaf_missing", msg({ id: "m1" }))
    c.handleMessage("loop_a", msg({ id: "l1" }))
    c.handleMessage("self_a", msg({ id: "s1" }))
    c.handleMessage("empty_parent", msg({ id: "e1" }))
    // Exact MAX_PARENT_HOPS (8) boundary: h2->...->h10 (8 hops) succeeds, h1 (9 hops) and h0 (10 hops) skip
    c.handleMessage("h2", msg({ id: "h2_ok" }))
    c.handleMessage("h1", msg({ id: "h1_skip" }))
    c.handleMessage("h0", msg({ id: "h0_skip" }))
    await new Promise((r) => setTimeout(r, 50))
    expect(appended).toHaveLength(3)
    expect(appended[0].scope).toBe("child")
    expect(appended[0].sessionId).toBe("grandchild_a")
    expect(appended[0].rootSessionId).toBe("parent_a")
    expect(appended[1].scope).toBe("main")
    expect(appended[1].sessionId).toBe("empty_parent")
    expect(appended[1].rootSessionId).toBe("empty_parent")
    expect(appended[2].scope).toBe("child")
    expect(appended[2].sessionId).toBe("h2")
    expect(appended[2].rootSessionId).toBe("h10")
  })
})
