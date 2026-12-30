import type { LlmCallRecord } from "../../src/timeline/types.ts"
import { chartAvailable, createDashboardCharts } from "./charts.ts"
import { computeDayStepTargets, localDateStr, recordDayStr, uniqueSortedDates } from "./date-utils.ts"
import { HM_METRICS, type HeatmapMetricKey, buildHeatmapView } from "./heatmap.ts"
import {
  type CostDisplayState,
  buildChartSeries,
  costOf,
  ensureCostDisplay,
  esc,
  fmtCost,
  fmtShare,
  fmtTokensShort,
  hitRateClass,
  hitValues,
  modelColor,
  reasoningTokens,
  shortSession,
  totalTokens,
} from "./metrics.ts"
import {
  DETAIL_TEXT_KEYS,
  type DetailSort,
  isDetailSortKey,
  renderDetailTableHtml,
  renderSessionTableHtml,
} from "./tables.ts"

declare var RAW_DATA: LlmCallRecord[]
declare const LIVE_MODE: boolean
declare const INITIAL_ETAG: string | null
declare const INITIAL_CURSOR: string | null
declare const INITIAL_COST: unknown

type DatePreset = "all" | "today" | "lastN" | "day" | "custom"
type FilterCriteria = {
  df: string
  dt: string
  sess: string
  sc: string
  prod: string
  prov: string
  mdl: string
  q: string
}

const FACET_IDS = [
  "filterSession",
  "filterScope",
  "filterProducer",
  "filterProvider",
  "filterModel",
] as const

let COST_DISPLAY: CostDisplayState = ensureCostDisplay(INITIAL_COST)

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T
}

function byIdOpt<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null
}

function applyCostLabels(): void {
  const th = byIdOpt("thSessionCost")
  if (th) th.textContent = COST_DISPLAY.chartLabel
  const note = byIdOpt("costNote")
  if (!note) return
  if (COST_DISPLAY.costNote) {
    note.textContent = COST_DISPLAY.costNote
    note.style.display = "block"
  } else {
    note.textContent = ""
    note.style.display = "none"
  }
}

function renderSummary(data: ReadonlyArray<LlmCallRecord>): void {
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
      v: `${dyn > 0 ? "\u2248" : ""}${fmtCost(tc, COST_DISPLAY)}`,
      s: COST_DISPLAY.costUnit !== COST_DISPLAY.currency ? `raw ${COST_DISPLAY.costUnit} in JSONL` : "",
    },
    {
      l: "Date Range",
      v: data.length ? esc(data[0]!.created.slice(0, 10)) : "-",
      s: data.length ? `~ ${esc(data[data.length - 1]!.created.slice(0, 10))}` : "",
    },
  ]
  byId("summaryGrid").innerHTML = cards
    .map(
      (c) =>
        `<div class="card"><div class="lbl">${c.l}</div><div class="val${c.c ? ` ${c.c}` : ""}">${c.v}</div>${c.s ? `<div class="subval">${c.s}</div>` : ""}</div>`,
    )
    .join("")
}

function renderModelMix(data: ReadonlyArray<LlmCallRecord>): void {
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

  const meta = byId("modelMixMeta")
  const rows = byId("modelMixRows")
  if (models.length === 0) {
    meta.textContent = ""
    rows.innerHTML = '<div class="mx-empty">No model data for the current filters.</div>'
    return
  }
  meta.textContent = `${models.length}${models.length === 1 ? " model" : " models"} \u00b7 ${fmtTokensShort(total)} tokens`
  rows.innerHTML = models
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
}

function updateSubtitle(data: ReadonlyArray<LlmCallRecord>): void {
  if (RAW_DATA.length === 0 && LIVE_MODE) {
    byId("subtitle").textContent = "0 records — waiting for timeline logs..."
    return
  }
  const sessions = [...new Set(data.map((r) => r.rootSessionId).filter(Boolean))]
  const models = [...new Set(data.map((r) => r.modelId).filter(Boolean))]
  const producers = [...new Set(data.map((r) => r.producer || "unknown"))]
  byId("subtitle").textContent =
    `${data.length} records (filtered), ${sessions.length} sessions` +
    (producers.length > 1 ? `, ${producers.join(" + ")}` : "") +
    (models.length ? `, ${models.join(", ")}` : "")
}

