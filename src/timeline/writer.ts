import { appendFile, mkdir, unlink } from "node:fs/promises"
import { dirname } from "node:path"
import type { TimelineConfig } from "../plugin-config.ts"
import type { LlmCallRecord } from "./types.ts"
import { rotateFileBySize, trimFileToMaxLines } from "./rotation.ts"
import {
  listTimelineLogFiles,
  listTimelineLogFilesChronological,
} from "./files.ts"

export {
  DEFAULT_TIMELINE_DIR,
  TIMELINE_FILE_PREFIX,
  compareTimelineLogsForPurge,
  localDateKey,
  parseTimelineLogBasename,
  resolveTimelineDir,
  timelineDailyLogPath,
} from "./files.ts"

export type TimelineWriteOptions = Pick<
  TimelineConfig,
  "maxLinesPerFile" | "rotateMaxBytes" | "retainRotated"
>

export function serializeRecord(record: LlmCallRecord): string {
  return JSON.stringify(record) + "\n"
}

/** Delete `timeline-*.jsonl*` older than `maxAgeDays` (by mtime). */
export async function purgeTimelineLogsOlderThan(
  logsDir: string,
  maxAgeDays: number,
): Promise<void> {
  if (maxAgeDays <= 0) return
  const cutoff = Date.now() - maxAgeDays * 86_400_000
  const { files } = await listTimelineLogFiles(logsDir)
  for (const { path, mtimeMs } of files) {
    if (mtimeMs < cutoff) await unlink(path).catch(() => {})
  }
}

/** Keep at most `maxLogFiles` timeline files; delete earliest logs (date, then backup roll). */
export async function purgeTimelineLogsOverCount(
  logsDir: string,
  maxLogFiles: number,
): Promise<void> {
  if (maxLogFiles <= 0) return
  const { files } = await listTimelineLogFilesChronological(logsDir)
  if (files.length <= maxLogFiles) return
  const remove = files.length - maxLogFiles
  for (let i = 0; i < remove; i++) {
    await unlink(files[i].path).catch(() => {})
  }
}

/** Age purge first, then enforce total file cap. */
export async function purgeTimelineLogDir(
  logsDir: string,
  opts: { maxAgeDays: number; maxLogFiles: number },
): Promise<void> {
  await purgeTimelineLogsOlderThan(logsDir, opts.maxAgeDays)
  await purgeTimelineLogsOverCount(logsDir, opts.maxLogFiles)
}

export async function appendTimelineRecord(
  logPath: string,
  record: LlmCallRecord,
  rotation?: TimelineWriteOptions,
): Promise<void> {
  await mkdir(dirname(logPath), { recursive: true })
  const maxLines = rotation?.maxLinesPerFile ?? 0
  const maxBytes = rotation?.rotateMaxBytes ?? 0
  const retain = rotation?.retainRotated ?? 5

  if (maxBytes > 0) {
    await rotateFileBySize(logPath, maxBytes, retain)
  }
  await appendFile(logPath, serializeRecord(record), "utf8")
  if (maxLines > 0) {
    await trimFileToMaxLines(logPath, maxLines)
  }
}
