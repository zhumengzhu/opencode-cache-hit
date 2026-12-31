import { describe, test, expect } from "bun:test"
import { createRoot } from "solid-js"
import { createV2Api } from "../src/v2/adapter.ts"
import { stepMessage, toAssistantMessage } from "../src/v2/map.ts"
import { createFirstPartTimeTracker } from "../src/first-part-time.ts"
import { createToolTimingTracker } from "../src/tool-timing.ts"
import {
  aggregateFromSessionObject,
  aggregateSessionFromMessages,
  computePerCallHitTrend,
  emptySessionSnapshot,
  reconcileMainSessionSnapshot,
} from "../src/stats.ts"
import { useCacheHitMetrics } from "../src/use-cache-hit-metrics.ts"
import { DEFAULT_DISPLAY, DEFAULT_PLUGIN_CONFIG, DEFAULT_TIMELINE } from "../src/plugin-config.ts"
import { createPanelLayout } from "../src/tui-panel/use-panel-layout.ts"
import { createTimelineCollector } from "../src/timeline/collector.ts"
import type { LlmCallRecord } from "../src/timeline/types.ts"
import type { AssistantMessage, ProviderInfo } from "../src/types.ts"
import type { V2Context, V2Event, V2Message, V2Session } from "../src/v2/types.ts"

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
    const reconciled = reconcileMainSessionSnapshot(base, totals, [stepped])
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

  test("extracts contextTokens including cache.write and rejects negative/non-finite raw occupancy", () => {
    const turnTokens = { input: 10_000, output: 500, reasoning: 0, cache: { read: 50_000, write: 0 } }
    const withWrite = toAssistantMessage(
      assistant({
        tokens: { input: 150_000, output: 0, reasoning: 0, cache: { read: 40_000, write: 20_000 } },
        native: { acp: { turnTokens } },
      }),
      "ses_acp",
    )
    expect(withWrite.contextTokens).toBe(210_000)

    const badTokens: Array<V2Message["tokens"]> = [
      { input: -1, output: 0, reasoning: 0, cache: { read: 100, write: 0 } },
      { input: 100, output: 0, reasoning: 0, cache: { read: Number.NaN, write: 0 } },
      { input: 100, output: 0, reasoning: 0, cache: { read: 0, write: Number.POSITIVE_INFINITY } },
    ]
    for (const tokens of badTokens) {
      const mapped = toAssistantMessage(
        assistant({ tokens, native: { acp: { turnTokens } } }),
        "ses_acp",
      )
      expect(mapped.tokens).toEqual(turnTokens)
      expect(mapped.contextTokens).toBeUndefined()
    }
  })

  test("real ACP payload fixture flows through step event -> host store row -> adapter -> sidebar/timeline", async () => {
    const sessionID = "ses_acp_e2e"
    const messageID = "msg_acp_e2e"
    const listeners = new Map<string, Array<(event: V2Event) => void>>()
    const rows = new Map<string, V2Message>()
    const session: V2Session = {
      id: sessionID,
      model: { id: "gpt-5.6", providerID: "openai" },
      cost: 0,
      tokens: { input: 75_000, output: 4_200, reasoning: 1_100, cache: { read: 1_400_000, write: 0 } },
    }
    const providers: ProviderInfo[] = [
      {
        id: "openai",
        models: {
          "gpt-5.6": {
            cost: {
              input: 2.5,
              output: 15,
              cache: { read: 0.25, write: 0 },
              context_over_200k: { input: 5, output: 30, cache: { read: 0.5, write: 0 } },
            },
          },
        },
      },
    ]
    const ctx: V2Context = {
      location: { directory: "/repo" },
      data: {
        on: (type, handler) => {
          const list = listeners.get(type) ?? []
          list.push(handler)
          listeners.set(type, list)
          return () => {}
        },
        session: {
          list: () => [],
          get: (id) => (id === sessionID ? session : undefined),
          sync: async () => {},
          invalidate: () => {},
          message: {
            list: (sid) => (sid === sessionID ? [...rows.values()] : []),
            get: (sid, mid) => (sid === sessionID ? rows.get(mid) : undefined),
            sync: async () => {},
          },
        },
        location: {
          provider: { list: () => [], sync: async () => {}, invalidate: () => {} },
          model: { list: () => [], sync: async () => {}, invalidate: () => {} },
        },
      },
      ui: { slot: () => undefined },
    }
    const emit = (event: V2Event) => {
      for (const h of listeners.get(event.type) ?? []) h(event)
    }

    const api = createV2Api(ctx)
    const received: AssistantMessage[] = []
    api.event.on("message", (event) => received.push(event.info))

    // Faithful payload shape from opencode-acp-client `src/translate/events.ts`:
    // `tokens` holds single-step usage_update occupancy (including cache.write),
    // while `native.acp.turnTokens` holds cumulative multi-step PromptResponse.usage.
    const contextSnapshot = { input: 150_000, output: 0, reasoning: 0, cache: { read: 30_000, write: 10_000 } }
    const turnBilling = { input: 75_000, output: 4_200, reasoning: 1_100, cache: { read: 1_400_000, write: 0 } }
    emit({
      type: "session.step.started",
      created: 1_700_000_000_000,
      data: {
        sessionID,
        assistantMessageID: messageID,
        agent: "build",
        model: { id: "gpt-5.6", providerID: "openai" },
        started: 1_700_000_000_000,
      },
    })
    rows.set(messageID, {
      id: messageID,
      type: "assistant",
      agent: "build",
      model: { id: "gpt-5.6", providerID: "openai" },
      cost: 0,
      finish: "stop",
      time: { created: 1_700_000_000_000, completed: 1_700_000_005_000 },
      tokens: contextSnapshot,
      native: { acp: { turnTokens: turnBilling } },
    })
    emit({
      type: "session.step.ended",
      created: 1_700_000_005_000,
      data: {
        sessionID,
        assistantMessageID: messageID,
        finish: "stop",
        cost: 0,
        tokens: contextSnapshot,
        native: { acp: { turnTokens: turnBilling } },
      },
    })

    expect(received).toHaveLength(1)
    expect(received[0]!.tokens).toEqual(turnBilling)
    expect(received[0]!.contextTokens).toBe(190_000)

    const appended = await collectTimeline(sessionID, received[0]!)
    expect(appended).toHaveLength(1)
    expect(appended[0]).toMatchObject({
      input: 75_000,
      output: 4_200,
      reasoning: 1_100,
      cacheRead: 1_400_000,
      cacheWrite: 0,
      contextTokens: 190_000,
    })

    createRoot((dispose) => {
      const m = useCacheHitMetrics({
        theme: () => ({}),
        display: DEFAULT_DISPLAY,
        messages: () => api.state.session.messages(sessionID) ?? [],
        metricMessages: () => received,
        main: () => {
          const obj = api.state.session.get?.(sessionID)
          return obj ? aggregateFromSessionObject(obj) : emptySessionSnapshot()
        },
        subAgents: () => [],
        providers: () => providers,
        dynamicPricing: DEFAULT_PLUGIN_CONFIG.dynamicPricing,
        layout: createPanelLayout({ border: () => true }),
        firstPartTime: () => new Map(),
      })
      // Single-step context (190k) stays in base tier despite 1.475M cumulative billing tokens.
      expect(m.pricing().contextTier).toBe("base")
      expect(m.main().cacheRead).toBe(1_400_000)
      dispose()
    })
    api.dispose()
  })
})