let activeDatePreset: DatePreset = "all"
let fullMinDate = ""
let fullMaxDate = ""
let autoMinDate = ""
let autoMaxDate = ""
let dateFromPinned = false
let dateToPinned = false

function dayStepTargets(): { prev: string | null; next: string | null } {
  return computeDayStepTargets({
    df: byId<HTMLInputElement>("filterDateFrom").value,
    dt: byId<HTMLInputElement>("filterDateTo").value,
    fullMinDate,
    fullMaxDate,
    liveMode: LIVE_MODE,
    today: localDateStr(0),
  })
}

function syncDayNav(): void {
  const targets = dayStepTargets()
  const prevBtn = byId<HTMLButtonElement>("dayPrev")
  const nextBtn = byId<HTMLButtonElement>("dayNext")
  prevBtn.disabled = !targets.prev
  prevBtn.title = targets.prev ? `Previous day (${targets.prev})` : "No earlier dates"
  nextBtn.disabled = !targets.next
  nextBtn.title = targets.next ? `Next day (${targets.next})` : "Already at latest day"
}

function readLastDays(): number | null {
  const raw = parseInt(byId<HTMLInputElement>("filterLastDays").value, 10)
  if (!Number.isFinite(raw) || raw < 1) return null
  return Math.min(raw, 3650)
}

function commitLastDays(): number {
  const el = byId<HTMLInputElement>("filterLastDays")
  const raw = parseInt(el.value, 10)
  const clamped = !Number.isFinite(raw) ? 7 : Math.max(1, Math.min(3650, raw))
  el.value = String(clamped)
  return clamped
}

function syncPresetChrome(): void {
  const pairs: ReadonlyArray<readonly [string, DatePreset]> = [
    ["presetAll", "all"],
    ["presetToday", "today"],
    ["presetLastN", "lastN"],
  ]
  for (const [id, preset] of pairs) {
    const el = byId(id)
    const on = activeDatePreset === preset
    el.setAttribute("aria-pressed", on ? "true" : "false")
    el.classList.toggle("active", on)
  }
  byId("presetLastNWrap").classList.toggle("active", activeDatePreset === "lastN")
  syncDayNav()
}

function setFullDateRange(precomputedDates?: string[]): void {
  const fromEl = byId<HTMLInputElement>("filterDateFrom")
  const toEl = byId<HTMLInputElement>("filterDateTo")
  const dates = precomputedDates ?? uniqueSortedDates(RAW_DATA)
  if (dates.length === 0) {
    fromEl.value = ""
    toEl.value = ""
    fullMinDate = ""
    fullMaxDate = ""
    autoMinDate = ""
    autoMaxDate = ""
    dateFromPinned = false
    dateToPinned = false
    return
  }
  autoMinDate = dates[0]!
  autoMaxDate = dates[dates.length - 1]!
  fullMinDate = autoMinDate
  fullMaxDate = autoMaxDate
  dateFromPinned = false
  dateToPinned = false
  fromEl.value = autoMinDate
  toEl.value = autoMaxDate
}

function applyDatePreset(preset: "all" | "today" | "lastN", commitInput: boolean, precomputedDates?: string[]): boolean {
  if (preset === "lastN") {
    const days = commitInput ? commitLastDays() : readLastDays()
    if (days == null) return false
    activeDatePreset = "lastN"
    byId<HTMLInputElement>("filterDateFrom").value = localDateStr(-(days - 1))
    byId<HTMLInputElement>("filterDateTo").value = localDateStr(0)
  } else if (preset === "today") {
    activeDatePreset = "today"
    const today = localDateStr(0)
    byId<HTMLInputElement>("filterDateFrom").value = today
    byId<HTMLInputElement>("filterDateTo").value = today
  } else {
    activeDatePreset = "all"
    setFullDateRange(precomputedDates)
  }
  syncPresetChrome()
  return true
}

function selectOptionsMatch(sel: HTMLSelectElement, values: ReadonlyArray<string>): boolean {
  if (!sel.options || sel.options.length !== values.length + 1) return false
  if (sel.options[0]!.value !== "all") return false
  for (let i = 0; i < values.length; i++) {
    if (sel.options[i + 1]!.value !== values[i]) return false
  }
  return true
}

