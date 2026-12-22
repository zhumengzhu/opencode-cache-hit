import { describe, test, expect } from "bun:test"
import {
  lookupModelCost,
  computePricing,
  computeSubsSaved,
  computeSessionPricing,
  latestContextTokens,
  resolveShownSessionCost,
  EMPTY_PRICING,
  EMPTY_SESSION_PRICING,
} from "../src/pricing.ts"
import type { ProviderInfo, SubAgentSummary } from "../src/types.ts"

const MOCK_PROVIDERS: ProviderInfo[] = [
  {
    id: "anthropic",
    models: {
      "claude-sonnet-4-20250514": {
        cost: { input: 3, output: 15, cache: { read: 0.3, write: 3.75 } },
      },
    },
  },
  {
    id: "openai",
    models: {
      "gpt-4o": {
        cost: { input: 5, output: 15, cache: { read: 2.5, write: 5 } },
      },
    },
  },
]

describe("lookupModelCost", () => {
  test("finds matching provider + model", () => {
    const cost = lookupModelCost(MOCK_PROVIDERS, "anthropic", "claude-sonnet-4-20250514")
    expect(cost).not.toBeNull()
    expect(cost!.input).toBe(3)
    expect(cost!.cache.read).toBe(0.3)
  })

  test("returns null for unknown provider", () => {
    expect(lookupModelCost(MOCK_PROVIDERS, "unknown", "claude-sonnet-4-20250514")).toBeNull()
  })

  test("returns null for unknown model", () => {
    expect(lookupModelCost(MOCK_PROVIDERS, "anthropic", "nonexistent")).toBeNull()
  })

  test("returns null when providerID is undefined", () => {
    expect(lookupModelCost(MOCK_PROVIDERS, undefined, "claude-sonnet-4-20250514")).toBeNull()
  })

  test("returns null when modelID is undefined", () => {
    expect(lookupModelCost(MOCK_PROVIDERS, "anthropic", undefined)).toBeNull()
  })

  test("returns null for empty providers array", () => {
    expect(lookupModelCost([], "anthropic", "claude-sonnet-4-20250514")).toBeNull()
  })
})

describe("computePricing", () => {
  test("computes rates and saved correctly", () => {
    const result = computePricing(MOCK_PROVIDERS, "anthropic", "claude-sonnet-4-20250514", 1_000_000)
    expect(result.inputRate).toBe(3)
    expect(result.outputRate).toBe(15)
    expect(result.cacheReadRate).toBe(0.3)
    expect(result.cacheWriteRate).toBe(3.75)
    // saved = (3 - 0.3) * 1_000_000 / 1_000_000 = 2.7
    expect(result.saved).toBeCloseTo(2.7, 10)
  })

  test("returns EMPTY_PRICING when provider not found", () => {
    expect(computePricing(MOCK_PROVIDERS, "missing", "x", 500_000)).toEqual(EMPTY_PRICING)
  })

  test("returns EMPTY_PRICING when providers is empty", () => {
    expect(computePricing([], "anthropic", "claude-sonnet-4-20250514", 100)).toEqual(EMPTY_PRICING)
  })

  test("saved is 0 when cacheReadRate >= inputRate", () => {
    const providers: ProviderInfo[] = [
      {
        id: "weird",
        models: {
          "model-x": {
            cost: { input: 1, output: 5, cache: { read: 2, write: 1 } },
          },
        },
      },
    ]
    const result = computePricing(providers, "weird", "model-x", 500_000)
    expect(result.saved).toBe(0)
    expect(result.inputRate).toBe(1)
    expect(result.cacheReadRate).toBe(2)
  })

  test("saved scales with cacheRead count", () => {
    const half = computePricing(MOCK_PROVIDERS, "anthropic", "claude-sonnet-4-20250514", 500_000)
    const full = computePricing(MOCK_PROVIDERS, "anthropic", "claude-sonnet-4-20250514", 1_000_000)
    expect(full.saved).toBeCloseTo(half.saved * 2, 10)
  })

  test("saved is 0 when cacheRead is 0", () => {
    const result = computePricing(MOCK_PROVIDERS, "anthropic", "claude-sonnet-4-20250514", 0)
    expect(result.saved).toBe(0)
  })
})

