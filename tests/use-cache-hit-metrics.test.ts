import { describe, expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { useCacheHitMetrics } from "../src/use-cache-hit-metrics.ts"
import { DEFAULT_DISPLAY, DEFAULT_PLUGIN_CONFIG } from "../src/plugin-config.ts"
import { emptySessionSnapshot } from "../src/stats.ts"
import { createPanelLayout } from "../src/tui-panel/use-panel-layout.ts"
import type { AssistantMessage } from "../src/types.ts"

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
})