function rebuildSelect(
  sel: HTMLSelectElement,
  values: ReadonlyArray<string>,
  labelFn: ((v: string) => string) | null,
  preserve: boolean,
): void {
  const prev = preserve ? sel.value : "all"
  const target = preserve && (prev === "all" || values.indexOf(prev) !== -1) ? prev : "all"
  if (selectOptionsMatch(sel, values)) {
    if (sel.value !== target) sel.value = target
    return
  }
  sel.options.length = 0
  const allOpt = document.createElement("option")
  allOpt.value = "all"
  allOpt.textContent = "All"
  sel.appendChild(allOpt)
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!
    const o = document.createElement("option")
    o.value = v
    o.textContent = labelFn ? labelFn(v) : v
    sel.appendChild(o)
  }
  sel.value = target
}

function recordProvider(r: LlmCallRecord): string {
  return r.providerId || "unknown"
}

function populateFilters(preserve: boolean): void {
  const sessionSet = new Set<string>()
  const modelSet = new Set<string>()
  const producerSet = new Set<string>()
  const providerSet = new Set<string>()
  const dateSet = new Set<string>()
  for (let i = 0; i < RAW_DATA.length; i++) {
    const r = RAW_DATA[i]!
    if (r.rootSessionId) sessionSet.add(r.rootSessionId)
    if (r.modelId) modelSet.add(r.modelId)
    producerSet.add(r.producer || "unknown")
    providerSet.add(recordProvider(r))
    const day = recordDayStr(r)
    if (day) dateSet.add(day)
  }
  const sessions = Array.from(sessionSet).sort()
  const models = Array.from(modelSet).sort()
  const producers = Array.from(producerSet).sort()
  const providers = Array.from(providerSet).sort()
  rebuildSelect(byId<HTMLSelectElement>("filterSession"), sessions, shortSession, preserve)
  rebuildSelect(byId<HTMLSelectElement>("filterModel"), models, null, preserve)
  rebuildSelect(byId<HTMLSelectElement>("filterProducer"), producers, null, preserve)
  rebuildSelect(byId<HTMLSelectElement>("filterProvider"), providers, null, preserve)

  const sortedDates = Array.from(dateSet).sort()
  if (preserve && (activeDatePreset === "today" || activeDatePreset === "lastN")) {
    if (sortedDates.length > 0) {
      fullMinDate = sortedDates[0]!
      fullMaxDate = sortedDates[sortedDates.length - 1]!
    }
    applyDatePreset(activeDatePreset, false)
  } else if (RAW_DATA.length > 0) {
    if (!preserve) {
      applyDatePreset("all", false, sortedDates)
    } else if (sortedDates.length > 0) {
      const newMin = sortedDates[0]!
      const newMax = sortedDates[sortedDates.length - 1]!
      const fromEl = byId<HTMLInputElement>("filterDateFrom")
      const toEl = byId<HTMLInputElement>("filterDateTo")
      if (activeDatePreset !== "day") {
        if (fromEl.value && fromEl.value !== autoMinDate) dateFromPinned = true
        if (toEl.value && toEl.value !== autoMaxDate) dateToPinned = true
        if (!dateFromPinned || !fromEl.value) {
          fromEl.value = newMin
          autoMinDate = newMin
        }
        if (!dateToPinned || !toEl.value) {
          toEl.value = newMax
          autoMaxDate = newMax
        }
      }
      fullMinDate = newMin
      fullMaxDate = newMax
      syncPresetChrome()
    }
  } else {
    fullMinDate = ""
    fullMaxDate = ""
    autoMinDate = ""
    autoMaxDate = ""
    if (!dateFromPinned) byId<HTMLInputElement>("filterDateFrom").value = ""
    if (!dateToPinned) byId<HTMLInputElement>("filterDateTo").value = ""
    syncPresetChrome()
  }
}

function getFilterCriteria(): FilterCriteria {
  return {
    df: byId<HTMLInputElement>("filterDateFrom").value,
    dt: byId<HTMLInputElement>("filterDateTo").value,
    sess: byId<HTMLSelectElement>("filterSession").value,
    sc: byId<HTMLSelectElement>("filterScope").value,
    prod: byId<HTMLSelectElement>("filterProducer").value,
    prov: byId<HTMLSelectElement>("filterProvider").value,
    mdl: byId<HTMLSelectElement>("filterModel").value,
    q: byId<HTMLInputElement>("filterSearch").value.toLowerCase(),
  }
}

