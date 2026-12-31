import type { LlmCallRecord } from "../../src/timeline/types.ts"
import {
  type CostDisplayState,
  costOf,
  esc,
  fmtCost,
  fmtCostOf,
  fmtDur,
  fmtTpot,
  fmtTps,
  fmtTtft,
  hitRateClass,
  hitValues,
  reasoningTokens,
  scopePillClass,
  sessionScopeLabel,
  shortSession,
  totalTokens,
} from "./metrics.ts"

export const EXPAND_FIELDS: ReadonlyArray<keyof LlmCallRecord> = [
  "schema",
  "producer",
  "recordedAt",
  "sessionId",
  "rootSessionId",
  "scope",
  "messageKey",
  "modelId",
  "providerId",
  "created",
  "completedAt",
  "durationMs",
  "isComplete",
  "input",
  "output",
  "reasoning",
  "cacheRead",
  "cacheWrite",
  "contextTokens",
  "cost",
  "hitPercent",
  "skippedForHit",
  "skippedForMetrics",
  "ttftMs",
  "ttftSource",
  "tps",
  "tpot",
  "itlP50",
  "itlP90",
  "itlCount",
  "finish",
  "toolDurations",
]

type DetailSortSpecEntry = {
  value: (r: LlmCallRecord) => string | number | null
  defaultDir: 1 | -1
}

const DETAIL_SORT_SPEC = {
  created: { value: (r) => Date.parse(r.created) || 0, defaultDir: -1 },
  scope: { value: (r) => r.scope || "", defaultDir: 1 },
  producer: { value: (r) => r.producer || "", defaultDir: 1 },
  session: { value: (r) => r.rootSessionId || "", defaultDir: 1 },
  model: { value: (r) => r.modelId || "", defaultDir: 1 },
  input: { value: (r) => r.input, defaultDir: -1 },
  output: { value: (r) => r.output, defaultDir: -1 },
  cacheRead: { value: (r) => r.cacheRead, defaultDir: -1 },
  cacheWrite: { value: (r) => r.cacheWrite, defaultDir: -1 },
  hit: { value: (r) => (r.hitPercent == null ? null : r.hitPercent), defaultDir: -1 },
  cost: { value: (r) => costOf(r), defaultDir: -1 },
  duration: { value: (r) => (r.durationMs == null ? null : r.durationMs), defaultDir: -1 },
  ttft: { value: (r) => (r.ttftMs == null ? null : r.ttftMs), defaultDir: -1 },
  tps: { value: (r) => (r.tps == null ? null : r.tps), defaultDir: -1 },
  tpot: { value: (r) => (r.tpot == null ? null : r.tpot), defaultDir: -1 },
} satisfies Record<string, DetailSortSpecEntry>

export type DetailSortKey = keyof typeof DETAIL_SORT_SPEC
export type DetailSort = { key: DetailSortKey; dir: 1 | -1 }

export function isDetailSortKey(key: string): key is DetailSortKey {
  return Object.prototype.hasOwnProperty.call(DETAIL_SORT_SPEC, key)
}

export function detailDefaultDir(key: DetailSortKey): 1 | -1 {
  return DETAIL_SORT_SPEC[key].defaultDir
}

export function sortDetailRows(rows: ReadonlyArray<LlmCallRecord>, sort: DetailSort): LlmCallRecord[] {
  if (!isDetailSortKey(sort.key)) return rows.slice()
  const get = DETAIL_SORT_SPEC[sort.key].value
  const dir = sort.dir
  return rows.slice().sort((a, b) => {
    const va = get(a)
    const vb = get(b)
    if (va == null && vb == null) return 0
    if (va == null) return 1
    if (vb == null) return -1
    if (typeof va === "number" && typeof vb === "number") return (va - vb) * dir
    return String(va).localeCompare(String(vb)) * dir
  })
}

export function detailKey(r: LlmCallRecord): string {
  return r.messageKey || `${r.created}|${r.modelId || ""}`
}

export function expandDetailGrid(r: LlmCallRecord, cost: CostDisplayState): string {
  return EXPAND_FIELDS.map((f) => {
    const raw = r[f]
    let v: string
    if (raw == null) {
      v = "-"
    } else if (f === "cost" && typeof raw === "number") {
      v = `${raw} ${cost.costUnit}`
      if (cost.rate !== 1) v += ` (${fmtCost(raw, cost)})`
      if (r.dynCost != null && Math.abs(r.dynCost - r.cost) > 1e-12) v += ` | dyn ${fmtCost(r.dynCost, cost)}`
    } else if (typeof raw === "boolean") {
      v = raw ? "true" : "false"
    } else if (Array.isArray(raw)) {
      const json = JSON.stringify(raw, null, 2)
      return `<div class="dg-item"><span class="dg-label">${f}</span><span class="dg-value"><pre>${esc(json)}</pre></span></div>`
    } else {
      v = String(raw)
    }
    return `<div class="dg-item"><span class="dg-label">${f}</span><span class="dg-value" title="${esc(v)}">${esc(v)}</span></div>`
  }).join("")
}

