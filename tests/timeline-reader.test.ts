import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createTimelineReader, readTimelineSessionMessages, recordToAssistantMessage } from "../src/timeline/reader.ts"
import type { LlmCallRecord } from "../src/timeline/types.ts"
import { appendTimelineRecord, timelineDailyLogPath } from "../src/timeline/writer.ts"

function sampleRecord(overrides: Partial<LlmCallRecord> = {}): LlmCallRecord {
  return {
    schema: 1,
    producer: "opencode/1.1.0",
    recordedAt: "2026-12-12T10:00:05.000-08:00",
    sessionId: "ses_target",
    rootSessionId: "ses_target",
    scope: "main",
    messageKey: "ses_target:msg_1",
    modelId: "gemini-4-neon",
    providerId: "acp",
    created: "2026-12-12T10:00:00.000-08:00",
    completedAt: "2026-12-12T10:00:05.000-08:00",
    durationMs: 5000,
    isComplete: true,
    input: 200,
    output: 300,
    reasoning: 50,
    cacheRead: 800,
    cacheWrite: 100,
    cost: 0.42,
    hitPercent: 80,
    skippedForHit: false,
    skippedForMetrics: false,
    ttftMs: 900,
    ttftSource: "sdk",
    finish: "stop",
    ...overrides,
  }
}