function matchesNonDateFilters(r: LlmCallRecord, f: FilterCriteria): boolean {
  if (f.sess !== "all" && r.rootSessionId !== f.sess) return false
  if (f.sc !== "all" && r.scope !== f.sc) return false
  if (f.prod !== "all" && (r.producer || "unknown") !== f.prod) return false
  if (f.prov !== "all" && recordProvider(r) !== f.prov) return false
  if (f.mdl !== "all" && r.modelId !== f.mdl) return false
  if (f.q) {
    const mk = (r.messageKey || "").toLowerCase()
    const rs = (r.rootSessionId || "").toLowerCase()
    const sid = (r.sessionId || "").toLowerCase()
    const mid = (r.modelId || "").toLowerCase()
    const pid = recordProvider(r).toLowerCase()
    if (
      mk.indexOf(f.q) === -1 &&
      rs.indexOf(f.q) === -1 &&
      sid.indexOf(f.q) === -1 &&
      mid.indexOf(f.q) === -1 &&
      pid.indexOf(f.q) === -1
    ) {
      return false
    }
  }
  return true
}

function getHeatmapBaseData(): LlmCallRecord[] {
  const f = getFilterCriteria()
  return RAW_DATA.filter((r) => matchesNonDateFilters(r, f))
}

function getFilteredData(): LlmCallRecord[] {
  const f = getFilterCriteria()
  return RAW_DATA.filter((r) => {
    const d = recordDayStr(r)
    if ((f.df || f.dt) && !d) return false
    if (f.df && d < f.df) return false
    if (f.dt && d > f.dt) return false
    return matchesNonDateFilters(r, f)
  })
}

let heatmapMetric: HeatmapMetricKey = "tokens"

function syncHeatmapMetricChrome(): void {
  for (const [id, metric] of HM_METRICS) {
    const el = byIdOpt(id)
    if (!el) continue
    const on = heatmapMetric === metric
    el.setAttribute("aria-pressed", on ? "true" : "false")
    el.classList.toggle("active", on)
  }
}

function renderHeatmap(baseData: ReadonlyArray<LlmCallRecord>): void {
  syncHeatmapMetricChrome()
  const gridEl = byIdOpt("heatmapGrid")
  const metaEl = byIdOpt("heatmapMeta")
  const legendEl = byIdOpt("heatmapLegend")
  if (!gridEl) return

  let focusedDate: string | null = null
  const activeEl = typeof document.activeElement !== "undefined" ? (document.activeElement as HTMLElement | null) : null
  if (activeEl && activeEl.getAttribute && activeEl.classList && activeEl.classList.contains("hm-cell")) {
    focusedDate = activeEl.getAttribute("data-date")
  }
  hideTip()

  const df = byId<HTMLInputElement>("filterDateFrom").value
  const dt = byId<HTMLInputElement>("filterDateTo").value
  const view = buildHeatmapView({
    baseData,
    hasRecords: RAW_DATA.length > 0,
    fullMaxDate,
    liveMode: LIVE_MODE,
    metric: heatmapMetric,
    df,
    dt,
    isSingleDay: !!(df && dt && df === dt && activeDatePreset !== "all"),
    hasRangeFilter: isDateRangeFiltered(),
    cost: COST_DISPLAY,
  })
  gridEl.innerHTML = view.gridHtml
  if (focusedDate && gridEl.querySelector) {
    const restored = gridEl.querySelector(`.hm-cell[data-date="${focusedDate}"]`) as HTMLElement | null
    if (restored && restored.focus) restored.focus()
  }
  if (metaEl) metaEl.textContent = view.metaText
  if (legendEl) {
    legendEl.setAttribute("data-mode", heatmapMetric)
    legendEl.innerHTML = view.legendHtml
  }
}

function selectHeatmapDate(dateStr: string): void {
  if (!dateStr || RAW_DATA.length === 0) return
  const df = byId<HTMLInputElement>("filterDateFrom").value
  const dt = byId<HTMLInputElement>("filterDateTo").value
  if (activeDatePreset !== "all" && df === dateStr && dt === dateStr) {
    applyDatePreset("all", false)
  } else {
    setSingleDayFilter(dateStr)
  }
  refresh()
}

