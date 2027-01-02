import type { LlmCallRecord } from "../../src/timeline/types.ts"
import {
  type CostDisplayState,
  costOf,
  esc,
  fmtCost,
  fmtShare,
  fmtTokensShort,
  hitRateClass,
  hitValues,
  modelColor,
  reasoningTokens,
  totalTokens,
} from "./metrics.ts"

export function renderSummaryHtml(data: ReadonlyArray<LlmCallRecord>, cost: CostDisplayState): string {
  let ti = 0
  let to = 0
  let tr = 0
  let tcr = 0
  let tcw = 0
  let tc = 0
  let tt = 0
  let dyn = 0
  for (let i = 0; i < data.length; i++) {
    const r = data[i]!
    ti += r.input
    to += r.output
    tr += reasoningTokens(r)
    tcr += r.cacheRead
    tcw += r.cacheWrite
    tt += totalTokens(r)
    tc += costOf(r)
    if (r.dynCost != null) dyn++
  }
  const hits = hitValues(data)
  const avg = hits.length ? hits.reduce((s, h) => s + h, 0) / hits.length : 0
  const sessions = [...new Set(data.map((r) => r.rootSessionId).filter(Boolean))].length
  const cls = hitRateClass(avg)
  const cards: Array<{ l: string; v: string | number; s: string; c?: string }> = [
    { l: "Records", v: data.length, s: `${sessions} sessions` },
    { l: "Total Tokens", v: fmtTokensShort(tt), s: `In ${fmtTokensShort(ti)}` },
    {
      l: "Total Input",
      v: ti.toLocaleString(),
      s: `Out ${(to + tr).toLocaleString()}${tr > 0 ? ` (rsn ${tr.toLocaleString()})` : ""}`,
    },
    { l: "Cache Read", v: tcr.toLocaleString(), s: `Write ${tcw.toLocaleString()}` },
    {
      l: "Avg Hit Rate",
      v: hits.length ? `${avg.toFixed(1)}%` : "-",
      s: `${hits.length} plottable calls`,
      c: hits.length ? cls : "",
    },
    {
      l: "Total Cost",
      v: `${dyn > 0 ? "\u2248" : ""}${fmtCost(tc, cost)}`,
      s: cost.costUnit !== cost.currency ? `raw ${cost.costUnit} in JSONL` : "",
    },
    {
      l: "Date Range",
      v: data.length ? esc(data[0]!.created.slice(0, 10)) : "-",
      s: data.length ? `~ ${esc(data[data.length - 1]!.created.slice(0, 10))}` : "",
    },
  ]
  return cards
    .map(
      (c) =>
        `<div class="card"><div class="lbl">${c.l}</div><div class="val${c.c ? ` ${c.c}` : ""}">${c.v}</div>${c.s ? `<div class="subval">${c.s}</div>` : ""}</div>`,
    )
    .join("")
}

export function renderModelMixView(data: ReadonlyArray<LlmCallRecord>): { metaText: string; rowsHtml: string } {
  const agg = new Map<string, { tokens: number; calls: number }>()
  let total = 0
  for (let i = 0; i < data.length; i++) {
    const r = data[i]!
    const id = r.modelId || "(unknown)"
    const t = totalTokens(r)
    total += t
    let entry = agg.get(id)
    if (!entry) {
      entry = { tokens: 0, calls: 0 }
      agg.set(id, entry)
    }
    entry.tokens += t
    entry.calls += 1
  }
  const models = Array.from(agg.entries()).map(([id, v]) => ({ id, tokens: v.tokens, calls: v.calls }))
  models.sort((a, b) => b.tokens - a.tokens || a.id.localeCompare(b.id))

  if (models.length === 0) {
    return {
      metaText: "",
      rowsHtml: '<div class="mx-empty">No model data for the current filters.</div>',
    }
  }
  const metaText = `${models.length}${models.length === 1 ? " model" : " models"} \u00b7 ${fmtTokensShort(total)} tokens`
  const rowsHtml = models
    .map((m) => {
      const pct = total > 0 ? (m.tokens / total) * 100 : 0
      const color = modelColor(m.id)
      const barWidth = pct > 0 ? `max(2px,${pct.toFixed(1)}%)` : "0"
      const title = `${m.id} \u2014 ${m.tokens.toLocaleString()} tokens across ${m.calls}${m.calls === 1 ? " call" : " calls"} (${fmtShare(pct)})`
      return (
        `<div class="mx-row" title="${esc(title)}">` +
        `<span class="mx-dot" style="background:${color}" aria-hidden="true"></span>` +
        `<span class="mx-name">${esc(m.id)}</span>` +
        `<span class="mx-track" aria-hidden="true"><span class="mx-fill" style="width:${barWidth};background:${color}"></span></span>` +
        `<span class="mx-pct">${fmtShare(pct)}</span>` +
        `<span class="mx-tok">${fmtTokensShort(m.tokens)}</span>` +
        `</div>`
      )
    })
    .join("")
  return { metaText, rowsHtml }
}

export function formatSubtitleText(
  data: ReadonlyArray<LlmCallRecord>,
  rawCount: number,
  liveMode: boolean,
): string {
  if (rawCount === 0 && liveMode) {
    return "0 records — waiting for timeline logs..."
  }
  const sessions = [...new Set(data.map((r) => r.rootSessionId).filter(Boolean))]
  const models = [...new Set(data.map((r) => r.modelId).filter(Boolean))]
  const producers = [...new Set(data.map((r) => r.producer || "unknown"))]
  return (
    `${data.length} records (filtered), ${sessions.length} sessions` +
    (producers.length > 1 ? `, ${producers.join(" + ")}` : "") +
    (models.length ? `, ${models.join(", ")}` : "")
  )
}
