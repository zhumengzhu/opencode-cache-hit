import type { LlmCallRecord } from "../../src/timeline/types.ts"
import { computeHeatmapAnchorEnd, fmtLocalDate, localDateStr, parseLocalDate, shiftDateStr } from "./date-utils.ts"
import {
  type CostDisplayState,
  type HeatmapDayStat,
  type HeatmapTotals,
  aggregateHeatmapDays,
  esc,
  fmtCost,
  fmtTokensShort,
  heatmapHitLevel,
} from "./metrics.ts"

export type HeatmapMetricKey = "tokens" | "calls" | "cost" | "hit"

export const HM_WEEKS = 53
export const HM_METRICS: ReadonlyArray<readonly [string, HeatmapMetricKey]> = [
  ["hmMetricTokens", "tokens"],
  ["hmMetricCalls", "calls"],
  ["hmMetricCost", "cost"],
  ["hmMetricHit", "hit"],
]

const HM_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const

type HeatmapMetricSpec = {
  value: ((s: HeatmapDayStat) => number) | null
  legend: readonly [string, string]
  prefixLegend?: string
  extraMeta?: (t: HeatmapTotals, cost: CostDisplayState) => string
}

const HM_METRIC_SPEC: Record<HeatmapMetricKey, HeatmapMetricSpec> = {
  tokens: { value: (s) => s.tokens, legend: ["Less", "More"] },
  calls: { value: (s) => s.calls, legend: ["Less", "More"] },
  cost: {
    value: (s) => s.cost,
    legend: ["Less", "More"],
    extraMeta: (t, cost) => fmtCost(t.cost, cost),
  },
  hit: {
    value: null,
    legend: ["&le;50%", "&gt;90%"],
    prefixLegend: "No hit data",
    extraMeta: (t) => (t.hitCount > 0 ? `Avg hit ${(t.hitSum / t.hitCount).toFixed(1)}%` : ""),
  },
}

export function renderHeatmapLegendHtml(metric: HeatmapMetricKey): string {
  const spec = HM_METRIC_SPEC[metric] ?? HM_METRIC_SPEC.tokens
  const swatches = [0, 1, 2, 3, 4].map((l) => `<span class="hm-swatch" data-level="${l}"></span>`)
  const prefix = spec.prefixLegend
    ? `<span>${spec.prefixLegend}</span>${swatches[0]}<span>${spec.legend[0]}</span>${swatches.slice(1).join("")}`
    : `<span>${spec.legend[0]}</span>${swatches.join("")}`
  return `${prefix}<span>${spec.legend[1]}</span>`
}