const charts = createDashboardCharts(() => COST_DISPLAY)

const DETAIL_SORT: DetailSort = { key: "created", dir: -1 }

function applySortIndicators(): void {
  document.querySelectorAll<HTMLElement>("#detailTable th[data-sort]").forEach((th) => {
    if (th.dataset.label === undefined) th.dataset.label = th.textContent ?? ""
    th.textContent =
      th.dataset.label + (th.dataset.sort === DETAIL_SORT.key ? (DETAIL_SORT.dir > 0 ? " \u25b2" : " \u25bc") : "")
  })
}

document.querySelectorAll<HTMLElement>("#detailTable th[data-sort]").forEach((th) => {
  th.addEventListener("click", () => {
    const key = th.dataset.sort
    if (!key || !isDetailSortKey(key)) return
    if (DETAIL_SORT.key === key) DETAIL_SORT.dir = DETAIL_SORT.dir === 1 ? -1 : 1
    else {
      DETAIL_SORT.key = key
      DETAIL_SORT.dir = DETAIL_TEXT_KEYS[key] ? 1 : -1
    }
    applySortIndicators()
    refresh()
  })
})

const openDetailKeys = new Set<string>()

function renderSessionTable(data: ReadonlyArray<LlmCallRecord>): void {
  byId("sessionBody").innerHTML = renderSessionTableHtml(data, COST_DISPLAY)
}

function renderDetailTable(data: ReadonlyArray<LlmCallRecord>): void {
  const pageSize = parseInt(byId<HTMLSelectElement>("pageSize").value, 10)
  byId("detailBody").innerHTML = renderDetailTableHtml({
    data,
    pageSize,
    sort: DETAIL_SORT,
    openDetailKeys,
    cost: COST_DISPLAY,
  })
}

byId("detailBody").addEventListener("click", (e) => {
  const target = e.target as HTMLElement | null
  const row = target?.closest?.(".dp") as HTMLElement | null
  if (!row) return
  const detail = row.nextElementSibling as HTMLElement | null
  if (!detail || !detail.classList.contains("dr")) return
  const opened = detail.classList.toggle("open")
  const key = row.dataset.key
  if (key) {
    if (opened) openDetailKeys.add(key)
    else openDetailKeys.delete(key)
  }
  const arrowCell = row.querySelector("td:first-child")
  if (arrowCell) arrowCell.innerHTML = opened ? "&#9660;" : "&#9654;"
})

function isDateRangeFiltered(): boolean {
  if (RAW_DATA.length === 0) return false
  const df = byId<HTMLInputElement>("filterDateFrom").value
  const dt = byId<HTMLInputElement>("filterDateTo").value
  if (activeDatePreset === "all") {
    return (fullMinDate !== "" && df !== "" && df !== fullMinDate) || (fullMaxDate !== "" && dt !== "" && dt !== fullMaxDate)
  }
  if (activeDatePreset === "custom") {
    if (!df && !dt) return false
    if (fullMinDate && fullMaxDate && df === fullMinDate && dt === fullMaxDate) return false
  }
  return true
}

function countActiveFilters(): number {
  let n = isDateRangeFiltered() ? 1 : 0
  for (const id of FACET_IDS) {
    if (byId<HTMLSelectElement>(id).value !== "all") n++
  }
  if (byId<HTMLInputElement>("filterSearch").value.trim() !== "") n++
  return n
}

function updateFilterChrome(): void {
  const q = byId<HTMLInputElement>("filterSearch").value
  byId("filterSearchClear").hidden = q.length === 0
  const resetBtn = byId("filterReset")
  const count = countActiveFilters()
  resetBtn.textContent = count > 0 ? `Reset (${count})` : "Reset"
  resetBtn.setAttribute("data-active", count > 0 ? "true" : "false")
}

function refresh(): void {
  updateFilterChrome()
  renderHeatmap(getHeatmapBaseData())
  const data = getFilteredData()
  renderSummary(data)
  renderModelMix(data)
  updateSubtitle(data)
  if (chartAvailable()) {
    const series = buildChartSeries(data, COST_DISPLAY)
    charts.render(series, byId<HTMLInputElement>("toggleStack").checked)
  }
  renderSessionTable(data)
  renderDetailTable(data)
}

