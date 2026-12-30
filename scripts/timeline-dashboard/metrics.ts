import type { LlmCallRecord } from "../../src/timeline/types.ts"
import { recordDayStr } from "./date-utils.ts"

export const SHORT_SESSION_CHARS = 12
export const MAX_CHART_POINTS = 500
export const MODEL_COLORS = [
  "#58a6ff",
  "#3fb950",
  "#d29922",
  "#a371f7",
  "#f85149",
  "#39c5cf",
  "#db61a2",
  "#e3b341",
  "#7ee787",
  "#ff7b72",
] as const

export type CostDisplayState = {
  currency: string
  costUnit: string
  rate: number
  symbol: string
  decimals: number
  minDisplay: number
  chartLabel: string
  costNote: string
}

export type ChartSeries = {
  labels: string[]
  dIn: number[]
  dOut: number[]
  dCr: number[]
  dCw: number[]
  dHit: Array<number | null>
  dCost: number[]
  dDur: number[]
}

export type HeatmapDayStat = {
  calls: number
  tokens: number
  cost: number
  hitSum: number
  hitCount: number
}

export type HeatmapTotals = HeatmapDayStat & {
  activeDays: number
}

export function fmtTtft(ms: number | null | undefined): string {
  if (ms == null) return "-"
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`
}

export function fmtTps(v: number | null | undefined): string {
  if (v == null) return "-"
  return `${Math.round(v)} tok/s`
}

export function fmtTpot(v: number | null | undefined): string {
  if (v == null) return "-"
  return v >= 1000 ? `${(v / 1000).toFixed(1)}s/tok` : `${Math.round(v)} ms/tok`
}

export function fmtDur(ms: number | null | undefined): string {
  if (ms == null) return "-"
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`
}

