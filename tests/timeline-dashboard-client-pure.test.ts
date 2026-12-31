import { describe, expect, test } from "bun:test"
import {
  computeDayStepTargets,
  computeHeatmapAnchorEnd,
  isValidDayStr,
  recordDayStr,
  shiftDateStr,
  uniqueSortedDates,
} from "../scripts/timeline-dashboard/date-utils.ts"
import { buildHeatmapView } from "../scripts/timeline-dashboard/heatmap.ts"
import { mergeDeltaRecords } from "../scripts/timeline-dashboard/live.ts"
import {
  MAX_CHART_POINTS,
  aggregateHeatmapDays,
  buildChartSeries,
  ensureCostDisplay,
  fmtCost,
  heatmapHitLevel,
} from "../scripts/timeline-dashboard/metrics.ts"
import { formatSubtitleText, renderModelMixView, renderSummaryHtml } from "../scripts/timeline-dashboard/summary.ts"
import { renderDetailTableHtml, sortDetailRows } from "../scripts/timeline-dashboard/tables.ts"
import type { LlmCallRecord } from "../src/timeline/types.ts"

function sampleRecord(over: Partial<LlmCallRecord> = {}): LlmCallRecord {
  return {
    schema: 1,
    producer: "opencode/1.18.0",
    recordedAt: "2026-06-15T10:00:00.000Z",
    sessionId: "ses_1",
    rootSessionId: "ses_1",
    scope: "main",
    messageKey: "ses_1:msg_1",
    providerId: "anthropic",
    modelId: "claude-sonnet-4-5",
    created: "2026-06-15T10:00:00.000Z",
    completedAt: "2026-06-15T10:00:01.000Z",
    durationMs: 1000,
    isComplete: true,
    input: 100,
    output: 50,
    reasoning: 10,
    cacheRead: 200,
    cacheWrite: 0,
    cost: 0.02,
    hitPercent: 66.7,
    skippedForHit: false,
    skippedForMetrics: false,
    ...over,
  }
}

