import { describe, expect, test } from "bun:test"
import { genHTML } from "../scripts/timeline-dashboard.ts"
import type { CostDisplayEmbed } from "../src/format-cost.ts"

const DEFAULT_COST: CostDisplayEmbed = {
  currency: "CNY",
  costUnit: "USD",
  rate: 6.77,
  symbol: "¥",
  decimals: 3,
  minDisplay: 0.01,
  chartLabel: "Cost (¥)",
  costNote: "JSONL cost is USD; displayed as CNY @ 6.77",
}

const PLACEHOLDER_TOKENS = [
  "TMPL_LIVE_BAR",
  "TMPL_DATA",
  "TMPL_LIVE_MODE",
  "TMPL_INITIAL_ETAG",
  "TMPL_INITIAL_CURSOR",
  "TMPL_COST",
]

function rec(index: number, token: string): Record<string, unknown> {
  const createdAt = `2026-01-01T10:00:${String(index).padStart(2, "0")}.000+08:00`
  return {
    schema: 1,
    recordedAt: createdAt,
    sessionId: `ses_${token}`,
    rootSessionId: token,
    scope: "main",
    messageKey: `key_${token}`,
    modelId: token,
    created: createdAt,
    isComplete: true,
    input: 100,
    output: 20,
    reasoning: 0,
    cacheRead: 80,
    cacheWrite: 0,
    cost: 0.05,
    hitPercent: 44.4,
    skippedForHit: false,
  }
}

describe("genHTML placeholder substitution", () => {
  test("user fields containing later placeholder tokens render without throwing", () => {
    const records = PLACEHOLDER_TOKENS.map((token, i) => rec(i, token))
    const cases: Array<{
      options?: Parameters<typeof genHTML>[2]
      liveMode: string
      etagLine: string
      cursorLine: string
    }> = [
      {
        options: undefined,
        liveMode: "false",
        etagLine: "var INITIAL_ETAG = null",
        cursorLine: "var INITIAL_CURSOR = null",
      },
      {
        options: { live: true, initialEtag: '"e1"', initialCursor: "inst:1:0" },
        liveMode: "true",
        etagLine: 'var INITIAL_ETAG = "\\"e1\\""',
        cursorLine: 'var INITIAL_CURSOR = "inst:1:0"',
      },
    ]

    for (const { options, liveMode, etagLine, cursorLine } of cases) {
      const html = genHTML(records as never, DEFAULT_COST, options)

      expect(html).toContain(`var LIVE_MODE = ${liveMode}\n`)
      expect(html).toContain(etagLine)
      expect(html).toContain(cursorLine)
      expect(html).toContain('var COST_DISPLAY = ensureCostDisplay({"currency":"CNY"')
      expect(html).not.toContain("ensureCostDisplay(TMPL_COST)")
      expect(html).not.toContain("var LIVE_MODE = TMPL_LIVE_MODE")

      const dataMatch = html.match(/var RAW_DATA = (.*)\nvar LIVE_MODE =/)
      expect(dataMatch).toBeTruthy()
      const embedded = JSON.parse(dataMatch![1]) as Array<{ modelId: string }>
      expect(embedded.map((r) => r.modelId)).toEqual(PLACEHOLDER_TOKENS)
    }
  })

  test("static and live modes still render ordinary records unchanged", () => {
    const plain = rec(0, "normal-model")
    const staticHtml = genHTML([plain as never], DEFAULT_COST)
    expect(staticHtml).toContain("var LIVE_MODE = false")
    expect(staticHtml).not.toContain('id="btnRefresh"')
    expect(staticHtml).toContain('"modelId":"normal-model"')

    const liveHtml = genHTML([plain as never], DEFAULT_COST, {
      live: true,
      initialEtag: '"tag"',
      initialCursor: "id:1:0",
    })
    expect(liveHtml).toContain("var LIVE_MODE = true")
    expect(liveHtml).toContain('id="btnRefresh"')
    expect(liveHtml).toContain('"modelId":"normal-model"')
  })
})