describe("computeSubsSaved", () => {
  test("sums saved across multiple sub-agents", () => {
    const subs: SubAgentSummary[] = [
      { id: "a", model: "claude-sonnet-4-20250514", providerID: "anthropic", cost: 0.1, input: 100, output: 50, reasoning: 0, cacheRead: 1_000_000, cacheWrite: 0 },
      { id: "b", model: "gpt-4o", providerID: "openai", cost: 0.2, input: 200, output: 100, reasoning: 0, cacheRead: 1_000_000, cacheWrite: 0 },
    ]
    const result = computeSubsSaved(subs, MOCK_PROVIDERS)
    // a: (3 - 0.3) * 1M / 1M = 2.7
    // b: (5 - 2.5) * 1M / 1M = 2.5
    expect(result).toBeCloseTo(5.2, 10)
  })

  test("returns 0 for empty subs", () => {
    expect(computeSubsSaved([], MOCK_PROVIDERS)).toBe(0)
  })

  test("returns 0 when providers is empty", () => {
    const subs: SubAgentSummary[] = [
      { id: "a", model: "claude-sonnet-4-20250514", providerID: "anthropic", cost: 0.1, input: 100, output: 50, reasoning: 0, cacheRead: 1_000_000, cacheWrite: 0 },
    ]
    expect(computeSubsSaved(subs, [])).toBe(0)
  })

  test("skips subs with unknown provider", () => {
    const subs: SubAgentSummary[] = [
      { id: "a", model: "claude-sonnet-4-20250514", providerID: "anthropic", cost: 0.1, input: 100, output: 50, reasoning: 0, cacheRead: 1_000_000, cacheWrite: 0 },
      { id: "b", model: "unknown-model", providerID: "missing", cost: 0.2, input: 200, output: 100, reasoning: 0, cacheRead: 1_000_000, cacheWrite: 0 },
    ]
    const result = computeSubsSaved(subs, MOCK_PROVIDERS)
    expect(result).toBeCloseTo(2.7, 10)
  })

  test("prefers sub.contextTokens over cumulative input + cacheRead for >200k tiering", () => {
    const providers: ProviderInfo[] = [
      {
        id: "openai",
        models: {
          "gpt-5.6": {
            cost: {
              input: 1.0,
              output: 3.0,
              cache: { read: 0.1, write: 0 },
              context_over_200k: { input: 2.0, output: 6.0, cache: { read: 0.2, write: 0 } },
            },
          },
        },
      },
    ]
    const subs: SubAgentSummary[] = [
      {
        id: "s-tiered",
        model: "gpt-5.6",
        providerID: "openai",
        cost: 0,
        input: 100_000,
        output: 10_000,
        reasoning: 0,
        cacheRead: 250_000,
        cacheWrite: 0,
        contextTokens: 90_000,
      },
    ]
    // Base tier savings: 250_000 * (1.0 - 0.1) / 1M = 0.225 (over tier would be 0.45).
    expect(computeSubsSaved(subs, providers)).toBeCloseTo(0.225, 10)
  })
})