describe("timeline-dashboard/date-utils (pure TS)", () => {
  test("computeDayStepTargets enforces static maxDay cap, live today cap, and single-day < minDay jump", () => {
    expect(
      computeDayStepTargets({
        df: "2026-01-01",
        dt: "2026-01-10",
        fullMinDate: "2026-01-01",
        fullMaxDate: "2026-01-10",
        liveMode: false,
        today: "2026-06-01",
      }),
    ).toEqual({ prev: "2026-01-10", next: null })

    expect(
      computeDayStepTargets({
        df: "2025-12-01",
        dt: "2025-12-01",
        fullMinDate: "2026-01-01",
        fullMaxDate: "2026-01-10",
        liveMode: false,
        today: "2026-06-01",
      }),
    ).toEqual({ prev: null, next: "2026-01-01" })

    expect(
      computeDayStepTargets({
        df: "2026-05-31",
        dt: "2026-05-31",
        fullMinDate: "2026-05-01",
        fullMaxDate: "2026-05-31",
        liveMode: true,
        today: "2026-06-01",
      }),
    ).toEqual({ prev: "2026-05-30", next: "2026-06-01" })
  })

  test("computeDayStepTargets keeps < enabled on All when all data dates are in the future (minDay > today)", () => {
    for (const liveMode of [false, true]) {
      expect(
        computeDayStepTargets({
          df: "2027-01-01",
          dt: "2027-01-10",
          fullMinDate: "2027-01-01",
          fullMaxDate: "2027-01-10",
          liveMode,
          today: "2026-12-28",
        }),
      ).toEqual({ prev: "2027-01-10", next: null })

      expect(
        computeDayStepTargets({
          df: "2027-01-01",
          dt: "2027-01-05",
          fullMinDate: "2027-01-01",
          fullMaxDate: "2027-01-10",
          liveMode,
          today: "2026-12-28",
        }),
      ).toEqual({ prev: "2027-01-05", next: "2027-01-06" })

      expect(
        computeDayStepTargets({
          df: "",
          dt: "",
          fullMinDate: "2027-01-01",
          fullMaxDate: "2027-01-10",
          liveMode,
          today: "2026-12-28",
        }),
      ).toEqual({ prev: "2027-01-10", next: null })

      expect(
        computeDayStepTargets({
          df: "2027-01-01",
          dt: "2027-02-01",
          fullMinDate: "2027-01-01",
          fullMaxDate: "2027-01-10",
          liveMode,
          today: "2026-12-28",
        }),
      ).toEqual({ prev: "2027-01-10", next: null })

      expect(
        computeDayStepTargets({
          df: "2027-01-05",
          dt: "2027-01-05",
          fullMinDate: "2027-01-05",
          fullMaxDate: "2027-01-05",
          liveMode,
          today: "2026-12-28",
        }),
      ).toEqual({ prev: null, next: null })

      expect(
        computeDayStepTargets({
          df: "2026-12-28",
          dt: "2026-12-29",
          fullMinDate: "2027-01-01",
          fullMaxDate: "2027-01-10",
          liveMode,
          today: "2026-12-28",
        }),
      ).toEqual({ prev: null, next: "2027-01-01" })

      expect(
        computeDayStepTargets({
          df: "2026-12-28",
          dt: "2026-12-30",
          fullMinDate: "2026-12-28",
          fullMaxDate: "2026-12-30",
          liveMode,
          today: "2026-12-28",
        }),
      ).toEqual({ prev: "2026-12-30", next: null })

      expect(
        computeDayStepTargets({
          df: "2026-12-28",
          dt: "2026-12-28",
          fullMinDate: "2026-12-28",
          fullMaxDate: "2026-12-30",
          liveMode,
          today: "2026-12-28",
        }),
      ).toEqual({ prev: null, next: "2026-12-29" })

      expect(
        computeDayStepTargets({
          df: "2026-12-28",
          dt: "2026-12-28",
          fullMinDate: "2027-01-01",
          fullMaxDate: "2027-01-10",
          liveMode,
          today: "2026-12-28",
        }),
      ).toEqual({ prev: null, next: "2027-01-01" })
    }
  })

  test("computeHeatmapAnchorEnd anchors static exports to fullMaxDate and recent live exports to today", () => {
    expect(
      computeHeatmapAnchorEnd({
        hasRecords: true,
        fullMaxDate: "2026-12-02",
        liveMode: false,
        today: "2026-12-28",
      }),
    ).toBe("2026-12-02")

    expect(
      computeHeatmapAnchorEnd({
        hasRecords: true,
        fullMaxDate: "2026-12-20",
        liveMode: true,
        today: "2026-12-28",
      }),
    ).toBe("2026-12-28")

    expect(
      computeHeatmapAnchorEnd({
        hasRecords: true,
        fullMaxDate: "zzzz",
        liveMode: false,
        today: "2026-12-28",
      }),
    ).toBe("2026-12-28")
  })

  test("recordDayStr, shiftDateStr, and uniqueSortedDates handle malformed inputs cleanly", () => {
    expect(isValidDayStr("2024-02-29")).toBe(true)
    expect(isValidDayStr("2026-02-29")).toBe(false)
    expect(isValidDayStr({ toString: () => "2026-01-01" } as unknown as string)).toBe(false)
    expect(isValidDayStr(Symbol("x") as unknown as string)).toBe(false)
    expect(shiftDateStr("2026-03-01", -1)).toBe("2026-02-28")
    expect(recordDayStr({ created: "__proto__" })).toBe("")
    expect(recordDayStr({ created: "2026-06-15 10:00:00" })).toBe("")
    expect(recordDayStr({ created: "2026-06-15T10:00:00Z" })).toBe("2026-06-15")
    expect(
      uniqueSortedDates([
        { created: "2026-06-16T01:00:00Z" },
        { created: "zzzz" },
        { created: "2026-06-15T10:00:00Z" },
        { created: "2026-06-15T12:00:00Z" },
      ]),
    ).toEqual(["2026-06-15", "2026-06-16"])
  })
})