let searchTimer: ReturnType<typeof setTimeout> | null = null

function clearSearch(): void {
  if (searchTimer != null) clearTimeout(searchTimer)
  const el = byId<HTMLInputElement>("filterSearch")
  if (el.value === "") return
  el.value = ""
  refresh()
}

function onManualDateChange(which: "from" | "to"): void {
  const fromVal = byId<HTMLInputElement>("filterDateFrom").value
  const toVal = byId<HTMLInputElement>("filterDateTo").value
  if (activeDatePreset === "day" || activeDatePreset === "today" || activeDatePreset === "lastN") {
    dateFromPinned = !!fromVal
    dateToPinned = !!toVal
  } else {
    if (which === "from") dateFromPinned = !!fromVal
    if (which === "to") dateToPinned = !!toVal
  }
  activeDatePreset = !fromVal && !toVal ? "all" : "custom"
  syncPresetChrome()
  refresh()
}

function activateLastN(): void {
  if (activeDatePreset === "lastN") return
  applyDatePreset("lastN", true)
  refresh()
}

function setSingleDayFilter(dateStr: string): void {
  if (dateStr === localDateStr(0)) {
    applyDatePreset("today", false)
  } else {
    activeDatePreset = "day"
    byId<HTMLInputElement>("filterDateFrom").value = dateStr
    byId<HTMLInputElement>("filterDateTo").value = dateStr
    syncPresetChrome()
  }
}

function stepDay(delta: number): void {
  const targets = dayStepTargets()
  const target = delta < 0 ? targets.prev : targets.next
  if (!target) return
  setSingleDayFilter(target)
  refresh()
}

const TIP_MAX_WIDTH = 360
const TIP_VIEWPORT_PAD = 16
const tipEl = document.createElement("div")
tipEl.className = "tip-box"
document.body.appendChild(tipEl)

function showTip(el: HTMLElement, x: number, y: number): void {
  tipEl.textContent = el.getAttribute("data-tip")
  tipEl.style.display = "block"
  const maxLeft =
    typeof window !== "undefined" && window.innerWidth
      ? Math.max(8, window.innerWidth - TIP_MAX_WIDTH - TIP_VIEWPORT_PAD)
      : x
  tipEl.style.left = `${Math.min(x, maxLeft)}px`
  tipEl.style.top = `${y + 14}px`
}

function hideTip(): void {
  tipEl.style.display = "none"
}

byId("toggleStack").addEventListener("change", refresh)
byId("filterDateFrom").addEventListener("change", () => onManualDateChange("from"))
byId("filterDateTo").addEventListener("change", () => onManualDateChange("to"))
byId("presetAll").addEventListener("click", () => {
  applyDatePreset("all", false)
  refresh()
})
byId("dayPrev").addEventListener("click", () => stepDay(-1))
byId("presetToday").addEventListener("click", () => {
  applyDatePreset("today", false)
  refresh()
})
byId("dayNext").addEventListener("click", () => stepDay(1))
byId("presetLastN").addEventListener("click", activateLastN)
byId("presetLastNWrap").addEventListener("click", (e) => {
  if (e && e.target === document.getElementById("filterLastDays")) return
  activateLastN()
})
byId("filterLastDays").addEventListener("focus", activateLastN)
byId("filterLastDays").addEventListener("click", activateLastN)
byId("filterLastDays").addEventListener("input", () => {
  if (applyDatePreset("lastN", false)) refresh()
})
byId("filterLastDays").addEventListener("change", () => {
  applyDatePreset("lastN", true)
  refresh()
})
for (const id of FACET_IDS) {
  byId(id).addEventListener("change", refresh)
}
byId("filterSearch").addEventListener("input", () => {
  updateFilterChrome()
  if (searchTimer != null) clearTimeout(searchTimer)
  searchTimer = setTimeout(refresh, 200)
})
byId("filterSearch").addEventListener("keydown", (e) => {
  if (e && (e as KeyboardEvent).key === "Escape") clearSearch()
})
byId("filterSearchClear").addEventListener("click", clearSearch)
byId("pageSize").addEventListener("change", refresh)

