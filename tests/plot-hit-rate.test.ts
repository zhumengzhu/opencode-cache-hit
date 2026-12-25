import { afterAll, describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadRecords } from "../scripts/plot-hit-rate.ts"

const dirs: string[] = []

async function writeLog(lines: Record<string, unknown>[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cache-hit-plot-"))
  dirs.push(dir)
  const path = join(dir, "timeline-2026-11-30.jsonl")
  await writeFile(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n")
  return path
}

afterAll(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })))
})

describe("plot-hit-rate loadRecords", () => {
  test("deduplicates by messageKey keeping the newest recordedAt", async () => {
    const path = await writeLog([
      {
        rootSessionId: "ses_root",
        messageKey: "ses_root:msg_1",
        recordedAt: "2026-11-30T23:09:33.206-08:00",
        isComplete: true,
        hitPercent: 82.5,
      },
      {
        rootSessionId: "ses_root",
        messageKey: "ses_root:msg_1",
        recordedAt: "2026-11-30T23:09:33.204-08:00",
        isComplete: true,
        hitPercent: 80.0,
      },
    ])
    const rows = await loadRecords(path)
    expect(rows).toHaveLength(1)
    expect(rows[0].hitPercent).toBe(82.5)
  })

  test("never lets an incomplete record overwrite a complete record", async () => {
    const path = await writeLog([
      {
        rootSessionId: "ses_root",
        messageKey: "ses_root:msg_1",
        recordedAt: "2026-11-30T23:09:33.000-08:00",
        isComplete: true,
        hitPercent: 90.0,
      },
      {
        rootSessionId: "ses_root",
        messageKey: "ses_root:msg_1",
        recordedAt: "2026-11-30T23:09:34.000-08:00",
        isComplete: false,
        hitPercent: 10.0,
      },
    ])
    const rows = await loadRecords(path)
    expect(rows).toHaveLength(1)
    expect(rows[0].hitPercent).toBe(90.0)
  })

  test("deduplicates before filtering skippedForHit and hitPercent", async () => {
    const path = await writeLog([
      // Earlier incomplete had hitPercent, later complete is skippedForHit -> excluded
      {
        rootSessionId: "ses_root",
        messageKey: "ses_root:msg_skip",
        recordedAt: "2026-11-30T23:09:33.000-08:00",
        isComplete: false,
        hitPercent: 50.0,
        skippedForHit: false,
      },
      {
        rootSessionId: "ses_root",
        messageKey: "ses_root:msg_skip",
        recordedAt: "2026-11-30T23:09:34.000-08:00",
        isComplete: true,
        hitPercent: 50.0,
        skippedForHit: true,
      },
      // Earlier incomplete had null hitPercent, later complete has valid hitPercent -> included
      {
        rootSessionId: "ses_root",
        messageKey: "ses_root:msg_ok",
        recordedAt: "2026-11-30T23:09:35.000-08:00",
        isComplete: false,
        hitPercent: null,
      },
      {
        rootSessionId: "ses_root",
        messageKey: "ses_root:msg_ok",
        recordedAt: "2026-11-30T23:09:36.000-08:00",
        isComplete: true,
        hitPercent: 75.0,
      },
    ])
    const rows = await loadRecords(path)
    expect(rows).toHaveLength(1)
    expect(rows[0].messageKey).toBe("ses_root:msg_ok")
    expect(rows[0].hitPercent).toBe(75.0)
  })

  test("passes through rows without messageKey and filters by root", async () => {
    const path = await writeLog([
      { rootSessionId: "ses_a", hitPercent: 60 },
      { rootSessionId: "ses_a", hitPercent: 70 },
      { rootSessionId: "ses_b", hitPercent: 80 },
    ])
    const all = await loadRecords(path)
    expect(all).toHaveLength(3)
    const filtered = await loadRecords(path, "ses_a")
    expect(filtered.map((r) => r.hitPercent)).toEqual([60, 70])
  })
})