describe("timeline-dashboard/metrics (pure TS)", () => {
  test("buildChartSeries downsamples >500 records without sawtooth distortion and preserves 1:1 <=500", () => {
    const cost = ensureCostDisplay({ currency: "USD", costUnit: "USD", rate: 1, symbol: "$", decimals: 3, minDisplay: 0.01 })
    const uniform750 = Array.from({ length: 750 }, (_, i) =>
      sampleRecord({
        messageKey: `m_${i}`,
        created: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
        input: 1000,
        output: 200,
        reasoning: 50,
        cacheRead: 3000,
        cacheWrite: 0,
      }),
    )
    const series = buildChartSeries(uniform750, cost)
    expect(series.labels).toHaveLength(MAX_CHART_POINTS)
    expect(Math.min(...series.dIn)).toBe(1000)
    expect(Math.max(...series.dIn)).toBe(1000)
    expect(Math.min(...series.dOut)).toBe(250)
    expect(Math.max(...series.dOut)).toBe(250)
  })

  test("aggregateHeatmapDays uses Map safely against __proto__ and computes hit levels", () => {
    const { byDay, totals } = aggregateHeatmapDays(
      [
        sampleRecord({ created: "2026-06-15T10:00:00Z", hitPercent: 95 }),
        sampleRecord({ created: "__proto__" }),
        sampleRecord({ created: "zzzz" }),
      ],
      "2026-06-01",
      "2026-06-30",
    )
    expect(byDay.size).toBe(1)
    expect(totals.activeDays).toBe(1)
    expect(totals.calls).toBe(1)
    expect(heatmapHitLevel(byDay.get("2026-06-15"))).toBe(4)
    expect(("calls" in Object.prototype)).toBe(false)
    expect(fmtCost(0.02, ensureCostDisplay({ rate: 1, symbol: "$", decimals: 2, minDisplay: 0.01 }))).toBe("~$0.02")
  })
})

