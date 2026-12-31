import { mergeRecordInto } from "../../src/timeline/dedupe.ts"
import type { LlmCallRecord } from "../../src/timeline/types.ts"
import { recordSortKey } from "./date-utils.ts"
import { type CostDisplayState, costDisplayEqual, ensureCostDisplay } from "./metrics.ts"

export type LivePayload = {
  mode?: "full" | "delta"
  cursor?: string
  updatedAt?: string
  cost?: unknown
  records?: LlmCallRecord[]
}

export type DeltaMergeResult = {
  changed: boolean
  replaced: boolean
  added: LlmCallRecord[]
}

export function mergeDeltaRecords(
  records: LlmCallRecord[],
  indexByKey: Map<string, number>,
  delta: ReadonlyArray<LlmCallRecord>,
): DeltaMergeResult {
  if (!delta || delta.length === 0) {
    return { changed: false, replaced: false, added: [] }
  }
  let changed = false
  let needsSort = false
  let replaced = false
  const added: LlmCallRecord[] = []
  for (let i = 0; i < delta.length; i++) {
    const r = delta[i]!
    const prevTail = records.length > 0 ? recordSortKey(records[records.length - 1]!) : -Infinity
    const status = mergeRecordInto(records, indexByKey, r)
    if (status === "ignored") continue
    changed = true
    if (status === "updated") {
      replaced = true
      needsSort = true
    } else {
      if (recordSortKey(r) < prevTail) needsSort = true
      added.push(r)
    }
  }
  if (needsSort) {
    records.sort((a, b) => recordSortKey(a) - recordSortKey(b))
    indexByKey.clear()
    for (let i = 0; i < records.length; i++) {
      const k = records[i]!.messageKey || ""
      if (k) indexByKey.set(k, i)
    }
  }
  return { changed, replaced, added }
}

function fmtClock(iso?: string): string {
  let d = iso ? new Date(iso) : new Date()
  if (Number.isNaN(d.getTime())) d = new Date()
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

export type LiveControllerDeps = {
  initialEtag: string | null
  initialCursor: string | null
  btnRefresh: HTMLButtonElement | null
  selAuto: HTMLSelectElement | null
  liveStatus: HTMLElement | null
  getRawData: () => LlmCallRecord[]
  setRawData: (records: LlmCallRecord[]) => void
  getCostDisplay: () => CostDisplayState
  setCostDisplay: (next: CostDisplayState) => void
  populateFilters: (preserve: boolean) => boolean
  refresh: () => void
  matchesCurrentNonDateFilters: (r: LlmCallRecord) => boolean
  updateSubtitleForCurrentFilters: () => void
}

export function initLiveController(deps: LiveControllerDeps): { fetchLiveData: () => Promise<void> } {
  let lastEtag: string | null = deps.initialEtag
  let lastCursor: string | null = deps.initialCursor
  let liveInFlight = false
  let autoTimer: ReturnType<typeof setInterval> | null = null
  let rawIndexByKey: Map<string, number> | null = null

  const setLastUpdated = (iso?: string): void => {
    if (deps.liveStatus) deps.liveStatus.textContent = `Last updated: ${fmtClock(iso)}`
  }

  setLastUpdated()

  const ensureRawIndex = (): Map<string, number> => {
    if (rawIndexByKey) return rawIndexByKey
    const raw = deps.getRawData()
    rawIndexByKey = new Map()
    for (let i = 0; i < raw.length; i++) {
      const k = raw[i]!.messageKey || ""
      if (k) rawIndexByKey.set(k, i)
    }
    return rawIndexByKey
  }

  const applyLiveData = (payload: LivePayload): void => {
    let costChanged = false
    if (payload.cost) {
      const nextCost = ensureCostDisplay(payload.cost)
      if (!costDisplayEqual(nextCost, deps.getCostDisplay())) {
        deps.setCostDisplay(nextCost)
        costChanged = true
      }
    }
    const incoming = Array.isArray(payload.records) ? payload.records : []
    if (payload.mode === "delta") {
      const raw = deps.getRawData()
      const wasEmpty = raw.length === 0
      const merged = mergeDeltaRecords(raw, ensureRawIndex(), incoming)
      if (!merged.changed && !costChanged) return
      const boundsChanged = deps.populateFilters(true)
      if (costChanged || merged.replaced || wasEmpty || boundsChanged) {
        deps.refresh()
        return
      }
      for (let i = 0; i < merged.added.length; i++) {
        if (deps.matchesCurrentNonDateFilters(merged.added[i]!)) {
          deps.refresh()
          return
        }
      }
      deps.updateSubtitleForCurrentFilters()
      return
    }
    deps.setRawData(incoming)
    rawIndexByKey = null
    deps.populateFilters(true)
    deps.refresh()
  }

  const fetchLiveData = async (): Promise<void> => {
    if (liveInFlight) return
    liveInFlight = true
    if (deps.btnRefresh) deps.btnRefresh.disabled = true
    if (deps.liveStatus) deps.liveStatus.textContent = "Refreshing..."
    try {
      const url = lastCursor ? `/api/data?since=${encodeURIComponent(lastCursor)}` : "/api/data"
      const headers: Record<string, string> = lastEtag ? { "If-None-Match": lastEtag } : {}
      const res = await fetch(url, { headers, cache: "no-store" })
      if (res.status === 304) {
        setLastUpdated()
        return
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const nextEtag = res.headers && res.headers.get("etag")
      const payload = (await res.json()) as LivePayload
      applyLiveData(payload)
      if (nextEtag) lastEtag = nextEtag
      if (payload.cursor) lastCursor = payload.cursor
      setLastUpdated(payload.updatedAt)
    } catch {
      if (deps.liveStatus) deps.liveStatus.textContent = "Refresh failed"
    } finally {
      liveInFlight = false
      if (deps.btnRefresh) deps.btnRefresh.disabled = false
    }
  }

  if (deps.btnRefresh) deps.btnRefresh.addEventListener("click", fetchLiveData)
  if (deps.selAuto) {
    deps.selAuto.addEventListener("change", () => {
      if (autoTimer != null) {
        clearInterval(autoTimer)
        autoTimer = null
      }
      const ms = parseInt(deps.selAuto!.value, 10)
      if (ms > 0) autoTimer = setInterval(fetchLiveData, ms)
    })
  }

  return { fetchLiveData }
}
