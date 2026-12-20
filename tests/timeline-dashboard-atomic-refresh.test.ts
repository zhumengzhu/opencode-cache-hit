import { afterAll, describe, expect, test } from "bun:test"
import { appendFile, mkdtemp, rename, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createDashboardFetch, readIncrementalRange } from "../scripts/timeline-dashboard/serve.ts"

const dirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cache-hit-atomic-"))
  dirs.push(dir)
  return dir
}

afterAll(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })))
})

function rec(messageKey: string, createdAt: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema: 1,
    recordedAt: createdAt,
    sessionId: "ses_a",
    rootSessionId: "ses_root",
    scope: "main",
    messageKey,
    modelId: "m1",
    created: createdAt,
    isComplete: true,
    input: 100,
    output: 20,
    reasoning: 0,
    cacheRead: 80,
    cacheWrite: 0,
    cost: 0.05,
    hitPercent: 44.4,
    skippedForHit: false,
    ...extra,
  })
}

describe("refresh atomicity", () => {
  test("mid-refresh read failure keeps file cache, cursor, and delta state unchanged", async () => {
    const dir = await tempDir()
    const a = join(dir, "timeline-a.jsonl")
    const b = join(dir, "timeline-b.jsonl")
    await writeFile(a, rec("a1", "2026-01-01T10:00:00.000+08:00") + "\n")
    await writeFile(b, rec("b1", "2026-01-01T10:01:00.000+08:00") + "\n")

    let failNextPath: string | null = null
    const handler = createDashboardFetch({
      patterns: [join(dir, "timeline-*.jsonl")],
      readRange: async (path, startBytes, totalSize) => {
        if (path === failNextPath) {
          failNextPath = null
          throw new Error("injected read failure")
        }
        return readIncrementalRange(path, startBytes, totalSize)
      },
    })

    const firstRes = await handler(new Request("http://127.0.0.1:8787/api/data"))
    expect(firstRes.status).toBe(200)
    const first = (await firstRes.json()) as {
      mode: string
      cursor: string
      records: Array<{ messageKey: string }>
    }
    expect(first.records.map((r) => r.messageKey)).toEqual(["a1", "b1"])

    await appendFile(a, rec("a2", "2026-01-01T10:02:00.000+08:00") + "\n")
    await appendFile(b, rec("b2", "2026-01-01T10:03:00.000+08:00") + "\n")

    // a2 is staged, then b fails before the commit phase.
    failNextPath = b
    await expect(
      handler(new Request(`http://127.0.0.1:8787/api/data?since=${encodeURIComponent(first.cursor)}`)),
    ).rejects.toThrow("injected read failure")

    // Retry with the original cursor: a2 must not have been dropped, and the cursor is still valid.
    const retryRes = await handler(
      new Request(`http://127.0.0.1:8787/api/data?since=${encodeURIComponent(first.cursor)}`),
    )
    expect(retryRes.status).toBe(200)
    const retry = (await retryRes.json()) as {
      mode: string
      cursor: string
      records: Array<{ messageKey: string }>
    }
    expect(retry.mode).toBe("delta")
    expect(retry.records.map((r) => r.messageKey)).toEqual(["a2", "b2"])
    expect(retry.cursor).not.toBe(first.cursor)

    const allRes = await handler(new Request("http://127.0.0.1:8787/api/data"))
    const all = (await allRes.json()) as { records: Array<{ messageKey: string }> }
    expect(all.records.map((r) => r.messageKey)).toEqual(["a1", "b1", "a2", "b2"])
  })

  test("fullRebuild failure keeps old snapshot, cursor, and ETag intact and recovers", async () => {
    const dir = await tempDir()
    const file = join(dir, "timeline-a.jsonl")
    const backup = `${file}.1`
    const baseline = new Date("2026-01-01T00:00:00.000Z")
    await writeFile(file, rec("a1", "2026-01-01T10:00:00.000+08:00") + "\n")
    await utimes(file, baseline, baseline)

    let failRead = false
    const handler = createDashboardFetch({
      patterns: [join(dir, "timeline-*.jsonl")],
      readRange: async (path, startBytes, totalSize) => {
        if (failRead) {
          failRead = false
          throw new Error("injected full rebuild read failure")
        }
        return readIncrementalRange(path, startBytes, totalSize)
      },
    })

    const firstRes = await handler(new Request("http://127.0.0.1:8787/api/data"))
    expect(firstRes.status).toBe(200)
    const firstEtag = firstRes.headers.get("etag")!
    const first = (await firstRes.json()) as {
      mode: string
      cursor: string
      records: Array<{ messageKey: string }>
    }
    expect(first.records.map((r) => r.messageKey)).toEqual(["a1"])

    // Rotate the log (new inode) to force a full rebuild, and fail its first read.
    await rename(file, backup)
    await writeFile(file, rec("a2", "2026-01-01T10:01:00.000+08:00") + "\n")
    failRead = true
    await expect(
      handler(
        new Request(`http://127.0.0.1:8787/api/data?since=${encodeURIComponent(first.cursor)}`, {
          headers: { "If-None-Match": firstEtag },
        }),
      ),
    ).rejects.toThrow("injected full rebuild read failure")

    // Put the original inode back unchanged. The cached snapshot and its validators must be intact.
    await rm(file)
    await rename(backup, file)
    const unchangedRes = await handler(
      new Request("http://127.0.0.1:8787/api/data", { headers: { "If-None-Match": firstEtag } }),
    )
    expect(unchangedRes.status).toBe(304)
    expect(unchangedRes.headers.get("etag")).toBe(firstEtag)

    const oldRes = await handler(new Request("http://127.0.0.1:8787/api/data"))
    expect(oldRes.status).toBe(200)
    expect(oldRes.headers.get("etag")).toBe(firstEtag)
    const oldBody = (await oldRes.json()) as {
      cursor: string
      records: Array<{ messageKey: string }>
    }
    expect(oldBody.cursor).toBe(first.cursor)
    expect(oldBody.records.map((r) => r.messageKey)).toEqual(["a1"])

    const oldDeltaRes = await handler(
      new Request(`http://127.0.0.1:8787/api/data?since=${encodeURIComponent(first.cursor)}`),
    )
    const oldDelta = (await oldDeltaRes.json()) as { mode: string; records: unknown[] }
    expect(oldDelta.mode).toBe("delta")
    expect(oldDelta.records).toEqual([])

    // The next rotation succeeds and replaces the full snapshot.
    await rename(file, backup)
    await writeFile(file, rec("a3", "2026-01-01T10:02:00.000+08:00") + "\n")
    const recoveredRes = await handler(
      new Request(`http://127.0.0.1:8787/api/data?since=${encodeURIComponent(first.cursor)}`),
    )
    expect(recoveredRes.status).toBe(200)
    expect(recoveredRes.headers.get("etag")).not.toBe(firstEtag)
    const recovered = (await recoveredRes.json()) as {
      mode: string
      cursor: string
      records: Array<{ messageKey: string }>
    }
    expect(recovered.mode).toBe("full")
    expect(recovered.cursor).not.toBe(first.cursor)
    expect(recovered.records.map((r) => r.messageKey)).toEqual(["a3"])
  })

  test("config change + rebuild failure neither empties data nor breaks the next refresh", async () => {
    const dir = await tempDir()
    const logFile = join(dir, "timeline-2026-01-01.jsonl")
    const cfgFile = join(dir, "opencode.json")
    const baseline = new Date("2026-01-01T00:00:00.000Z")
    const cfgV1 = { provider: { deepseek: { models: { m1: { cost: { input: 2, output: 0 } } } } } }
    const cfgV2 = { provider: { deepseek: { models: { m1: { cost: { input: 5, output: 0 } } } } } }
    await writeFile(
      logFile,
      rec("a1", "2026-01-01T10:00:00.000+08:00", { providerId: "deepseek" }) + "\n",
    )
    await writeFile(cfgFile, JSON.stringify(cfgV1))
    await utimes(logFile, baseline, baseline)
    await utimes(cfgFile, baseline, baseline)

    const prevEnv = process.env.OPENCODE_CONFIG
    process.env.OPENCODE_CONFIG = cfgFile
    try {
      let failCosts = false
      const handler = createDashboardFetch({
        patterns: [join(dir, "*.jsonl")],
        injectCosts: (records, providers) => {
          if (failCosts) throw new Error("injected rebuild pricing failure")
          for (const record of records) {
            const rate = record.providerId
              ? providers.find((provider) => provider.id === record.providerId)?.models[record.modelId]?.cost.input
              : undefined
            record.dynCost = (record.input ?? 0) * (rate ?? 0)
          }
          return records.length
        },
      })

      const firstRes = await handler(new Request("http://127.0.0.1:8787/api/data"))
      expect(firstRes.status).toBe(200)
      const firstEtag = firstRes.headers.get("etag")!
      const first = (await firstRes.json()) as {
        cursor: string
        records: Array<{ messageKey: string; dynCost?: number }>
      }
      expect(first.records.map((r) => r.messageKey)).toEqual(["a1"])
      const firstDynCost = first.records[0].dynCost
      expect(firstDynCost).toBeGreaterThan(0)

      // Change pricing so the next refresh commits a new config and recomputes all costs.
      await writeFile(cfgFile, JSON.stringify(cfgV2))
      const later = new Date(baseline.getTime() + 1000)
      await utimes(cfgFile, later, later)
      failCosts = true
      await expect(
        handler(
          new Request(`http://127.0.0.1:8787/api/data?since=${encodeURIComponent(first.cursor)}`, {
            headers: { "If-None-Match": firstEtag },
          }),
        ),
      ).rejects.toThrow("injected rebuild pricing failure")

      // Restore the original config metadata: the cached old snapshot must be byte-for-byte
      // unchanged, including record objects that the failed rebuild tried to reprice.
      await writeFile(cfgFile, JSON.stringify(cfgV1))
      await utimes(cfgFile, baseline, baseline)
      const oldRes = await handler(new Request("http://127.0.0.1:8787/api/data"))
      expect(oldRes.status).toBe(200)
      expect(oldRes.headers.get("etag")).toBe(firstEtag)
      const oldBody = (await oldRes.json()) as {
        cursor: string
        records: Array<{ messageKey: string; dynCost?: number }>
      }
      expect(oldBody.cursor).toBe(first.cursor)
      expect(oldBody.records.map((r) => r.messageKey)).toEqual(["a1"])
      expect(oldBody.records[0].dynCost).toBe(firstDynCost)

      // Re-apply the exact same changed config that failed above (same size and mtime/signature).
      // The next request must rebuild from the old committed state, not serve the old committed
      // config cache + an empty globalSet with HTTP 200.
      await writeFile(cfgFile, JSON.stringify(cfgV2))
      await utimes(cfgFile, later, later)
      failCosts = false
      const recoveredRes = await handler(
        new Request(`http://127.0.0.1:8787/api/data?since=${encodeURIComponent(first.cursor)}`, {
          headers: { "If-None-Match": firstEtag },
        }),
      )
      expect(recoveredRes.status).toBe(200)
      expect(recoveredRes.headers.get("etag")).not.toBe(firstEtag)
      const recovered = (await recoveredRes.json()) as {
        mode: string
        cursor: string
        records: Array<{ messageKey: string; dynCost?: number }>
      }
      expect(recovered.mode).toBe("full")
      expect(recovered.cursor).not.toBe(first.cursor)
      expect(recovered.records.map((r) => r.messageKey)).toEqual(["a1"])
      expect(recovered.records[0].dynCost).toBeGreaterThan(0)

      const cachedRes = await handler(
        new Request("http://127.0.0.1:8787/api/data", {
          headers: { "If-None-Match": recoveredRes.headers.get("etag")! },
        }),
      )
      expect(cachedRes.status).toBe(304)
    } finally {
      if (prevEnv === undefined) delete process.env.OPENCODE_CONFIG
      else process.env.OPENCODE_CONFIG = prevEnv
    }
  })
})
