import { describe, test, expect } from "bun:test"
import { stepMessage, toAssistantMessage } from "../src/v2/map.ts"
import { createFirstPartTimeTracker } from "../src/first-part-time.ts"
import { createToolTimingTracker } from "../src/tool-timing.ts"
import {
  aggregateFromSessionObject,
  aggregateSessionFromMessages,
  computePerCallHitTrend,
  reconcileMainSessionSnapshot,
} from "../src/stats.ts"
import { createTimelineCollector } from "../src/timeline/collector.ts"
import { DEFAULT_TIMELINE } from "../src/plugin-config.ts"
import type { LlmCallRecord } from "../src/timeline/types.ts"
import type { AssistantMessage } from "../src/types.ts"
import type { V2Message } from "../src/v2/types.ts"

const assistant = (over: Partial<V2Message> = {}): V2Message => ({
  id: "msg_1",
  type: "assistant",
  agent: "build",
  model: { id: "deepseek-v4", providerID: "deepseek" },
  cost: 0.5,
  finish: "stop",
  time: { created: 1000, completed: 2000 },
  tokens: { input: 100, output: 50, reasoning: 10, cache: { read: 900, write: 25 } },
  ...over,
})

async function collectTimeline(sessionID: string, msg: AssistantMessage): Promise<LlmCallRecord[]> {
  const appended: LlmCallRecord[] = []
  const collector = createTimelineCollector({
    getConfig: () => ({ ...DEFAULT_TIMELINE, enabled: true }),
    getRootSessionId: () => sessionID,
    getChildIds: () => [],
    firstPartTime: createFirstPartTimeTracker(),
    toolTiming: createToolTimingTracker(),
    append: async (_p, rec) => {
      appended.push(rec)
    },
  })
  collector.handleMessage(sessionID, msg)
  await new Promise((r) => setTimeout(r, 20))
  collector.dispose()
  return appended
}