describe("timeline reader", () => {
  let dir = ""

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cache-hit-reader-"))
  })

  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  test("maps LlmCallRecord to AssistantMessage preserving tokens, cost, model, and summary flag", () => {
    const msg = recordToAssistantMessage(sampleRecord())
    expect(msg).toEqual({
      id: "msg_1",
      messageID: "msg_1",
      role: "assistant",
      sessionID: "ses_target",
      modelID: "gemini-4-neon",
      providerID: "acp",
      cost: 0.42,
      finish: "stop",
      time: {
        created: Date.parse("2026-12-12T10:00:00.000-08:00"),
        completed: Date.parse("2026-12-12T10:00:05.000-08:00"),
      },
      tokens: {
        input: 200,
        output: 300,
        reasoning: 50,
        cache: { read: 800, write: 100 },
      },
    })

    const summaryMsg = recordToAssistantMessage(
      sampleRecord({ messageKey: "ses_target:msg_sum", skippedForMetrics: true }),
    )
    expect(summaryMsg?.summary).toBe(true)

    const ctxMsg = recordToAssistantMessage(
      sampleRecord({ messageKey: "ses_target:msg_ctx", contextTokens: 250_000, input: -5, cost: -1 }),
    )
    expect(ctxMsg?.contextTokens).toBe(250_000)
    expect(ctxMsg?.tokens?.input).toBe(0)
    expect(ctxMsg?.cost).toBe(0)
    expect(recordToAssistantMessage(sampleRecord({ contextTokens: 0 }))?.contextTokens).toBeUndefined()
    expect(recordToAssistantMessage(sampleRecord({ contextTokens: -10 }))?.contextTokens).toBeUndefined()
  })

  test("reads rotated and multi-day JSONL files, dedupes by messageKey, ignores other sessions and malformed lines, and recovers TTFT", async () => {
    // Yesterday's log + rotated backup + today's active log
    await appendTimelineRecord(
      timelineDailyLogPath(dir, "2026-12-11"),
      sampleRecord({
        messageKey: "ses_target:msg_day1",
        created: "2026-12-11T23:50:00.000-08:00",
        completedAt: "2026-12-11T23:50:04.000-08:00",
        recordedAt: "2026-12-11T23:50:04.000-08:00",
        input: 100,
        cacheRead: 400,
        ttftMs: 750,
        ttftSource: "tui",
      }),
    )
    // Rotated .1 file has an older incomplete flush for msg_day2, plus an unrelated session
    const rotatedPath = `${timelineDailyLogPath(dir, "2026-12-12")}.1`
    await appendTimelineRecord(
      rotatedPath,
      sampleRecord({
        messageKey: "ses_target:msg_day2",
        isComplete: false,
        completedAt: undefined,
        durationMs: undefined,
        recordedAt: "2026-12-12T10:00:01.000-08:00",
        output: 10,
      }),
    )
    await appendTimelineRecord(
      rotatedPath,
      sampleRecord({
        sessionId: "ses_other",
        rootSessionId: "ses_other",
        messageKey: "ses_other:msg_other",
      }),
    )
    // Child session sharing rootSessionId="ses_target" must NOT be mixed into main session's messages
    await appendTimelineRecord(
      rotatedPath,
      sampleRecord({
        sessionId: "ses_child_1",
        rootSessionId: "ses_target",
        scope: "child",
        messageKey: "ses_child_1:msg_c1",
      }),
    )
    // Today's active file has the completed msg_day2 + a stray malformed line + a later incomplete retry that must not overwrite complete
    const activePath = timelineDailyLogPath(dir, "2026-12-12")
    await appendTimelineRecord(
      activePath,
      sampleRecord({
        messageKey: "ses_target:msg_day2",
        isComplete: true,
        recordedAt: "2026-12-12T10:00:05.000-08:00",
        output: 300,
        ttftMs: 900,
        ttftSource: "sdk",
      }),
    )
    await appendTimelineRecord(
      activePath,
      sampleRecord({
        messageKey: "ses_target:msg_day2",
        isComplete: false,
        completedAt: undefined,
        recordedAt: "2026-12-12T10:00:06.000-08:00",
        output: 1,
      }),
    )
    await writeFile(activePath, '{"broken_json":\n', { flag: "a" })

    const res = await readTimelineSessionMessages({ logsDir: dir, sessionId: "ses_target" })
    expect(res.messages.map((m) => m.id)).toEqual(["msg_day1", "msg_day2"])
    expect(res.messages[0]?.tokens?.cache?.read).toBe(400)
    expect(res.messages[1]?.tokens?.output).toBe(300)
    expect(res.firstPartTimes).toEqual([
      {
        messageId: "msg_day1",
        startTime: Date.parse("2026-12-11T23:50:00.000-08:00") + 750,
        source: "tui",
      },
      {
        messageId: "msg_day2",
        startTime: Date.parse("2026-12-12T10:00:00.000-08:00") + 900,
        source: "sdk",
      },
    ])
  })

  test("returns empty result when log directory does not exist", async () => {
    const res = await readTimelineSessionMessages({
      logsDir: join(dir, "missing"),
      sessionId: "ses_target",
    })
    expect(res).toEqual({ messages: [], firstPartTimes: [], hadError: false })
  })

  test("preserves unknown ttftSource as undefined and flags non-ENOENT read errors", async () => {
    const activePath = timelineDailyLogPath(dir, "2026-12-12")
    await appendTimelineRecord(
      activePath,
      sampleRecord({
        messageKey: "ses_target:msg_nosrc",
        ttftMs: 500,
        ttftSource: undefined,
      }),
    )
    const res = await readTimelineSessionMessages({ logsDir: dir, sessionId: "ses_target" })
    expect(res.hadError).toBe(false)
    expect(res.firstPartTimes[0]?.source).toBeUndefined()

    // Directory matching timeline log pattern causes EISDIR on readFile -> hadError: true.
    const { mkdir } = await import("node:fs/promises")
    await mkdir(timelineDailyLogPath(dir, "2026-12-13"))
    const errRes = await readTimelineSessionMessages({ logsDir: dir, sessionId: "ses_target" })
    expect(errRes.hadError).toBe(true)
    expect(errRes.messages).toHaveLength(1)
  })

  test("flags non-ENOENT readdir/stat errors, drops corrupt rows before mergeRecordInto, and recovers after chmod/fix", async () => {
    const activePath = timelineDailyLogPath(dir, "2026-12-12")
    await appendTimelineRecord(activePath, sampleRecord({ messageKey: "ses_target:msg_ok" }))
    // Corrupt line sharing messageKey with newer recordedAt must NOT clobber valid row.
    await writeFile(
      activePath,
      JSON.stringify({
        schema: 1,
        sessionId: "ses_target",
        rootSessionId: "ses_target",
        scope: "main",
        messageKey: "ses_target:msg_ok",
        recordedAt: "2026-12-12T10:00:09.000-08:00",
        isComplete: true,
        input: 1,
        output: 1,
        reasoning: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
      }) + "\n",
      { flag: "a" },
    )

    const reader = createTimelineReader()
    const clean = await reader.readSession(dir, "ses_target")
    expect(clean.hadError).toBe(false)
    expect(clean.messages.map((m) => m.id)).toEqual(["msg_ok"])

    // ENOTDIR: pointing logsDir at a regular file returns hadError: true.
    const fileAsDir = join(dir, "not-a-dir")
    await writeFile(fileAsDir, "hello", "utf8")
    const enotdir = await reader.readSession(fileAsDir, "ses_target")
    expect(enotdir.hadError).toBe(true)
    expect(enotdir.messages).toEqual([])

    // EACCES on readdir returns hadError: true and recovers immediately once chmod restores access.
    await chmod(dir, 0o000)
    try {
      const eacces = await reader.readSession(dir, "ses_target")
      expect(eacces.hadError).toBe(true)
    } finally {
      await chmod(dir, 0o755)
    }
    const recovered = await reader.readSession(dir, "ses_target")
    expect(recovered.hadError).toBe(false)
    expect(recovered.messages.map((m) => m.id)).toEqual(["msg_ok"])

    // ELOOP on stat() surfaces hadError: true.
    const loopPath = timelineDailyLogPath(dir, "2026-12-14")
    await symlink(loopPath, loopPath)
    const eloop = await reader.readSession(dir, "ses_target")
    expect(eloop.hadError).toBe(true)
    expect(eloop.messages.map((m) => m.id)).toEqual(["msg_ok"])
  })

  test("caches parsed records across sessions by (filePath, mtimeMs, size) and invalidates on append", async () => {
    const file1 = timelineDailyLogPath(dir, "2026-12-12")
    await appendTimelineRecord(file1, sampleRecord({ sessionId: "ses_a", rootSessionId: "ses_a", messageKey: "ses_a:m1" }))
    await appendTimelineRecord(file1, sampleRecord({ sessionId: "ses_b", rootSessionId: "ses_b", messageKey: "ses_b:m2" }))

    const reader = createTimelineReader()
    const a1 = await reader.readSession(dir, "ses_a")
    expect(a1.messages.map((m) => m.id)).toEqual(["m1"])

    // Unrelated file change only updates that file; ses_b hits parsed cache cleanly.
    const b1 = await reader.readSession(dir, "ses_b")
    expect(b1.messages.map((m) => m.id)).toEqual(["m2"])

    // Appending to file1 changes size/mtimeMs and picks up new rows.
    await appendTimelineRecord(file1, sampleRecord({ sessionId: "ses_a", rootSessionId: "ses_a", messageKey: "ses_a:m3" }))
    const a2 = await reader.readSession(dir, "ses_a")
    expect(a2.messages.map((m) => m.id)).toEqual(["m1", "m3"])
  })

  test("preserves usage rows when contextTokens is 0 or ttftSource is unknown, and throttles persistent ELOOP/evicted EACCES errors", async () => {
    const file1 = timelineDailyLogPath(dir, "2026-12-12")
    await appendTimelineRecord(file1, {
      ...sampleRecord({ messageKey: "ses_target:m_ctx0", contextTokens: 0 }),
      ttftSource: "other" as unknown as "sdk",
    })
    const sanitized = await readTimelineSessionMessages({ logsDir: dir, sessionId: "ses_target" })
    expect(sanitized.hadError).toBe(false)
    expect(sanitized.messages).toHaveLength(1)
    expect(sanitized.messages[0]?.tokens?.cache?.read).toBe(800)
    expect(sanitized.messages[0]?.contextTokens).toBeUndefined()
    expect(sanitized.firstPartTimes[0]?.source).toBeUndefined()

    // Evicted fileCache entry with EACCES must respect cooldown and recover immediately on chmod.
    const evictDir = await mkdtemp(join(tmpdir(), "cache-hit-reader-evict-"))
    try {
      const smallReader = createTimelineReader({ maxParsedBytes: 10_000, errorCooldownMs: 60_000 })
      const f1 = timelineDailyLogPath(evictDir, "2026-12-10")
      const f2 = timelineDailyLogPath(evictDir, "2026-12-11")
      for (let i = 0; i < 8; i++) {
        await appendTimelineRecord(f1, sampleRecord({ sessionId: "ses_1", rootSessionId: "ses_1", messageKey: `ses_1:m${i}` }))
      }
      expect((await smallReader.readSession(evictDir, "ses_1")).messages).toHaveLength(8)

      // Write f2 only after f1 is cached so reading f2 deterministically evicts f1's parsed payload.
      for (let i = 0; i < 8; i++) {
        await appendTimelineRecord(f2, sampleRecord({ sessionId: "ses_2", rootSessionId: "ses_2", messageKey: `ses_2:m${i}` }))
      }
      expect((await smallReader.readSession(evictDir, "ses_2")).messages).toHaveLength(8)

      await chmod(f1, 0o000)
      try {
        expect((await smallReader.readSession(evictDir, "ses_1")).hadError).toBe(true)
        expect((await smallReader.readSession(evictDir, "ses_1")).hadError).toBe(true)
      } finally {
        await chmod(f1, 0o644)
      }
      const afterChmod = await smallReader.readSession(evictDir, "ses_1")
      expect(afterChmod.hadError).toBe(false)
      expect(afterChmod.messages).toHaveLength(8)

      // ELOOP directory symlink honors dirErrors cooldown while continuing to report hadError: true.
      const loopA = join(evictDir, "loop-a")
      const loopB = join(evictDir, "loop-b")
      await symlink(loopB, loopA)
      await symlink(loopA, loopB)
      expect((await smallReader.readSession(loopA, "ses_1")).hadError).toBe(true)
      expect((await smallReader.readSession(loopA, "ses_1")).hadError).toBe(true)
    } finally {
      await rm(evictDir, { recursive: true, force: true })
    }
  })
})