describe("latestContextTokens", () => {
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

  test("falls back to input + cache.read on non-ACP turns", () => {
    const result = latestContextTokens(
      [
        {
          role: "assistant",
          tokens: { input: 12_000, output: 500, cache: { read: 48_000, write: 1_000 } },
        },
      ],
      999_999,
    )
    expect(result).toBe(60_000)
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

  test("returns fallback when no message has positive context occupancy", () => {
    expect(latestContextTokens([], 42_000)).toBe(42_000)
    expect(
      latestContextTokens(
        [{ role: "assistant", tokens: { input: 0, output: 10, cache: { read: 0, write: 0 } } }],
        42_000,
      ),
    ).toBe(42_000)
  })
})

describe("computeSessionPricing", () => {
  test("uses each message model and reports net cache value", () => {
    const result = computeSessionPricing([
      {
        role: "assistant",
        providerID: "anthropic",
        modelID: "claude-sonnet-4-20250514",
        tokens: { input: 1_000_000, cache: { read: 1_000_000, write: 1_000_000 } },
      },
      {
        role: "assistant",
        providerID: "openai",
        modelID: "gpt-4o",
        tokens: { input: 1_000_000, cache: { read: 1_000_000 } },
      },
    ], MOCK_PROVIDERS)
    expect(result.counted).toBe(2)
    expect(result.readSavings).toBeCloseTo(5.2, 10)
    expect(result.writePremium).toBeCloseTo(0.75, 10)
    expect(result.netCacheValue).toBeCloseTo(4.45, 10)
  })

  test("can report a negative cache value when writes exceed read savings", () => {
    const result = computeSessionPricing([
      {
        role: "assistant",
        providerID: "anthropic",
        modelID: "claude-sonnet-4-20250514",
        tokens: { cache: { write: 1_000_000 } },
      },
    ], MOCK_PROVIDERS)
    expect(result.netCacheValue).toBeCloseTo(-0.75, 10)
  })

  test("excludes compaction messages", () => {
    const result = computeSessionPricing([
      { role: "assistant", agent: "compaction", providerID: "anthropic", modelID: "claude-sonnet-4-20250514", tokens: { input: 1_000_000 } },
    ], MOCK_PROVIDERS)
    expect(result.counted).toBe(0)
    expect(result.cost).toBe(0)
  })

  test("reports messages with missing rates as unpriced", () => {
    const result = computeSessionPricing([
      {
        role: "assistant",
        providerID: "missing",
        modelID: "unknown",
        cost: 1,
        tokens: { input: 1_000_000 },
      },
    ], MOCK_PROVIDERS)
    expect(result.counted).toBe(0)
    expect(result.unpriced).toBe(1)
  })

  test("bills reasoning tokens at output rate including reasoning-only turns", () => {
    // Anthropic claude-sonnet-4: input=3, output=15, cache.read=0.3, cache.write=3.75 per 1M
    const result = computeSessionPricing([
      {
        role: "assistant",
        providerID: "anthropic",
        modelID: "claude-sonnet-4-20250514",
        tokens: { input: 1_000_000, output: 100_000, reasoning: 200_000 },
      },
      {
        role: "assistant",
        providerID: "anthropic",
        modelID: "claude-sonnet-4-20250514",
        tokens: { input: 0, output: 0, reasoning: 100_000 },
      },
    ], MOCK_PROVIDERS)
    // Turn 1: 3 + (0.1 + 0.2) * 15 = 7.5
    // Turn 2: 0.1 * 15 = 1.5
    expect(result.counted).toBe(2)
    expect(result.cost).toBeCloseTo(9.0, 10)
  })

  test("uses single-step contextTokens instead of multi-step cumulative input+cacheRead for >200k tiering", () => {
    const providers = [
      {
        id: "acp",
        models: {
          "gemini-4-neon": {
            cost: {
              input: 1.0,
              output: 5.0,
              cache: { read: 0.1, write: 0 },
              context_over_200k: {
                input: 2.0,
                output: 10.0,
                cache: { read: 0.2, write: 0 },
              },
              contextThreshold: 200_000,
            },
          },
        },
      },
    ]
    const result = computeSessionPricing(
      [
        {
          role: "assistant",
          providerID: "acp",
          modelID: "gemini-4-neon",
          // Multi-step ACP turn: cumulative input+cacheRead = 1,475,000 (>200k),
          // but actual context window occupancy is 89,672 (<200k).
          contextTokens: 89_672,
          tokens: {
            input: 75_000,
            output: 4_000,
            reasoning: 1_000,
            cache: { read: 1_400_000, write: 0 },
          },
        },
      ],
      providers,
      { enabled: true, timezone: "UTC", schedule: [], contextThreshold: 200_000, providers: {} },
    )
    // Base tier: (75k * 1.0 + 5k * 5.0 + 1.4M * 0.1) / 1M = 0.075 + 0.025 + 0.14 = 0.24
    // Over-200k tier would be 0.48.
    expect(result.cost).toBeCloseTo(0.24, 6)
  })
})

describe("resolveShownSessionCost", () => {
  test("returns recomputed cost when unpriced > 0 but OpenCode blendedCost is 0 (e.g. mixed acp session)", () => {
    expect(
      resolveShownSessionCost(
        { ...EMPTY_SESSION_PRICING, cost: 0.25, counted: 2, unpriced: 1, dynamic: true },
        0,
      ),
    ).toBe(0.25)
  })

  test("falls back to OpenCode blendedCost when unpriced > 0 and blendedCost > 0", () => {
    expect(
      resolveShownSessionCost(
        { ...EMPTY_SESSION_PRICING, cost: 0.25, counted: 2, unpriced: 1, dynamic: true },
        0.5,
      ),
    ).toBe(0.5)
  })

  test("uses recomputed cost when all messages are priced and dynamic", () => {
    expect(
      resolveShownSessionCost(
        { ...EMPTY_SESSION_PRICING, cost: 0.25, counted: 2, unpriced: 0, dynamic: true },
        0.5,
      ),
    ).toBe(0.25)
  })
})