describe("V2 native.acp.turnTokens mapping", () => {
  test("dual-reporting ACP turn prefers native.acp.turnTokens across stats and timeline", async () => {
    const contextTokens = { input: 89_672, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
    const turnTokens = { input: 75_000, output: 4_200, reasoning: 1_100, cache: { read: 1_400_000, write: 0 } }
    const row = assistant({
      id: "msg_acp_1",
      cost: 0,
      tokens: contextTokens,
      native: { acp: { turnTokens } },
      time: { created: 1_700_000_000_000, completed: 1_700_000_005_000 },
    })

    const mapped = toAssistantMessage(row, "ses_acp")
    expect(mapped.tokens).toEqual(turnTokens)
    expect(mapped.contextTokens).toBe(89_672)
    // Mutating the mapped object must not mutate the host row's native payload.
    mapped.tokens!.cache!.read = 0
    expect((row.native as { acp: { turnTokens: { cache: { read: number } } } }).acp.turnTokens.cache.read).toBe(1_400_000)

    const stepped = stepMessage({
      row,
      meta: { agent: "build", model: { id: "gemini-helium", providerID: "agy" }, started: 1_700_000_000_000 },
      event: {
        type: "session.step.ended",
        created: 1_700_000_005_000,
        data: { assistantMessageID: "msg_acp_1", finish: "stop", cost: 0, tokens: contextTokens },
      },
      sessionID: "ses_acp",
    })
    expect(stepped.tokens).toEqual(turnTokens)
    expect(stepped.contextTokens).toBe(89_672)

    const base = aggregateFromSessionObject({
      model: { id: "gemini-helium", providerID: "agy" },
      cost: 0,
      tokens: turnTokens,
    })
    const totals = aggregateSessionFromMessages([stepped])
    const reconciled = reconcileMainSessionSnapshot(base, totals)
    expect(reconciled.cacheRead).toBe(1_400_000)
    expect(reconciled.input).toBe(75_000)

    const trend = computePerCallHitTrend([stepped])
    expect(trend.hitPercent).toBeCloseTo((1_400_000 / (1_400_000 + 75_000)) * 100, 4)

    const appended = await collectTimeline("ses_acp", stepped)
    expect(appended).toHaveLength(1)
    expect(appended[0]).toMatchObject({
      input: 75_000,
      output: 4_200,
      reasoning: 1_100,
      cacheRead: 1_400_000,
      cacheWrite: 0,
      contextTokens: 89_672,
    })
  })

  test("stepMessage prefers event.data.native.acp.turnTokens when the store row carries context tokens without native", () => {
    const contextTokens = { input: 89_672, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
    const turnTokens = { input: 75_000, output: 4_200, reasoning: 1_100, cache: { read: 1_400_000, write: 0 } }
    const stepped = stepMessage({
      row: assistant({ id: "msg_acp_lag", tokens: contextTokens, cost: 0 }),
      meta: undefined,
      event: {
        type: "session.step.ended",
        created: 2000,
        data: {
          assistantMessageID: "msg_acp_lag",
          finish: "stop",
          cost: 0,
          tokens: contextTokens,
          native: { acp: { turnTokens } },
        },
      },
      sessionID: "ses_acp",
    })
    expect(stepped.tokens).toEqual(turnTokens)
    expect(stepped.contextTokens).toBe(89_672)
  })

  test("interrupted ACP turn with zeroed native.acp.turnTokens records zero billing tokens", async () => {
    const contextTokens = { input: 337_161, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
    const zeroTokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
    const mapped = toAssistantMessage(
      assistant({
        id: "msg_acp_cancel",
        cost: 0,
        tokens: contextTokens,
        native: { acp: { turnTokens: zeroTokens } },
        time: { created: 1_700_000_000_000, completed: 1_700_000_002_000 },
      }),
      "ses_acp",
    )
    expect(mapped.tokens).toEqual(zeroTokens)
    expect(mapped.contextTokens).toBe(337_161)
    expect(aggregateSessionFromMessages([mapped]).input).toBe(0)

    const appended = await collectTimeline("ses_acp", mapped)
    expect(appended).toHaveLength(1)
    expect(appended[0]).toMatchObject({
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      contextTokens: 337_161,
    })
  })

  test("malformed or absent native.acp.turnTokens falls back cleanly to tokens", () => {
    const fallback = { input: 100, output: 50, reasoning: 10, cache: { read: 900, write: 25 } }
    const badNatives: Array<unknown> = [
      undefined,
      null,
      "bad",
      [],
      {},
      { acp: null },
      { acp: {} },
      { acp: { turnTokens: null } },
      { acp: { turnTokens: { input: -1, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } } },
      { acp: { turnTokens: { input: Number.NaN, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } } },
      { acp: { turnTokens: { input: 1, output: 0, reasoning: 0, cache: { read: 0, write: Number.POSITIVE_INFINITY } } } },
      { acp: { turnTokens: { input: 1, output: 0, reasoning: 0, cache: null } } },
      { acp: { turnTokens: { input: 1, output: 0, reasoning: 0, cache: { read: 0 } } } },
    ]
    for (const native of badNatives) {
      const row = assistant({ tokens: fallback, native: native as Record<string, unknown> })
      expect(toAssistantMessage(row, "ses_1").tokens).toEqual(fallback)
    }

    // Event fallback when row.native is invalid and event.data.tokens is present.
    const stepped = stepMessage({
      row: assistant({ tokens: undefined, native: { acp: { turnTokens: "invalid" } } }),
      meta: undefined,
      event: {
        type: "session.step.ended",
        created: 2000,
        data: { assistantMessageID: "msg_1", tokens: fallback, native: { acp: { turnTokens: null } } },
      },
      sessionID: "ses_1",
    })
    expect(stepped.tokens).toEqual(fallback)
    expect(stepped.tokens).not.toBe(fallback)
    expect(stepped.tokens?.cache).not.toBe(fallback.cache)
  })
})
