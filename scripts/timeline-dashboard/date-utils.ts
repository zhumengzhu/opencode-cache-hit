/**
 * Pure calendar/date helpers shared between the Node/Bun dashboard script and
 * the bundled browser client.
 */

export function isValidDayStr(s: unknown): s is string {
  if (typeof s !== "string") return false
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const y = Number(s.slice(0, 4))
  const m = Number(s.slice(5, 7))
  const d = Number(s.slice(8, 10))
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

export function recordDayStr(r: { created?: unknown } | null | undefined): string {
  if (!r || typeof r.created !== "string") return ""
  if (r.created.length > 10 && r.created[10] !== "T") return ""
  const d = r.created.slice(0, 10)
  return isValidDayStr(d) ? d : ""
}

export function recordSortKey(r: { completedAt?: string; created?: string }): number {
  return Date.parse(r.completedAt || r.created || "") || 0
}

export function uniqueSortedDates(records: ReadonlyArray<{ created?: unknown }>): string[] {
  const set = new Set<string>()
  for (let i = 0; i < records.length; i++) {
    const d = recordDayStr(records[i])
    if (d) set.add(d)
  }
  return Array.from(set).sort()
}

export function fmtLocalDate(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export function localDateStr(offsetDays = 0, now?: Date): string {
  const d = now ? new Date(now.getTime()) : new Date()
  d.setHours(12, 0, 0, 0)
  d.setDate(d.getDate() + offsetDays)
  return fmtLocalDate(d)
}

export function parseLocalDate(dateStr: string): Date {
  const parts = dateStr.split("-")
  return new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]), 12, 0, 0, 0)
}

export function shiftDateStr(dateStr: string, deltaDays: number): string {
  const d = parseLocalDate(dateStr)
  d.setDate(d.getDate() + deltaDays)
  return fmtLocalDate(d)
}

export function computeDayStepTargets(opts: {
  df: string
  dt: string
  fullMinDate: string
  fullMaxDate: string
  liveMode: boolean
  today: string
}): { prev: string | null; next: string | null } {
  const { df, dt, fullMinDate, fullMaxDate, liveMode, today } = opts
  const minDay = isValidDayStr(fullMinDate) ? fullMinDate : ""
  const maxDay = !isValidDayStr(fullMaxDate)
    ? ""
    : liveMode
      ? fullMaxDate > today
        ? fullMaxDate
        : today
      : fullMaxDate
  if (!minDay || !maxDay) return { prev: null, next: null }

  let prev: string | null
  if (df && dt && df === dt) {
    prev = shiftDateStr(df, -1)
  } else if (dt && dt < today) {
    prev = dt
  } else {
    const yesterday = shiftDateStr(today, -1)
    prev = yesterday < minDay ? dt || maxDay : yesterday
  }
  if (prev > maxDay) prev = maxDay
  if (prev < minDay) prev = null

  let next: string | null = null
  if (dt && dt < maxDay) {
    const cand = dt < minDay ? minDay : shiftDateStr(dt, 1)
    next = cand > maxDay ? maxDay : cand
  }
  return { prev, next }
}

export function computeHeatmapAnchorEnd(opts: {
  hasRecords: boolean
  fullMaxDate: string
  liveMode: boolean
  today: string
}): string {
  const { hasRecords, fullMaxDate, liveMode, today } = opts
  if (!hasRecords || !isValidDayStr(fullMaxDate)) return today
  if (liveMode && fullMaxDate >= shiftDateStr(today, -30)) {
    return fullMaxDate > today ? fullMaxDate : today
  }
  return fullMaxDate
}
