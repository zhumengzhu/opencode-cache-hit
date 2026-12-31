import type { LlmCallRecord } from "../../src/timeline/types.ts"
import { chartAvailable, createDashboardCharts } from "./charts.ts"
import { computeDayStepTargets, localDateStr, recordDayStr, uniqueSortedDates } from "./date-utils.ts"
import { HM_METRICS, type HeatmapMetricKey, buildHeatmapView } from "./heatmap.ts"
import { initLiveController } from "./live.ts"
import { type CostDisplayState, buildChartSeries, ensureCostDisplay, shortSession } from "./metrics.ts"
import { formatSubtitleText, renderModelMixView, renderSummaryHtml } from "./summary.ts"
import {
  type DetailSort,
  detailDefaultDir,
  isDetailSortKey,
  renderDetailTableHtml,
  renderSessionTableHtml,
} from "./tables.ts"
import { createTooltipController } from "./tooltip.ts"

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
  byId("summaryGrid").innerHTML = renderSummaryHtml(data, COST_DISPLAY)
}

function renderModelMix(data: ReadonlyArray<LlmCallRecord>): void {
  const view = renderModelMixView(data)
  byId("modelMixMeta").textContent = view.metaText
  byId("modelMixRows").innerHTML = view.rowsHtml
}

function updateSubtitle(data: ReadonlyArray<LlmCallRecord>): void {
  byId("subtitle").textContent = formatSubtitleText(data, RAW_DATA.length, LIVE_MODE)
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

function populateFilters(preserve: boolean): boolean {
  const prevMin = fullMinDate
  const prevMax = fullMaxDate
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
  const newMin = sortedDates[0] ?? ""
  const newMax = sortedDates[sortedDates.length - 1] ?? ""

  if (preserve && (activeDatePreset === "today" || activeDatePreset === "lastN")) {
    fullMinDate = newMin
    fullMaxDate = newMax
    if (!newMin) {
      autoMinDate = ""
      autoMaxDate = ""
    }
    if (!applyDatePreset(activeDatePreset, false)) {
      syncPresetChrome()
    }
  } else if (sortedDates.length > 0) {
    if (!preserve) {
      applyDatePreset("all", false, sortedDates)
    } else {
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
    const fromEl = byId<HTMLInputElement>("filterDateFrom")
    const toEl = byId<HTMLInputElement>("filterDateTo")
    if (!dateFromPinned) fromEl.value = ""
    if (!dateToPinned) toEl.value = ""
    if (activeDatePreset === "day" && !fromEl.value && !toEl.value) {
      activeDatePreset = "all"
    }
    syncPresetChrome()
  }
  return fullMinDate !== prevMin || fullMaxDate !== prevMax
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

function filterByDateRange(rows: ReadonlyArray<LlmCallRecord>, f: FilterCriteria): LlmCallRecord[] {
  if (!f.df && !f.dt) return rows.slice()
  return rows.filter((r) => {
    const d = recordDayStr(r)
    if (!d) return false
    if (f.df && d < f.df) return false
    if (f.dt && d > f.dt) return false
    return true
  })
}

function getHeatmapBaseData(f: FilterCriteria = getFilterCriteria()): LlmCallRecord[] {
  return RAW_DATA.filter((r) => matchesNonDateFilters(r, f))
}

function getFilteredData(f: FilterCriteria = getFilterCriteria()): LlmCallRecord[] {
  return filterByDateRange(getHeatmapBaseData(f), f)
}

const tooltip = createTooltipController()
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
  const activeEl = document.activeElement as HTMLElement | null
  if (activeEl?.classList?.contains("hm-cell")) {
    focusedDate = activeEl.getAttribute("data-date")
  }
  tooltip.hide()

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
    if (restored?.focus) restored.focus()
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
      DETAIL_SORT.dir = detailDefaultDir(key)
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
  const f = getFilterCriteria()
  const baseData = getHeatmapBaseData(f)
  renderHeatmap(baseData)
  const data = filterByDateRange(baseData, f)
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
  if (e.key === "Escape") clearSearch()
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

tooltip.bindHeatmapGrid(byIdOpt("heatmapGrid"), selectHeatmapDate)
tooltip.bindStaticTriggers()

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
  initLiveController({
    initialEtag: INITIAL_ETAG,
    initialCursor: INITIAL_CURSOR,
    btnRefresh: byIdOpt<HTMLButtonElement>("btnRefresh"),
    selAuto: byIdOpt<HTMLSelectElement>("autoRefresh"),
    liveStatus: byIdOpt("liveStatus"),
    getRawData: () => RAW_DATA,
    setRawData: (records) => {
      RAW_DATA = records
    },
    getCostDisplay: () => COST_DISPLAY,
    setCostDisplay: (next) => {
      COST_DISPLAY = next
      applyCostLabels()
    },
    populateFilters,
    refresh,
    matchesCurrentNonDateFilters: (r) => matchesNonDateFilters(r, getFilterCriteria()),
    updateSubtitleForCurrentFilters: () => updateSubtitle(getFilteredData()),
  })
}