export function renderSessionTableHtml(data: ReadonlyArray<LlmCallRecord>, cost: CostDisplayState): string {
  const map = new Map<string, LlmCallRecord[]>()
  for (let i = 0; i < data.length; i++) {
    const r = data[i]!
    const id = r.rootSessionId || "(unknown)"
    let list = map.get(id)
    if (!list) {
      list = []
      map.set(id, list)
    }
    list.push(r)
  }
  const rows: Array<{
    id: string
    model: string
    scope: string
    calls: number
    totalT: number
    ti: number
    to: number
    tr: number
    tcr: number
    avg: number
    cost: number
    dynUsed: boolean
    avgTtft: number | null
    avgTps: number | null
    avgTpot: number | null
    start: string
  }> = []
  map.forEach((rd, id) => {
    const hits = hitValues(rd)
    const models = [...new Set(rd.map((r) => r.modelId).filter(Boolean))]
    const scope = sessionScopeLabel(rd)
    const avg = hits.length ? hits.reduce((s, h) => s + h, 0) / hits.length : 0
    const totalT = rd.reduce((s, r) => s + totalTokens(r), 0)
    const ttfts = rd.filter((r) => r.ttftMs != null && r.ttftMs > 0).map((r) => r.ttftMs!)
    const ttps = rd.filter((r) => r.tps != null && r.tps > 0).map((r) => r.tps!)
    const tpots = rd.filter((r) => r.tpot != null && r.tpot > 0).map((r) => r.tpot!)
    rows.push({
      id,
      model: models.join(" | ") || "(unknown)",
      scope,
      calls: rd.length,
      totalT,
      ti: rd.reduce((s, r) => s + r.input, 0),
      to: rd.reduce((s, r) => s + r.output, 0),
      tr: rd.reduce((s, r) => s + reasoningTokens(r), 0),
      tcr: rd.reduce((s, r) => s + r.cacheRead, 0),
      avg,
      cost: rd.reduce((s, r) => s + costOf(r), 0),
      dynUsed: rd.some((r) => r.dynCost != null),
      avgTtft: ttfts.length ? ttfts.reduce((s, v) => s + v, 0) / ttfts.length : null,
      avgTps: ttps.length ? ttps.reduce((s, v) => s + v, 0) / ttps.length : null,
      avgTpot: tpots.length ? tpots.reduce((s, v) => s + v, 0) / tpots.length : null,
      start: rd.map((r) => r.created).sort()[0] || "",
    })
  })
  rows.sort((a, b) => (Date.parse(a.start) || 0) - (Date.parse(b.start) || 0))
  return rows
    .map(
      (r) =>
        `<tr><td style="max-width:180px;overflow:hidden;text-overflow:ellipsis" title="${esc(r.id)}">${esc(shortSession(r.id))}` +
        `</td><td><span class="pill pill-model">${esc(r.model)}</span></td><td><span class="pill ${scopePillClass(r.scope)}">${esc(r.scope)}` +
        `</span></td><td class="num">${r.calls}</td><td class="num">${(r.totalT / 1e6).toFixed(2)}M</td><td class="num">${r.ti.toLocaleString()}` +
        `</td><td class="num"${r.tr > 0 ? ` title="output ${r.to.toLocaleString()} + reasoning ${r.tr.toLocaleString()}"` : ""}>${(r.to + r.tr).toLocaleString()}</td><td class="num">${r.tcr.toLocaleString()}` +
        `</td><td class="num ${hitRateClass(r.avg)}">${r.avg.toFixed(1)}%</td><td class="num">${r.dynUsed ? "\u2248" : ""}${fmtCost(r.cost, cost)}` +
        `</td><td class="num">${fmtTtft(r.avgTtft)}</td><td class="num">${fmtTps(r.avgTps)}` +
        `</td><td class="num">${fmtTpot(r.avgTpot)}` +
        `</td><td>${esc(r.start.slice(0, 19))}</td></tr>`,
    )
    .join("")
}

export function renderDetailTableHtml(opts: {
  data: ReadonlyArray<LlmCallRecord>
  pageSize: number
  sort: DetailSort
  openDetailKeys: ReadonlySet<string>
  cost: CostDisplayState
}): string {
  const disp = sortDetailRows(opts.data, opts.sort).slice(0, opts.pageSize)
  return disp
    .map((r) => {
      const key = detailKey(r)
      const open = opts.openDetailKeys.has(key)
      const shortId = shortSession(r.rootSessionId)
      const hitPct = r.hitPercent != null ? `${r.hitPercent.toFixed(1)}%` : "-"
      const hitCls = r.hitPercent != null ? hitRateClass(r.hitPercent) : ""
      return (
        `<tr class="dp" data-key="${esc(key)}">` +
        `<td style="cursor:pointer;color:#8b949e;text-align:center;font-size:16px;user-select:none">${open ? "&#9660;" : "&#9654;"}</td>` +
        `<td class="num">${esc(r.created.slice(0, 19).replace("T", " "))}</td>` +
        `<td><span class="pill ${scopePillClass(r.scope)}">${esc(r.scope)}</span></td>` +
        `<td><span class="pill pill-producer">${esc(r.producer || "unknown")}</span></td>` +
        `<td style="max-width:120px;overflow:hidden;text-overflow:ellipsis" title="${esc(r.rootSessionId || "")}">${esc(shortId)}</td>` +
        `<td><span class="pill pill-model">${esc(r.modelId || "-")}</span></td>` +
        `<td class="num">${r.input.toLocaleString()}</td>` +
        `<td class="num">${r.output.toLocaleString()}</td>` +
        `<td class="num">${r.cacheRead.toLocaleString()}</td>` +
        `<td class="num">${r.cacheWrite.toLocaleString()}</td>` +
        `<td class="num ${hitCls}">${hitPct}</td>` +
        `<td class="num">${fmtCostOf(r, opts.cost)}</td>` +
        `<td class="num">${fmtDur(r.durationMs)}</td>` +
        `<td class="num">${fmtTtft(r.ttftMs)}</td>` +
        `<td class="num">${fmtTps(r.tps)}</td>` +
        `<td class="num">${fmtTpot(r.tpot)}</td>` +
        `</tr>` +
        `<tr class="dr${open ? " open" : ""}" data-key="${esc(key)}"><td colspan="16"><div class="detail-inner"><div class="detail-grid">${expandDetailGrid(r, opts.cost)}</div></div></td></tr>`
      )
    })
    .join("")
}
