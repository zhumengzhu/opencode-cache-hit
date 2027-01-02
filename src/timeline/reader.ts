import { readFile, stat } from "node:fs/promises"
import { sep } from "node:path"
import { compareAssistantMessages } from "../stats.ts"
import type { AssistantMessage } from "../types.ts"
import { mergeRecordInto } from "./dedupe.ts"
import { listTimelineLogFilesChronological, type TimelineLogFileEntry } from "./files.ts"
import { parseTimelineRecord, recordToAssistantMessage } from "./records.ts"
import type { LlmCallRecord } from "./types.ts"

export { recordToAssistantMessage } from "./records.ts"

export type TimelineFirstPartEntry = {
  messageId: string
  startTime: number
  source?: "sdk" | "tui"
}

export type TimelineSessionReadResult = {
  messages: AssistantMessage[]
  firstPartTimes: TimelineFirstPartEntry[]
  /** True when at least one non-ENOENT directory/stat/file read failed. */
  hadError: boolean
}

type FileIndexEntry = {
  mtimeMs: number
  size: number
  sessionIds: Set<string>
  /** Parsed per-session deduped records (present while within parsed cache byte budget). */
  bySession: Map<string, LlmCallRecord[]> | null
  approxBytes: number
}

type StatFingerprint = {
  ino: number
  mode: number
  ctimeMs: number
  mtimeMs: number
  size: number
}

type FailedPathState = {
  fingerprint: StatFingerprint | null
  retryAt: number
}

export type TimelineReader = {
  readSession: (logsDir: string, sessionId: string) => Promise<TimelineSessionReadResult>
  clear: () => void
}

const DEFAULT_MAX_PARSED_BYTES = 16 * 1024 * 1024
const DEFAULT_ERROR_COOLDOWN_MS = 10_000
const READ_CONCURRENCY = 4

function parseRecordsFromText(text: string): {
  sessionIds: Set<string>
  bySession: Map<string, LlmCallRecord[]>
} {
  const sessionIds = new Set<string>()
  const bySession = new Map<string, LlmCallRecord[]>()
  const indexBySession = new Map<string, Map<string, number>>()

  for (const line of text.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let raw: unknown
    try {
      raw = JSON.parse(trimmed)
    } catch {
      continue
    }
    const rec = parseTimelineRecord(raw)
    if (!rec) continue
    sessionIds.add(rec.sessionId)
    let list = bySession.get(rec.sessionId)
    let keyIndex = indexBySession.get(rec.sessionId)
    if (!list || !keyIndex) {
      list = []
      keyIndex = new Map()
      bySession.set(rec.sessionId, list)
      indexBySession.set(rec.sessionId, keyIndex)
    }
    mergeRecordInto(list, keyIndex, rec)
  }

  return { sessionIds, bySession }
}

async function readSessionRecordsDirect(filePath: string, sessionId: string): Promise<LlmCallRecord[]> {
  const text = await readFile(filePath, "utf8")
  const quotedSessionId = JSON.stringify(sessionId)
  const records: LlmCallRecord[] = []
  const indexByKey = new Map<string, number>()

  for (const line of text.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed || !trimmed.includes(quotedSessionId)) continue
    let raw: unknown
    try {
      raw = JSON.parse(trimmed)
    } catch {
      continue
    }
    const rec = parseTimelineRecord(raw)
    if (!rec || rec.sessionId !== sessionId) continue
    mergeRecordInto(records, indexByKey, rec)
  }

  return records
}

async function safeStatFingerprint(targetPath: string): Promise<StatFingerprint | null> {
  try {
    const s = await stat(targetPath)
    return {
      ino: s.ino,
      mode: s.mode,
      ctimeMs: s.ctimeMs,
      mtimeMs: s.mtimeMs,
      size: s.size,
    }
  } catch {
    return null
  }
}

function sameFingerprint(a: StatFingerprint | null, b: StatFingerprint | null): boolean {
  if (!a || !b) return false
  return (
    a.ino === b.ino &&
    a.mode === b.mode &&
    a.ctimeMs === b.ctimeMs &&
    a.mtimeMs === b.mtimeMs &&
    a.size === b.size
  )
}

function fingerprintFromEntry(entry: TimelineLogFileEntry): StatFingerprint {
  return {
    ino: entry.ino,
    mode: entry.mode,
    ctimeMs: entry.ctimeMs,
    mtimeMs: entry.mtimeMs,
    size: entry.size,
  }
}

/**
 * Stateful file-indexed timeline reader.
 *
 * Caches parsed records per `(filePath, mtimeMs, size)` within a bounded RAM budget
 * while retaining lightweight `sessionIds` membership for evicted huge archives, so
 * switching across sessions skips unrelated files and repeated cache hits issue zero
 * `readFile()` calls. Persistent non-`ENOENT` errors apply a stat-aware cooldown that
 * clears immediately if filesystem metadata (`chmod`, recreate, edit) changes.
 */