for (const [id, metric] of HM_METRICS) {
  const btn = byIdOpt(id)
  if (!btn) continue
  btn.addEventListener("click", () => {
    if (heatmapMetric === metric) return
    heatmapMetric = metric
    renderHeatmap(getHeatmapBaseData())
  })
}

function heatmapCellFromTarget(node: EventTarget | null): HTMLElement | null {
  const el = node as HTMLElement | null
  return el && el.closest ? (el.closest(".hm-cell") as HTMLElement | null) : null
}

const heatmapGridEl = byIdOpt("heatmapGrid")
if (heatmapGridEl) {
  heatmapGridEl.addEventListener("click", (e) => {
    const cell = heatmapCellFromTarget(e && e.target)
    if (!cell) return
    const d = cell.getAttribute("data-date")
    if (d) selectHeatmapDate(d)
  })
  heatmapGridEl.addEventListener("mouseover", (e) => {
    const cell = heatmapCellFromTarget(e && e.target)
    if (cell) showTip(cell, (e as MouseEvent).clientX, (e as MouseEvent).clientY)
  })
  heatmapGridEl.addEventListener("mousemove", (e) => {
    const cell = heatmapCellFromTarget(e && e.target)
    if (cell) showTip(cell, (e as MouseEvent).clientX, (e as MouseEvent).clientY)
    else hideTip()
  })
  heatmapGridEl.addEventListener("mouseout", (e) => {
    if (!heatmapCellFromTarget(e && (e as MouseEvent).relatedTarget)) hideTip()
  })
  heatmapGridEl.addEventListener("focusin", (e) => {
    const cell = heatmapCellFromTarget(e && e.target)
    if (cell && cell.getBoundingClientRect) {
      const r = cell.getBoundingClientRect()
      showTip(cell, r.left, r.bottom)
    }
  })
  heatmapGridEl.addEventListener("focusout", hideTip)
}

document.querySelectorAll<HTMLElement>(".tip-trigger").forEach((el) => {
  el.tabIndex = 0
  el.setAttribute("aria-label", el.getAttribute("data-tip") || "")
  el.addEventListener("mouseenter", (e) => showTip(el, (e as MouseEvent).clientX, (e as MouseEvent).clientY))
  el.addEventListener("mousemove", (e) => showTip(el, (e as MouseEvent).clientX, (e as MouseEvent).clientY))
  el.addEventListener("mouseleave", hideTip)
  el.addEventListener("focus", () => {
    const r = el.getBoundingClientRect()
    showTip(el, r.left, r.bottom)
  })
  el.addEventListener("blur", hideTip)
})

byId("filterReset").addEventListener("click", () => {
  for (const id of FACET_IDS) {
    byId<HTMLSelectElement>(id).value = "all"
  }
  byId<HTMLInputElement>("filterSearch").value = ""
  byId<HTMLInputElement>("filterLastDays").value = "7"
  applyDatePreset("all", false)
  refresh()
})

applyCostLabels()
populateFilters(false)
applySortIndicators()
refresh()