export function esc(s: unknown): string {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

export function shortSession(id: string | null | undefined): string {
  return id ? String(id).slice(-SHORT_SESSION_CHARS) : "-"
}

export function ensureCostDisplay(raw: unknown): CostDisplayState {
  const d: CostDisplayState = {
    currency: "CNY",
    costUnit: "USD",
    rate: 6.77,
    symbol: "¥",
    decimals: 3,
    minDisplay: 0.01,
    chartLabel: "Cost (¥)",
    costNote: "JSONL cost is USD; displayed as CNY @ 6.77",
  }
  if (!raw || typeof raw !== "object") return d
  const o = raw as Record<string, unknown>
  let rate = Number(o.rate)
  if (!Number.isFinite(rate) || rate <= 0) rate = d.rate
  return {
    currency: typeof o.currency === "string" && o.currency ? o.currency : d.currency,
    costUnit: typeof o.costUnit === "string" && o.costUnit ? o.costUnit : d.costUnit,
    rate,
    symbol: typeof o.symbol === "string" && o.symbol ? o.symbol : d.symbol,
    decimals:
      typeof o.decimals === "number" && Number.isFinite(o.decimals) && o.decimals >= 0
        ? o.decimals
        : d.decimals,
    minDisplay:
      typeof o.minDisplay === "number" && Number.isFinite(o.minDisplay) && o.minDisplay > 0
        ? o.minDisplay
        : d.minDisplay,
    chartLabel: typeof o.chartLabel === "string" && o.chartLabel ? o.chartLabel : d.chartLabel,
    costNote: typeof o.costNote === "string" ? o.costNote : d.costNote,
  }
}

export function convertCost(amount: number, cost: CostDisplayState): number {
  if (!Number.isFinite(amount)) return 0
  return amount * cost.rate
}

export function fmtCost(amount: number, cost: CostDisplayState): string {
  if (!Number.isFinite(amount)) return "-"
  if (amount === 0) return `~${cost.symbol}${(0).toFixed(cost.decimals)}`
  const sign = amount < 0 ? "-" : ""
  const v = convertCost(Math.abs(amount), cost)
  if (!Number.isFinite(v)) return "-"
  if (v < cost.minDisplay) return `${sign}<${cost.symbol}${cost.minDisplay}`
  return `${sign}~${cost.symbol}${v.toFixed(cost.decimals)}`
}

/** Dynamic pricing: prefer recomputed dynCost when present. */
export function costOf(r: LlmCallRecord | null | undefined): number {
  if (r && r.dynCost !== undefined && r.dynCost !== null) return r.dynCost
  return r ? r.cost : 0
}

export function fmtCostOf(r: LlmCallRecord | null | undefined, cost: CostDisplayState): string {
  if (!r) return "-"
  if (r.dynCost !== undefined && r.dynCost !== null && Math.abs(r.dynCost - r.cost) > 1e-12) {
    return `\u2248${fmtCost(r.dynCost, cost)}`
  }
  return fmtCost(r.cost, cost)
}

export function reasoningTokens(r: LlmCallRecord): number {
  return Number.isFinite(r.reasoning) && r.reasoning > 0 ? r.reasoning : 0
}

export function outputTokens(r: LlmCallRecord): number {
  return r.output + reasoningTokens(r)
}

export function totalTokens(r: LlmCallRecord): number {
  return r.input + outputTokens(r) + r.cacheRead + r.cacheWrite
}

export function fmtTokensShort(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`
  return String(n)
}

export function fmtShare(pct: number): string {
  if (pct > 0 && pct < 0.05) return "<0.1%"
  return `${pct.toFixed(1)}%`
}

export function modelColor(id: string): string {
  let h = 0
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0
  return MODEL_COLORS[Math.abs(h) % MODEL_COLORS.length]!
}

export function hitValues(rows: ReadonlyArray<LlmCallRecord>): number[] {
  const out: number[] = []
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!
    if (!r.skippedForHit && r.hitPercent != null) out.push(r.hitPercent)
  }
  return out
}

export function byCreated(data: ReadonlyArray<LlmCallRecord>): LlmCallRecord[] {
  const n = data.length
  if (n <= 1) return data.slice()
  const indexed = new Array<{ row: LlmCallRecord; time: number; index: number }>(n)
  for (let i = 0; i < n; i++) {
    indexed[i] = { row: data[i]!, time: Date.parse(data[i]!.created) || 0, index: i }
  }
  indexed.sort((a, b) => a.time - b.time || a.index - b.index)
  const out = new Array<LlmCallRecord>(n)
  for (let k = 0; k < n; k++) out[k] = indexed[k]!.row
  return out
}

export function buildChartSeries(data: ReadonlyArray<LlmCallRecord>, cost: CostDisplayState): ChartSeries {
  const sorted = byCreated(data)
  const n = sorted.length
  const bucketCount = n <= MAX_CHART_POINTS ? n : MAX_CHART_POINTS
  const labels: string[] = []
  const dIn: number[] = []
  const dOut: number[] = []
  const dCr: number[] = []
  const dCw: number[] = []
  const dHit: Array<number | null> = []
  const dCost: number[] = []
  const dDur: number[] = []

  for (let b = 0; b < bucketCount; b++) {
    const start = n <= MAX_CHART_POINTS ? b : Math.floor((b * n) / bucketCount)
    const end = n <= MAX_CHART_POINTS ? b + 1 : Math.floor(((b + 1) * n) / bucketCount)
    if (end <= start) continue
    const count = end - start
    let sIn = 0
    let sOut = 0
    let sCr = 0
    let sCw = 0
    let sCost = 0
    let sDur = 0
    let sHit = 0
    let hitCnt = 0
    for (let k = start; k < end; k++) {
      const item = sorted[k]!
      sIn += item.input
      sOut += outputTokens(item)
      sCr += item.cacheRead
      sCw += item.cacheWrite
      sCost += convertCost(costOf(item), cost)
      sDur += item.durationMs || 0
      if (item.hitPercent != null) {
        sHit += item.hitPercent
        hitCnt++
      }
    }
    const baseLabel = sorted[start]!.created.slice(0, 19).replace("T", " ")
    labels.push(count > 1 ? `${baseLabel} (\u00d7${count})` : baseLabel)
    dIn.push(sIn / count)
    dOut.push(sOut / count)
    dCr.push(sCr / count)
    dCw.push(sCw / count)
    dHit.push(hitCnt > 0 ? sHit / hitCnt : null)
    dCost.push(sCost / count)
    dDur.push(sDur / count)
  }
  return { labels, dIn, dOut, dCr, dCw, dHit, dCost, dDur }
}

export function sessionScopeLabel(rows: ReadonlyArray<LlmCallRecord>): string {
  const scopes = [...new Set(rows.map((r) => r.scope).filter(Boolean))]
  if (scopes.length === 0) return "(unknown)"
  if (scopes.length === 1) return scopes[0]!
  return scopes.join("+")
}

export function scopePillClass(scope: string): string {
  if (scope === "main") return "pill-main"
  if (scope === "child") return "pill-child"
  return "pill-mixed"
}

export function hitRateClass(pct: number): "ok" | "warn" | "err" {
  return pct > 90 ? "ok" : pct > 70 ? "warn" : "err"
}

export function heatmapHitLevel(stat: HeatmapDayStat | undefined): number {
  if (!stat || stat.hitCount === 0) return 0
  const avg = stat.hitSum / stat.hitCount
  if (avg > 90) return 4
  if (avg > 70) return 3
  if (avg > 50) return 2
  return 1
}

export function aggregateHeatmapDays(
  baseData: ReadonlyArray<LlmCallRecord>,
  startDate: string,
  anchorEnd: string,
): { byDay: Map<string, HeatmapDayStat>; totals: HeatmapTotals } {
  const byDay = new Map<string, HeatmapDayStat>()
  const totals: HeatmapTotals = { activeDays: 0, calls: 0, tokens: 0, cost: 0, hitSum: 0, hitCount: 0 }
  for (let i = 0; i < baseData.length; i++) {
    const r = baseData[i]!
    const d = recordDayStr(r)
    if (!d || d < startDate || d > anchorEnd) continue
    let s = byDay.get(d)
    if (!s) {
      s = { calls: 0, tokens: 0, cost: 0, hitSum: 0, hitCount: 0 }
      byDay.set(d, s)
      totals.activeDays++
    }
    const tok = totalTokens(r)
    const cst = costOf(r)
    s.calls += 1
    s.tokens += tok
    s.cost += cst
    totals.calls += 1
    totals.tokens += tok
    totals.cost += cst
    if (!r.skippedForHit && r.hitPercent != null) {
      s.hitSum += r.hitPercent
      s.hitCount += 1
      totals.hitSum += r.hitPercent
      totals.hitCount += 1
    }
  }
  return { byDay, totals }
}
