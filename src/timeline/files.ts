import { readdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type { TimelineConfig } from "../plugin-config.ts"

export const DEFAULT_TIMELINE_DIR = join(homedir(), ".local", "share", "opencode", "logs", "cache-hit")
export const TIMELINE_FILE_PREFIX = "timeline"

export function resolveTimelineDir(config: TimelineConfig): string {
  const raw = (config.dir ?? "").trim()
  if (!raw) return DEFAULT_TIMELINE_DIR
  return raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw
}

/** Local calendar day `YYYY-MM-DD` for daily log files. */
export function localDateKey(ms = Date.now()): string {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, "0")
  const day = String(d.getDate()).padStart(2, "0")
  return `${y}-${m}-${day}`
}

/** Active daily log: `logs/timeline-2026-05-31.jsonl`; rolls to `.jsonl.1` when over size. */
export function timelineDailyLogPath(logsDir: string, dateKey: string): string {
  return join(logsDir, `${TIMELINE_FILE_PREFIX}-${dateKey}.jsonl`)
}

const TIMELINE_FILE_RE = /^timeline-\d{4}-\d{2}-\d{2}\.jsonl(\.\d+)?$/

/** Parsed daily log name: `roll` 0 = active file, `.1`…`.N` = older backups. */
export function parseTimelineLogBasename(name: string): { dateKey: string; roll: number } | null {
  const m = /^timeline-(\d{4}-\d{2}-\d{2})\.jsonl(?:\.(\d+))?$/.exec(name)
  if (!m) return null
  return { dateKey: m[1], roll: m[2] ? Number.parseInt(m[2], 10) : 0 }
}

/** Sort key for chronological/purge order: oldest calendar day first, then highest backup index. */
export function compareTimelineLogsForPurge(aPath: string, bPath: string): number {
  const a = parseTimelineLogBasename(aPath.split(/[/\\]/).pop() ?? "")
  const b = parseTimelineLogBasename(bPath.split(/[/\\]/).pop() ?? "")
  if (!a || !b) return 0
  if (a.dateKey !== b.dateKey) return a.dateKey.localeCompare(b.dateKey)
  return b.roll - a.roll
}

export type TimelineLogFileEntry = {
  path: string
  mtimeMs: number
  size: number
  ctimeMs: number
  mode: number
  ino: number
}

export type TimelineLogListing = {
  files: TimelineLogFileEntry[]
  /** True when `readdir` or `stat` failed with a non-`ENOENT` error. */
  hadError: boolean
}

function isEnoent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === "ENOENT"
}

export async function listTimelineLogFiles(logsDir: string): Promise<TimelineLogListing> {
  let names: string[]
  try {
    names = await readdir(logsDir)
  } catch (err) {
    return { files: [], hadError: !isEnoent(err) }
  }

  let hadError = false
  const results = await Promise.all(
    names
      .filter((name) => TIMELINE_FILE_RE.test(name))
      .map(async (name): Promise<TimelineLogFileEntry | null> => {
        const path = join(logsDir, name)
        try {
          const s = await stat(path)
          return {
            path,
            mtimeMs: s.mtimeMs,
            size: s.size,
            ctimeMs: s.ctimeMs,
            mode: s.mode,
            ino: s.ino,
          }
        } catch (err) {
          if (!isEnoent(err)) hadError = true
          return null
        }
      }),
  )

  const files = results.filter((entry): entry is TimelineLogFileEntry => entry !== null)
  return { files, hadError }
}

export async function listTimelineLogFilesChronological(logsDir: string): Promise<TimelineLogListing> {
  const { files, hadError } = await listTimelineLogFiles(logsDir)
  files.sort((a, b) => {
    const byLog = compareTimelineLogsForPurge(a.path, b.path)
    if (byLog !== 0) return byLog
    return a.mtimeMs - b.mtimeMs
  })
  return { files, hadError }
}