describe("timeline-dashboard/heatmap & tables (pure TS)", () => {
  test("buildHeatmapView renders deterministic grid without NaN cells and summarizes active days", () => {
    const cost = ensureCostDisplay({ rate: 1, symbol: "$", decimals: 2, minDisplay: 0.01 })
    const view = buildHeatmapView({
      baseData: [
        sampleRecord({ created: "2026-06-15T10:00:00Z", input: 1000, output: 200, reasoning: 0, cacheRead: 800 }),
        sampleRecord({ created: "__proto__" }),
      ],
      hasRecords: true,
      fullMaxDate: "2026-06-15",
      liveMode: false,
      metric: "tokens",
      df: "2026-06-15",
      dt: "2026-06-15",
      isSingleDay: true,
      hasRangeFilter: true,
      cost,
      today: "2026-06-20",
    })
    expect(view.gridHtml).toContain('data-date="2026-06-15"')
    expect(view.gridHtml).toContain("hm-selected")
    expect(view.gridHtml).not.toContain("NaN")
    expect(view.metaText).toContain("1 active day")
    expect(view.metaText).toContain("Peak 2026-06-15")
  })

  test("sortDetailRows places null metrics last in either direction and renderDetailTableHtml preserves open rows", () => {
    const cost = ensureCostDisplay({ rate: 1, symbol: "$", decimals: 2, minDisplay: 0.01 })
    const r1 = sampleRecord({ messageKey: "m1", ttftMs: 500 })
    const r2 = sampleRecord({ messageKey: "m2", ttftMs: undefined })
    const r3 = sampleRecord({ messageKey: "m3", ttftMs: 1200 })

    expect(sortDetailRows([r1, r2, r3], { key: "ttft", dir: -1 }).map((r) => r.messageKey)).toEqual(["m3", "m1", "m2"])
    expect(sortDetailRows([r1, r2, r3], { key: "ttft", dir: 1 }).map((r) => r.messageKey)).toEqual(["m1", "m3", "m2"])
    // Runtime guard prevents prototype keys from invoking Object.prototype methods
    expect(
      sortDetailRows([r1, r2], { key: "toString" as never, dir: 1 }).map((r) => r.messageKey),
    ).toEqual(["m1", "m2"])
    expect(ensureCostDisplay({ decimals: Number.POSITIVE_INFINITY, minDisplay: Number.POSITIVE_INFINITY }).decimals).toBe(3)
    expect(ensureCostDisplay({ decimals: Number.POSITIVE_INFINITY, minDisplay: Number.POSITIVE_INFINITY }).minDisplay).toBe(0.01)
    // Decimals > 100 must fall back to preset so Number.prototype.toFixed never throws RangeError
    const overMax = ensureCostDisplay({ currency: "USD", costUnit: "USD", decimals: 101 })
    expect(overMax.decimals).toBe(4)
    expect(fmtCost(0.5, overMax)).toBe("~$0.5000")
    // Prototype currency/costUnit keys must fall back cleanly instead of resolving Object.prototype
    const protoCost = ensureCostDisplay({ currency: "toString", costUnit: "constructor" })
    expect(protoCost.currency).toBe("CNY")
    expect(protoCost.costUnit).toBe("USD")
    expect(protoCost.symbol).toBe("¥")
    expect(protoCost.decimals).toBe(3)
    expect(fmtCost(1.23456, protoCost)).toMatch(/^~¥/)

    const html = renderDetailTableHtml({
      data: [r1, r2],
      pageSize: 10,
      sort: { key: "created", dir: -1 },
      openDetailKeys: new Set(["m1"]),
      cost,
    })
    expect(html).toContain('class="dr open" data-key="m1"')
    expect(html).toContain('class="dr" data-key="m2"')
  })

  test("mergeDeltaRecords reuses mergeRecordInto, keeps indexByKey consistent after sort, and summary renders cleanly", () => {
    const complete = sampleRecord({ messageKey: "ses_1:m2", isComplete: true, output: 120, created: "2026-06-15T10:02:00.000Z", completedAt: "2026-06-15T10:02:01.000Z", recordedAt: "2026-06-15T10:02:02.000Z" })
    const staleIncomplete = sampleRecord({ messageKey: "ses_1:m2", isComplete: false, output: 10, created: "2026-06-15T10:02:00.000Z", completedAt: "2026-06-15T10:02:01.000Z", recordedAt: "2026-06-15T10:02:05.000Z" })
    const earlier = sampleRecord({ messageKey: "ses_1:m1", isComplete: true, output: 80, created: "2026-06-15T10:01:00.000Z", completedAt: "2026-06-15T10:01:01.000Z", recordedAt: "2026-06-15T10:01:02.000Z" })
    const updatedM2 = sampleRecord({ messageKey: "ses_1:m2", isComplete: true, output: 240, created: "2026-06-15T10:02:00.000Z", completedAt: "2026-06-15T10:02:01.000Z", recordedAt: "2026-06-15T10:02:09.000Z" })
    const records = [complete]
    const index = new Map<string, number>([["ses_1:m2", 0]])

    const ignored = mergeDeltaRecords(records, index, [staleIncomplete])
    expect(ignored.changed).toBe(false)
    expect(records[0]!.output).toBe(120)

    // Out-of-order insert forces sort and must rebuild indexByKey so subsequent update hits m2, not m1
    const inserted = mergeDeltaRecords(records, index, [earlier])
    expect(inserted.changed).toBe(true)
    expect(records.map((r) => r.messageKey)).toEqual(["ses_1:m1", "ses_1:m2"])
    expect(index.get("ses_1:m1")).toBe(0)
    expect(index.get("ses_1:m2")).toBe(1)

    const updated = mergeDeltaRecords(records, index, [updatedM2])
    expect(updated.replaced).toBe(true)
    expect(records.map((r) => `${r.messageKey}:${r.output}`)).toEqual(["ses_1:m1:80", "ses_1:m2:240"])

    const cost = ensureCostDisplay({ currency: "USD", costUnit: "USD", rate: 1, symbol: "$", decimals: 2, minDisplay: 0.01 })
    expect(renderSummaryHtml(records, cost)).toContain("Records")
    expect(renderModelMixView(records).metaText).toContain("1 model")
    expect(formatSubtitleText([], 0, true)).toBe("0 records — waiting for timeline logs...")
  })
})