export function createTimelineReader(opts?: {
  maxParsedBytes?: number
  errorCooldownMs?: number
}): TimelineReader {
  const maxParsedBytes = opts?.maxParsedBytes ?? DEFAULT_MAX_PARSED_BYTES
  const errorCooldownMs = opts?.errorCooldownMs ?? DEFAULT_ERROR_COOLDOWN_MS

  const fileCache = new Map<string, FileIndexEntry>()
  const parsedLru = new Set<string>()
  let totalParsedBytes = 0

  const dirErrors = new Map<string, FailedPathState>()
  const fileErrors = new Map<string, FailedPathState>()
  const inflightFiles = new Map<
    string,
    Promise<{
      entry: FileIndexEntry | null
      bySession: Map<string, LlmCallRecord[]> | null
      hadError: boolean
    }>
  >()

  const dropParsedPayload = (path: string) => {
    const cached = fileCache.get(path)
    if (!cached) return
    if (cached.bySession !== null) {
      totalParsedBytes = Math.max(0, totalParsedBytes - cached.approxBytes)
      cached.bySession = null
      cached.approxBytes = 0
    }
    parsedLru.delete(path)
  }

  const touchParsedPayload = (path: string) => {
    if (!parsedLru.has(path)) return
    parsedLru.delete(path)
    parsedLru.add(path)
  }

  const storeCacheEntry = (path: string, entry: FileIndexEntry) => {
    dropParsedPayload(path)
    if (entry.approxBytes > maxParsedBytes) {
      entry.bySession = null
      entry.approxBytes = 0
    }
    fileCache.set(path, entry)
    if (entry.bySession !== null) {
      totalParsedBytes += entry.approxBytes
      parsedLru.add(path)
      while (totalParsedBytes > maxParsedBytes && parsedLru.size > 0) {
        const oldest = parsedLru.values().next().value
        if (oldest === undefined) break
        dropParsedPayload(oldest)
      }
    }
  }

  const pruneMissingFiles = (logsDir: string, livePaths: Set<string>) => {
    const dirPrefix = logsDir.endsWith(sep) ? logsDir : `${logsDir}${sep}`
    for (const cachedPath of fileCache.keys()) {
      if (cachedPath.startsWith(dirPrefix) && !livePaths.has(cachedPath)) {
        dropParsedPayload(cachedPath)
        fileCache.delete(cachedPath)
        fileErrors.delete(cachedPath)
      }
    }
  }

  const loadFileEntry = async (
    file: TimelineLogFileEntry,
    now: number,
  ): Promise<{
    entry: FileIndexEntry | null
    bySession: Map<string, LlmCallRecord[]> | null
    hadError: boolean
  }> => {
    const failed = fileErrors.get(file.path)
    const fp = fingerprintFromEntry(file)
    if (failed && now < failed.retryAt && sameFingerprint(failed.fingerprint, fp)) {
      return { entry: null, bySession: null, hadError: true }
    }

    const cached = fileCache.get(file.path)
    if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size) {
      touchParsedPayload(file.path)
      if (cached.bySession !== null) fileErrors.delete(file.path)
      return { entry: cached, bySession: cached.bySession, hadError: false }
    }

    const existingInflight = inflightFiles.get(file.path)
    if (existingInflight) return existingInflight

    const task = (async () => {
      try {
        const text = await readFile(file.path, "utf8")
        fileErrors.delete(file.path)
        const { sessionIds, bySession } = parseRecordsFromText(text)
        const entry: FileIndexEntry = {
          mtimeMs: file.mtimeMs,
          size: file.size,
          sessionIds,
          bySession,
          approxBytes: text.length * 2,
        }
        storeCacheEntry(file.path, entry)
        return { entry, bySession, hadError: false }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code
        if (code === "ENOENT") {
          dropParsedPayload(file.path)
          fileCache.delete(file.path)
          fileErrors.delete(file.path)
          return { entry: null, bySession: null, hadError: false }
        }
        if (errorCooldownMs > 0) {
          fileErrors.set(file.path, {
            fingerprint: await safeStatFingerprint(file.path),
            retryAt: Date.now() + errorCooldownMs,
          })
        }
        return { entry: null, bySession: null, hadError: true }
      }
    })().finally(() => {
      if (inflightFiles.get(file.path) === task) inflightFiles.delete(file.path)
    })

    inflightFiles.set(file.path, task)
    return task
  }

  const readSession = async (logsDir: string, sessionId: string): Promise<TimelineSessionReadResult> => {
    if (!logsDir || !sessionId) return { messages: [], firstPartTimes: [], hadError: false }

    const now = Date.now()
    const failedDir = dirErrors.get(logsDir)
    if (failedDir && now < failedDir.retryAt) {
      const currentFp = await safeStatFingerprint(logsDir)
      if (
        (failedDir.fingerprint === null && currentFp === null) ||
        sameFingerprint(failedDir.fingerprint, currentFp)
      ) {
        return { messages: [], firstPartTimes: [], hadError: true }
      }
    }

    const listing = await listTimelineLogFilesChronological(logsDir)
    if (listing.hadError && listing.files.length === 0) {
      if (errorCooldownMs > 0) {
        dirErrors.set(logsDir, {
          fingerprint: await safeStatFingerprint(logsDir),
          retryAt: Date.now() + errorCooldownMs,
        })
      }
      return { messages: [], firstPartTimes: [], hadError: true }
    }
    dirErrors.delete(logsDir)

    if (listing.files.length === 0) {
      return { messages: [], firstPartTimes: [], hadError: listing.hadError }
    }

    pruneMissingFiles(logsDir, new Set(listing.files.map((f) => f.path)))

    let hadError = listing.hadError
    const perFileRecords: LlmCallRecord[][] = new Array(listing.files.length)

    for (let start = 0; start < listing.files.length; start += READ_CONCURRENCY) {
      const batch = listing.files.slice(start, start + READ_CONCURRENCY)
      const batchResults = await Promise.all(
        batch.map(async (file, offset) => {
          const idx = start + offset
          const loaded = await loadFileEntry(file, now)
          if (loaded.hadError) hadError = true
          const entry = loaded.entry
          if (!entry || !entry.sessionIds.has(sessionId)) return { idx, recs: [] as LlmCallRecord[] }

          if (loaded.bySession !== null) {
            return { idx, recs: loaded.bySession.get(sessionId) ?? [] }
          }

          // Parsed payload was evicted from the RAM-bounded cache; re-read only this matching file.
          try {
            const recs = await readSessionRecordsDirect(file.path, sessionId)
            fileErrors.delete(file.path)
            return { idx, recs }
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code
            if (code === "ENOENT") {
              dropParsedPayload(file.path)
              fileCache.delete(file.path)
              fileErrors.delete(file.path)
            } else {
              hadError = true
              if (errorCooldownMs > 0) {
                fileErrors.set(file.path, {
                  fingerprint: fingerprintFromEntry(file),
                  retryAt: Date.now() + errorCooldownMs,
                })
              }
            }
            return { idx, recs: [] as LlmCallRecord[] }
          }
        }),
      )
      for (const { idx, recs } of batchResults) {
        perFileRecords[idx] = recs
      }
    }

    const records: LlmCallRecord[] = []
    const indexByKey = new Map<string, number>()
    for (const fileRecs of perFileRecords) {
      if (!fileRecs?.length) continue
      for (const rec of fileRecs) {
        mergeRecordInto(records, indexByKey, rec)
      }
    }

    const pairs: Array<{ msg: AssistantMessage; rec: LlmCallRecord }> = []
    for (const rec of records) {
      const msg = recordToAssistantMessage(rec)
      if (msg) pairs.push({ msg, rec })
    }
    pairs.sort((a, b) => compareAssistantMessages(a.msg, b.msg))

    const messages: AssistantMessage[] = []
    const firstPartTimes: TimelineFirstPartEntry[] = []
    for (const { msg, rec } of pairs) {
      messages.push(msg)
      const msgId = msg.id ?? msg.messageID
      const created = msg.time?.created
      if (
        msgId &&
        typeof created === "number" &&
        typeof rec.ttftMs === "number" &&
        Number.isFinite(rec.ttftMs) &&
        rec.ttftMs > 0
      ) {
        firstPartTimes.push({
          messageId: msgId,
          startTime: created + rec.ttftMs,
          source: rec.ttftSource === "tui" || rec.ttftSource === "sdk" ? rec.ttftSource : undefined,
        })
      }
    }
    return { messages, firstPartTimes, hadError }
  }

  return {
    readSession,
    clear: () => {
      fileCache.clear()
      parsedLru.clear()
      totalParsedBytes = 0
      dirErrors.clear()
      fileErrors.clear()
      inflightFiles.clear()
    },
  }
}

/**
 * Stateless one-shot scan of `timeline-*.jsonl*` logs in `logsDir` for `sessionId`.
 */
export async function readTimelineSessionMessages(opts: {
  logsDir: string
  sessionId: string
}): Promise<TimelineSessionReadResult> {
  const reader = createTimelineReader({ maxParsedBytes: 0, errorCooldownMs: 0 })
  return reader.readSession(opts.logsDir, opts.sessionId)
}