export function buildHeatmapView(opts: {
  baseData: ReadonlyArray<LlmCallRecord>
  hasRecords: boolean
  fullMaxDate: string
  liveMode: boolean
  metric: HeatmapMetricKey
  df: string
  dt: string
  isSingleDay: boolean
  hasRangeFilter: boolean
  cost: CostDisplayState
  today?: string
}): { gridHtml: string; metaText: string; legendHtml: string } {
  const today = opts.today ?? localDateStr(0)
  const anchorEnd = computeHeatmapAnchorEnd({
    hasRecords: opts.hasRecords,
    fullMaxDate: opts.fullMaxDate,
    liveMode: opts.liveMode,
    today,
  })
  const endDow = parseLocalDate(anchorEnd).getDay()
  const lastWeekSun = shiftDateStr(anchorEnd, -endDow)
  const startDate = shiftDateStr(lastWeekSun, -(HM_WEEKS - 1) * 7)

  const { byDay, totals } = aggregateHeatmapDays(opts.baseData, startDate, anchorEnd)

  const spec = HM_METRIC_SPEC[opts.metric] ?? HM_METRIC_SPEC.tokens
  const uniqueSorted: number[] = []
  const levelByVal = new Map<number, number>()
  let peakDay = ""
  let peakVal = -1
  if (spec.value) {
    const valFn = spec.value
    const seen = new Set<number>()
    byDay.forEach((stat, d) => {
      const v = valFn(stat)
      if (v > 0 && !seen.has(v)) {
        seen.add(v)
        uniqueSorted.push(v)
      }
      if (v > peakVal || (v === peakVal && d > peakDay)) {
        peakVal = v
        peakDay = d
      }
    })
    uniqueSorted.sort((a, b) => a - b)
    for (let vi = 0; vi < uniqueSorted.length; vi++) {
      const lvl = uniqueSorted.length === 1 ? 4 : 1 + Math.min(3, Math.floor((vi / (uniqueSorted.length - 1)) * 4))
      levelByVal.set(uniqueSorted[vi]!, lvl)
    }
  }

  const cursor = parseLocalDate(startDate)
  const monthLabels: Array<{ col: number; month: number }> = []
  const firstMonthCols: number[] = []
  const cellHtml: string[] = []
  for (let col = 0; col < HM_WEEKS; col++) {
    let colFirstMonth: number | null = null
    for (let dow = 0; dow < 7; dow++) {
      const dStr = fmtLocalDate(cursor)
      cursor.setDate(cursor.getDate() + 1)
      if (dStr > anchorEnd) continue
      if (colFirstMonth == null && dStr.slice(8, 10) === "01") {
        colFirstMonth = Number(dStr.slice(5, 7)) - 1
        firstMonthCols.push(col)
      }
      const st = byDay.get(dStr)
      let level = 0
      if (st) {
        level = spec.value ? (levelByVal.get(spec.value(st)) ?? 0) : heatmapHitLevel(st)
      }
      const selected = opts.isSingleDay && dStr === opts.df
      const dimmed = opts.hasRangeFilter && ((opts.df !== "" && dStr < opts.df) || (opts.dt !== "" && dStr > opts.dt))
      const cls = `hm-cell${selected ? " hm-selected" : ""}${dimmed ? " hm-dim" : ""}`
      let tip = `${dStr} \u00b7 `
      if (!st) {
        tip += "No activity"
      } else {
        tip += `${fmtTokensShort(st.tokens)} tokens \u00b7 ${st.calls}${st.calls === 1 ? " call" : " calls"} \u00b7 ${fmtCost(st.cost, opts.cost)}`
        if (st.hitCount > 0) tip += ` \u00b7 ${(st.hitSum / st.hitCount).toFixed(1)}% hit`
      }
      cellHtml.push(
        `<button type="button" class="${cls}" style="grid-column:${col + 2};grid-row:${dow + 2}" data-date="${dStr}" data-level="${level}" data-mode="${opts.metric}" data-tip="${esc(tip)}" aria-label="${esc(tip)}" aria-pressed="${selected ? "true" : "false"}"${!opts.hasRecords ? " disabled" : ""}></button>`,
      )
    }
    if (colFirstMonth != null) monthLabels.push({ col, month: colFirstMonth })
  }
  if (!firstMonthCols.some((c) => c <= 2)) {
    monthLabels.unshift({ col: 0, month: Number(startDate.slice(5, 7)) - 1 })
  }

  const out: string[] = []
  let lastLabelCol = -10
  for (let mi = 0; mi < monthLabels.length; mi++) {
    const ml = monthLabels[mi]!
    if (ml.col - lastLabelCol >= 3) {
      const span = Math.min(3, HM_WEEKS - ml.col)
      out.push(
        `<span class="hm-month" style="grid-column:${ml.col + 2} / span ${span};grid-row:1">${HM_MONTHS[ml.month]}</span>`,
      )
      lastLabelCol = ml.col
    }
  }
  const dowLabels: ReadonlyArray<readonly [number, string]> = [
    [3, "Mon"],
    [5, "Wed"],
    [7, "Fri"],
  ]
  for (const [row, label] of dowLabels) {
    out.push(`<span class="hm-dow" style="grid-column:1;grid-row:${row}">${label}</span>`)
  }

  let metaText = "0 active days \u00b7 0 calls"
  if (totals.calls > 0) {
    let summary =
      `${totals.activeDays}${totals.activeDays === 1 ? " active day" : " active days"} \u00b7 ` +
      `${totals.calls}${totals.calls === 1 ? " call" : " calls"} \u00b7 ` +
      `${fmtTokensShort(totals.tokens)} tokens`
    const extra = spec.extraMeta ? spec.extraMeta(totals, opts.cost) : ""
    if (extra) summary += ` \u00b7 ${extra}`
    if (peakDay && spec.value) summary += ` \u00b7 Peak ${peakDay}`
    metaText = summary
  }

  return {
    gridHtml: out.concat(cellHtml).join(""),
    metaText,
    legendHtml: renderHeatmapLegendHtml(opts.metric),
  }
}