if (LIVE_MODE) {
  let lastEtag: string | null = INITIAL_ETAG
  let lastCursor: string | null = INITIAL_CURSOR
  let liveInFlight = false
  let autoTimer: ReturnType<typeof setInterval> | null = null
  const btnRefresh = byIdOpt<HTMLButtonElement>("btnRefresh")
  const selAuto = byIdOpt<HTMLSelectElement>("autoRefresh")
  const liveStatus = byIdOpt("liveStatus")

  const fmtClock = (iso?: string): string => {
    let d = iso ? new Date(iso) : new Date()
    if (Number.isNaN(d.getTime())) d = new Date()
    const pad = (n: number) => String(n).padStart(2, "0")
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  }

  const setLastUpdated = (iso?: string): void => {
    if (liveStatus) liveStatus.textContent = `Last updated: ${fmtClock(iso)}`
  }

  setLastUpdated()

  let rawIndexByKey: Map<string, number> | null = null

  const clientSortKey = (r: LlmCallRecord): number => Date.parse(r.completedAt || r.created) || 0

  const ensureRawIndex = (): Map<string, number> => {
    if (rawIndexByKey) return rawIndexByKey
    rawIndexByKey = new Map()
    for (let i = 0; i < RAW_DATA.length; i++) {
      const k = RAW_DATA[i]!.messageKey || ""
      if (k) rawIndexByKey.set(k, i)
    }
    return rawIndexByKey
  }

  const mergeDeltaRecords = (
    delta: ReadonlyArray<LlmCallRecord>,
  ): { changed: boolean; replaced: boolean; added: LlmCallRecord[] } => {
    if (!delta || delta.length === 0) return { changed: false, replaced: false, added: [] }
    const idxMap = ensureRawIndex()
    let needsSort = false
    let replaced = false
    const added: LlmCallRecord[] = []
    for (let i = 0; i < delta.length; i++) {
      const r = delta[i]!
      const k = r.messageKey || ""
      if (k && idxMap.has(k)) {
        RAW_DATA[idxMap.get(k)!] = r
        replaced = true
        needsSort = true
      } else {
        const prevTail = RAW_DATA.length > 0 ? clientSortKey(RAW_DATA[RAW_DATA.length - 1]!) : -Infinity
        if (clientSortKey(r) < prevTail) needsSort = true
        if (k) idxMap.set(k, RAW_DATA.length)
        RAW_DATA.push(r)
        added.push(r)
      }
    }
    if (needsSort) {
      RAW_DATA.sort((a, b) => clientSortKey(a) - clientSortKey(b))
      rawIndexByKey = null
    }
    return { changed: true, replaced, added }
  }

  type LivePayload = {
    mode?: "full" | "delta"
    cursor?: string
    updatedAt?: string
    cost?: unknown
    records?: LlmCallRecord[]
  }

  const applyLiveData = (payload: LivePayload): void => {
    let costChanged = false
    if (payload.cost) {
      const nextCost = ensureCostDisplay(payload.cost)
      if (JSON.stringify(nextCost) !== JSON.stringify(COST_DISPLAY)) {
        COST_DISPLAY = nextCost
        applyCostLabels()
        costChanged = true
      }
    }
    const incoming = Array.isArray(payload.records) ? payload.records : []
    if (payload.mode === "delta") {
      const merged = mergeDeltaRecords(incoming)
      if (!merged.changed && !costChanged) return
      populateFilters(true)
      if (costChanged || merged.replaced) {
        refresh()
        return
      }
      const f = getFilterCriteria()
      for (let i = 0; i < merged.added.length; i++) {
        if (matchesNonDateFilters(merged.added[i]!, f)) {
          refresh()
          return
        }
      }
      updateSubtitle(getFilteredData())
      return
    }
    RAW_DATA = incoming
    rawIndexByKey = null
    populateFilters(true)
    refresh()
  }

  const fetchLiveData = (): Promise<void> => {
    if (liveInFlight) return Promise.resolve()
    liveInFlight = true
    if (btnRefresh) btnRefresh.disabled = true
    if (liveStatus) liveStatus.textContent = "Refreshing..."
    const url = lastCursor ? `/api/data?since=${encodeURIComponent(lastCursor)}` : "/api/data"
    const headers: Record<string, string> = lastEtag ? { "If-None-Match": lastEtag } : {}
    return Promise.resolve(fetch(url, { headers, cache: "no-store" }))
      .then((res) => {
        if (res.status === 304) {
          setLastUpdated()
          return
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const etag = res.headers && res.headers.get("etag")
        if (etag) lastEtag = etag
        return res.json().then((payload: LivePayload) => {
          if (payload.cursor) lastCursor = payload.cursor
          applyLiveData(payload)
          setLastUpdated(payload.updatedAt)
        })
      })
      .catch(() => {
        if (liveStatus) liveStatus.textContent = "Refresh failed"
      })
      .finally(() => {
        liveInFlight = false
        if (btnRefresh) btnRefresh.disabled = false
      })
  }

  if (btnRefresh) btnRefresh.addEventListener("click", fetchLiveData)
  if (selAuto) {
    selAuto.addEventListener("change", () => {
      if (autoTimer != null) {
        clearInterval(autoTimer)
        autoTimer = null
      }
      const ms = parseInt(selAuto.value, 10)
      if (ms > 0) autoTimer = setInterval(fetchLiveData, ms)
    })
  }
}
