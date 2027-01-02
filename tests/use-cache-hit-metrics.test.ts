import { describe, expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { useCacheHitMetrics } from "../src/use-cache-hit-metrics.ts"
import { DEFAULT_DISPLAY, DEFAULT_PLUGIN_CONFIG } from "../src/plugin-config.ts"
import { emptySessionSnapshot } from "../src/stats.ts"
import { createPanelLayout } from "../src/tui-panel/use-panel-layout.ts"
import type { AssistantMessage, ProviderInfo } from "../src/types.ts"

describe("useCacheHitMetrics", () => {
  test("computes speed, sparkline, and TTFT from metricMessages when the mirror messages list is empty", () => {
    const history: AssistantMessage[] = [
      {
        id: "m1",
        role: "assistant",
        modelID: "alpha",
        providerID: "prov",
        time: { created: 1_000, completed: 5_000 },
        tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 900, write: 0 } },
      },
    ]
    const firstPart = new Map<string, number>([["m1", 2_000]])

    createRoot((dispose) => {
      const m = useCacheHitMetrics({
        theme: () => ({}),
        display: { ...DEFAULT_DISPLAY, speedUnit: "tps" },
        messages: () => [],
        metricMessages: () => history,
        main: () => emptySessionSnapshot(),
        subAgents: () => [],
        providers: () => [],
        dynamicPricing: DEFAULT_PLUGIN_CONFIG.dynamicPricing,
        layout: createPanelLayout({ border: () => true }),
        firstPartTime: () => firstPart,
      })

      // genTime = 5000 - 2000 = 3000ms; 200 tokens / 3s ≈ 66.67 tok/s; TTFT = 1000ms
      expect(m.lastSpeed()).toBeCloseTo((200 / 3000) * 1000, 3)
      expect(m.avgSpeed()).toBeCloseTo((200 / 3000) * 1000, 3)
      expect(m.sparkline().length).toBeGreaterThan(0)
      expect(m.lastTtft()).toBe(1_000)
      dispose()
    })
  })

  test("prefers message totals when session.get() is stale/incomplete (e.g. input>0 but cacheRead=0 and output=0)", () => {
    const history: AssistantMessage[] = [
      {
        id: "m1",
        role: "assistant",
        modelID: "gemini-4-neon",
        providerID: "acp",
        time: { created: 1_000, completed: 5_000 },
        tokens: { input: 100, output: 200, reasoning: 50, cache: { read: 900, write: 0 } },
        cost: 0.25,
      },
    ]
    const staleBase = {
      ...emptySessionSnapshot(),
      input: 182_577,
      output: 0,
      cacheRead: 0,
      cost: 0,
    }

    createRoot((dispose) => {
      const m = useCacheHitMetrics({
        theme: () => ({}),
        display: DEFAULT_DISPLAY,
        messages: () => [],
        metricMessages: () => history,
        main: () => staleBase,
        subAgents: () => [],
        providers: () => [],
        dynamicPricing: DEFAULT_PLUGIN_CONFIG.dynamicPricing,
        layout: createPanelLayout({ border: () => true }),
        firstPartTime: () => new Map(),
      })

      expect(m.main().cacheRead).toBe(900)
      expect(m.main().output).toBe(200)
      expect(m.sessionPct()).toBe("90.0%")
      expect(m.blendedMain().cost).toBe(0.25)
      dispose()
    })
  })

  test("falls back to complete message totals when stale session.get loses cost/input/reasoning/write fields", () => {
    const history: AssistantMessage[] = [
      {
        id: "m1",
        role: "assistant",
        modelID: "alpha",
        providerID: "prov",
        time: { created: 1_000, completed: 2_000 },
        tokens: { input: 100, output: 0, reasoning: 3, cache: { read: 0, write: 7 } },
        cost: 0.25,
      },
    ]
    const staleBase = { ...emptySessionSnapshot(), input: 500, cost: 0 }
    createRoot((dispose) => {
      const m = useCacheHitMetrics({
        theme: () => ({}),
        display: DEFAULT_DISPLAY,
        messages: () => [],
        metricMessages: () => history,
        main: () => staleBase,
        subAgents: () => [],
        providers: () => [],
        dynamicPricing: DEFAULT_PLUGIN_CONFIG.dynamicPricing,
        layout: createPanelLayout({ border: () => true }),
        firstPartTime: () => new Map(),
      })
      expect(m.main().cost).toBe(0.25)
      expect(m.main().reasoning).toBe(3)
      expect(m.main().cacheWrite).toBe(7)
      expect(m.blendedMain().cost).toBe(0.25)
      dispose()
    })
  })

  test("incomplete history keeps a dominating base but still wins when it proves the base stale", () => {
    const history: AssistantMessage[] = [
      {
        id: "m1",
        role: "assistant",
        modelID: "alpha",
        providerID: "prov",
        time: { created: 1_000, completed: 2_000 },
        tokens: { input: 100, output: 20, cache: { read: 900, write: 0 } },
        cost: 0.25,
      },
    ]
    const dominatingBase = { ...emptySessionSnapshot(), input: 500, output: 30, cacheRead: 1000, cost: 0.5 }
    const staleBase = { ...emptySessionSnapshot(), input: 500, output: 10, cacheRead: 100, cost: 0.5 }
    for (const status of ["capped", "unavailable"] as const) {
      createRoot((dispose) => {
        const dominating = useCacheHitMetrics({
          theme: () => ({}),
          display: DEFAULT_DISPLAY,
          messages: () => [],
          metricMessages: () => history,
          metricMessageStatus: () => status,
          main: () => dominatingBase,
          subAgents: () => [],
          providers: () => [],
          dynamicPricing: DEFAULT_PLUGIN_CONFIG.dynamicPricing,
          layout: createPanelLayout({ border: () => true }),
          firstPartTime: () => new Map(),
        })
        expect(dominating.main().cacheRead).toBe(1000)
        expect(dominating.main().cost).toBe(0.5)

        const stale = useCacheHitMetrics({
          theme: () => ({}),
          display: DEFAULT_DISPLAY,
          messages: () => [],
          metricMessages: () => history,
          metricMessageStatus: () => status,
          main: () => staleBase,
          subAgents: () => [],
          providers: () => [],
          dynamicPricing: DEFAULT_PLUGIN_CONFIG.dynamicPricing,
          layout: createPanelLayout({ border: () => true }),
          firstPartTime: () => new Map(),
        })
        expect(stale.main().output).toBe(20)
        expect(stale.main().cacheRead).toBe(900)
        expect(stale.main().cost).toBe(0.25)
        dispose()
      })
    }
  })

  test("stale-base fallback uses one session-wide scope for totals, cost, and active model identity", () => {
    const history: AssistantMessage[] = [
      {
        id: "old",
        role: "assistant",
        modelID: "model-a",
        providerID: "prov-a",
        time: { created: 1_000, completed: 2_000 },
        tokens: { input: 0, output: 10, reasoning: 0, cache: { read: 100, write: 0 } },
        cost: 0.1,
      },
      {
        id: "active",
        role: "assistant",
        modelID: "model-b",
        providerID: "prov-b",
        time: { created: 3_000, completed: 4_000 },
        tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0.5,
      },
    ]
    const staleBase = { ...emptySessionSnapshot(), input: 1, cost: 0 }
    createRoot((dispose) => {
      const m = useCacheHitMetrics({
        theme: () => ({}),
        display: DEFAULT_DISPLAY,
        messages: () => [],
        metricMessages: () => history,
        main: () => staleBase,
        subAgents: () => [],
        providers: () => [],
        dynamicPricing: DEFAULT_PLUGIN_CONFIG.dynamicPricing,
        layout: createPanelLayout({ border: () => true }),
        firstPartTime: () => new Map(),
      })
      expect(m.main().model).toBe("model-b")
      expect(m.main().input).toBe(100)
      expect(m.main().cacheRead).toBe(100)
      expect(m.main().cost).toBe(0.6)
      expect(m.blendedMain().cost).toBe(0.6)
      expect(m.sessionPct()).toBe("50.0%")
      dispose()
    })
  })

  test("keeps session.get() for genuinely input-only sessions when messages also have no output or cacheRead", () => {
    const history: AssistantMessage[] = [
      {
        id: "m1",
        role: "assistant",
        modelID: "alpha",
        providerID: "prov",
        time: { created: 1_000, completed: 2_000 },
        tokens: { input: 100, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    ]
    const inputOnlyBase = {
      ...emptySessionSnapshot(),
      input: 500,
      output: 0,
      cacheRead: 0,
    }

    createRoot((dispose) => {
      const m = useCacheHitMetrics({
        theme: () => ({}),
        display: DEFAULT_DISPLAY,
        messages: () => [],
        metricMessages: () => history,
        main: () => inputOnlyBase,
        subAgents: () => [],
        providers: () => [],
        dynamicPricing: DEFAULT_PLUGIN_CONFIG.dynamicPricing,
        layout: createPanelLayout({ border: () => true }),
        firstPartTime: () => new Map(),
      })

      expect(m.main().input).toBe(500)
      dispose()
    })
  })

  describe("context-tier pricing (latestContextTokens)", () => {
    const tieredProviders: ProviderInfo[] = [
      {
        id: "openai",
        models: {
          "gpt-5.6": {
            cost: {
              input: 2.5,
              output: 15,
              cache: { read: 0.25, write: 0 },
              context_over_200k: {
                input: 5,
                output: 30,
                cache: { read: 0.5, write: 0 },
              },
            },
          },
        },
      },
    ]

    function pricingTierFor(history: AssistantMessage[], base = emptySessionSnapshot()) {
      let tier: "base" | "over" | undefined
      createRoot((dispose) => {
        const m = useCacheHitMetrics({
          theme: () => ({}),
          display: DEFAULT_DISPLAY,
          messages: () => [],
          metricMessages: () => history,
          main: () => base,
          subAgents: () => [],
          providers: () => tieredProviders,
          dynamicPricing: DEFAULT_PLUGIN_CONFIG.dynamicPricing,
          layout: createPanelLayout({ border: () => true }),
          firstPartTime: () => new Map(),
        })
        tier = m.pricing().contextTier
        dispose()
      })
      return tier
    }

    test("cumulative 2x150k turns stay in base tier", () => {
      const history: AssistantMessage[] = [
        {
          id: "m1",
          role: "assistant",
          providerID: "openai",
          modelID: "gpt-5.6",
          tokens: { input: 50_000, output: 1_000, cache: { read: 100_000, write: 0 } },
        },
        {
          id: "m2",
          role: "assistant",
          providerID: "openai",
          modelID: "gpt-5.6",
          tokens: { input: 50_000, output: 1_000, cache: { read: 100_000, write: 0 } },
        },
      ]
      expect(pricingTierFor(history)).toBe("base")
    })

    test("ACP multi-step turn with contextTokens <= 200k stays in base tier", () => {
      const history: AssistantMessage[] = [
        {
          id: "m1",
          role: "assistant",
          providerID: "openai",
          modelID: "gpt-5.6",
          tokens: { input: 100_000, output: 2_000, cache: { read: 250_000, write: 0 } },
          contextTokens: 90_000,
        },
      ]
      expect(pricingTierFor(history)).toBe("base")
    })

    test("zero-billing interrupted ACP turn with contextTokens > 200k selects over tier", () => {
      const history: AssistantMessage[] = [
        {
          id: "m1",
          role: "assistant",
          providerID: "openai",
          modelID: "gpt-5.6",
          tokens: { input: 50_000, output: 500, cache: { read: 0, write: 0 } },
        },
        {
          id: "m2",
          role: "assistant",
          providerID: "openai",
          modelID: "gpt-5.6",
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          cost: 0,
          contextTokens: 337_161,
        },
      ]
      expect(pricingTierFor(history)).toBe("over")
    })

    test("includes cache.write when crossing the 200k context tier threshold", () => {
      const history: AssistantMessage[] = [
        {
          id: "m1",
          role: "assistant",
          providerID: "openai",
          modelID: "gpt-5.6",
          tokens: { input: 150_000, output: 1_000, cache: { read: 40_000, write: 20_000 } },
        },
      ]
      expect(pricingTierFor(history)).toBe("over")
    })

    test("falls back to main().input + main().cacheRead + main().cacheWrite when no messages exist", () => {
      const base = {
        ...emptySessionSnapshot(),
        providerID: "openai",
        model: "gpt-5.6",
        input: 150_000,
        cacheRead: 40_000,
        cacheWrite: 20_000,
      }
      expect(pricingTierFor([], base)).toBe("over")
    })
  })

  test("preserves pre-load cost:0 input aggregate when messages are empty, and rejects stub only on tokenless replay", () => {
    const contextStub = {
      ...emptySessionSnapshot(),
      input: 261_300,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
    }
    const tokenlessReplay: AssistantMessage[] = [
      {
        id: "hist_1",
        role: "assistant",
        modelID: "gemini-4-neon-high",
        providerID: "gemini-4-neon-high",
        finish: "stop",
        time: { created: 1_000, completed: 1_000 },
      },
    ]
    const contextTokensOnly: AssistantMessage[] = [
      {
        id: "ctx_1",
        role: "assistant",
        modelID: "gemini-4-neon-high",
        providerID: "acp",
        contextTokens: 240_000,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0,
        time: { created: 1_000, completed: 1_500 },
      },
    ]

    createRoot((dispose) => {
      // Initial pre-load render (messages = []) preserves cost:0 input-only aggregate (free/unpriced models).
      const mEmpty = useCacheHitMetrics({
        theme: () => ({}),
        display: DEFAULT_DISPLAY,
        messages: () => [],
        metricMessages: () => [],
        main: () => contextStub,
        subAgents: () => [],
        providers: () => [],
        dynamicPricing: DEFAULT_PLUGIN_CONFIG.dynamicPricing,
        layout: createPanelLayout({ border: () => true }),
        firstPartTime: () => new Map(),
      })
      expect(mEmpty.main().input).toBe(261_300)
      expect(mEmpty.hasData()).toBe(true)

      // Completed tokenless replay corroborates the context stub -> rejected.
      const mReplay = useCacheHitMetrics({
        theme: () => ({}),
        display: DEFAULT_DISPLAY,
        messages: () => [],
        metricMessages: () => tokenlessReplay,
        main: () => contextStub,
        subAgents: () => [],
        providers: () => [],
        dynamicPricing: DEFAULT_PLUGIN_CONFIG.dynamicPricing,
        layout: createPanelLayout({ border: () => true }),
        firstPartTime: () => new Map(),
      })
      expect(mReplay.main().input).toBe(0)
      expect(mReplay.mainHasStats()).toBe(false)
      expect(mReplay.hasData()).toBe(false)
      expect(mReplay.sessionPct()).toBe("-")

      // Zero-billing contextTokens-only session still reports hasData() === true and pricing tier.
      const mCtxOnly = useCacheHitMetrics({
        theme: () => ({}),
        display: DEFAULT_DISPLAY,
        messages: () => [],
        metricMessages: () => contextTokensOnly,
        main: () => emptySessionSnapshot(),
        subAgents: () => [],
        providers: () => [
          {
            id: "acp",
            models: {
              "gemini-4-neon-high": {
                cost: {
                  input: 1,
                  output: 2,
                  cache: { read: 0.1, write: 0 },
                  context_over_200k: { input: 2, output: 4, cache: { read: 0.2, write: 0 } },
                },
              },
            },
          },
        ],
        dynamicPricing: DEFAULT_PLUGIN_CONFIG.dynamicPricing,
        layout: createPanelLayout({ border: () => true }),
        firstPartTime: () => new Map(),
      })
      expect(mCtxOnly.hasData()).toBe(true)
      expect(mCtxOnly.pricing().contextTier).toBe("over")
      dispose()
    })
  })
})
