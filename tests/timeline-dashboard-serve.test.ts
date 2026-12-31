import { afterAll, describe, expect, test } from "bun:test"
import { appendFile, mkdtemp, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { genHTML, parseArgs } from "../scripts/timeline-dashboard.ts"
import { configWatchPaths, createDashboardFetch, startDashboardServer } from "../scripts/timeline-dashboard/serve.ts"
import { CONFIG_PATH, XDG_CONFIG_PATH } from "../src/load-config.ts"
import type { CostDisplayEmbed } from "../src/format-cost.ts"

const dirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cache-hit-serve-"))
  dirs.push(dir)
  return dir
}

afterAll(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })))
})

function rec(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema: 1,
    recordedAt: "2026-01-01T10:00:00.000+08:00",
    sessionId: "ses_a",
    rootSessionId: "ses_root",
    scope: "main",
    messageKey: "ses_a:msg_1",
    modelId: "m1",
    created: "2026-01-01T10:00:00.000+08:00",
    isComplete: true,
    input: 100,
    output: 20,
    reasoning: 0,
    cacheRead: 80,
    cacheWrite: 0,
    cost: 0.05,
    hitPercent: 44.4,
    skippedForHit: false,
    ...over,
  })
}

describe("parseArgs (--serve)", () => {
  test("defaults to static mode with predictable localhost host/port", () => {
    const parsed = parseArgs([])
    expect(parsed.serve).toBe(false)
    expect(parsed.host).toBe("127.0.0.1")
    expect(parsed.port).toBe(8787)
    expect(parsed.open).toBe(false)
    expect(parsed.patterns).toEqual([])
  })

  test("parses --serve, --port, --host, --open, and positional patterns", () => {
    const parsed = parseArgs(["--serve", "--port", "9090", "--host", "0.0.0.0", "--open", "logs/*.jsonl"])
    expect(parsed.serve).toBe(true)
    expect(parsed.port).toBe(9090)
    expect(parsed.host).toBe("0.0.0.0")
    expect(parsed.open).toBe(true)
    expect(parsed.patterns).toEqual(["logs/*.jsonl"])
  })

  test("allows --port 0 for OS-assigned ephemeral port", () => {
    const parsed = parseArgs(["--serve", "--port", "0"])
    expect(parsed.port).toBe(0)
  })

  test("rejects invalid --port values", () => {
    expect(() => parseArgs(["--serve", "--port", "abc"])).toThrow(/port/i)
    expect(() => parseArgs(["--serve", "--port", "-1"])).toThrow(/port/i)
    expect(() => parseArgs(["--serve", "--port", "70000"])).toThrow(/port/i)
  })

  test("-h/--help wins even when combined with unknown options before --", () => {
    expect(parseArgs(["-h", "--bogus"]).help).toBe(true)
    expect(parseArgs(["--bogus", "--help"]).help).toBe(true)
  })

  test("supports --flag=value, -- terminator, and rejects flag-like missing values", () => {
    const parsed = parseArgs(["--serve", "--host=127.0.0.1", "--port=9123", "-o=/tmp/out.html", "--", "-weird-file.jsonl"])
    expect(parsed.serve).toBe(true)
    expect(parsed.host).toBe("127.0.0.1")
    expect(parsed.port).toBe(9123)
    expect(parsed.output).toBe("/tmp/out.html")
    expect(parsed.outputExplicit).toBe(true)
    expect(parsed.patterns).toEqual(["-weird-file.jsonl"])

    expect(() => parseArgs(["--host", "--port", "8080"])).toThrow(/host/i)
    expect(() => parseArgs(["-o", "--serve"])).toThrow(/output/i)
    expect(() => parseArgs(["--serve", "--host", "bad host"])).toThrow(/host/i)
    expect(() => parseArgs(["--serve", "--host", "http://127.0.0.1"])).toThrow(/host/i)
  })

  test("CLI prints usage on -h --bogus, warns on --serve -o, and reports port-in-use without a stack trace", () => {
    const helpRes = Bun.spawnSync(["bun", "scripts/timeline-dashboard.ts", "-h", "--bogus"], {
      stderr: "pipe",
      stdout: "pipe",
    })
    expect(helpRes.exitCode).toBe(0)
    expect(helpRes.stderr.toString()).toContain("usage: bun scripts/timeline-dashboard.ts")

    const blocker = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") })
    try {
      const busyRes = Bun.spawnSync(
        ["bun", "scripts/timeline-dashboard.ts", "--serve", "-o", "/tmp/ignored.html", "--port", String(blocker.port)],
        { stderr: "pipe", stdout: "pipe" },
      )
      expect(busyRes.exitCode).toBe(1)
      const stderr = busyRes.stderr.toString()
      expect(stderr).toContain("warning: -o/--output is ignored")
      expect(stderr).toContain("error:")
      expect(stderr).not.toContain("at main")
    } finally {
      blocker.stop(true)
    }
  })

  test("CLI prints Local URL and non-loopback warning on --host 0.0.0.0 and exits cleanly on SIGTERM", async () => {
    const dir = await tempDir()
    const proc = Bun.spawn(
      ["bun", "scripts/timeline-dashboard.ts", "--serve", "--host", "0.0.0.0", "--port", "0", join(dir, "*.jsonl")],
      { stderr: "pipe", stdout: "pipe" },
    )
    const reader = proc.stderr.getReader()
    const decoder = new TextDecoder()
    let stderr = ""
    const deadline = Date.now() + 5000
    try {
      while (Date.now() < deadline && !stderr.includes("Press Ctrl+C to stop.")) {
        const chunk = await Promise.race([
          reader.read(),
          Bun.sleep(1000).then(() => ({ value: undefined, done: true })),
        ])
        if (chunk.value) stderr += decoder.decode(chunk.value, { stream: true })
        if (chunk.done) break
      }
    } finally {
      reader.releaseLock()
      proc.kill("SIGTERM")
    }
    const exitCode = await Promise.race([proc.exited, Bun.sleep(3000).then(() => -1)])
    expect(stderr).toMatch(/Serving timeline dashboard at http:\/\/0\.0\.0\.0:\d+/)
    expect(stderr).toMatch(/Local URL: http:\/\/127\.0\.0\.1:\d+/)
    expect(stderr).toContain("warning: listening on non-loopback address 0.0.0.0 without authentication")
    expect(exitCode).toBe(0)
  })
})

describe("createDashboardFetch (HTTP seam)", () => {
  test("GET / serves live HTML and GET /api/data returns records with ETag + 304 when unchanged", async () => {
    const dir = await tempDir()
    const file = join(dir, "timeline-2026-01-01.jsonl")
    await writeFile(file, rec({ messageKey: "ses_a:m1", input: 111 }) + "\n")

    const handler = createDashboardFetch({ patterns: [join(dir, "*.jsonl")] })

    const htmlRes = await handler(new Request("http://127.0.0.1:8787/"))
    expect(htmlRes.status).toBe(200)
    expect(htmlRes.headers.get("content-type")).toContain("text/html")
    const html = await htmlRes.text()
    expect(html).toContain("var LIVE_MODE = true")
    expect(html).toContain('id="btnRefresh"')
    expect(html).toContain('id="autoRefresh"')

    const dataRes1 = await handler(new Request("http://127.0.0.1:8787/api/data"))
    expect(dataRes1.status).toBe(200)
    expect(dataRes1.headers.get("content-type")).toContain("application/json")
    const etag1 = dataRes1.headers.get("etag")
    expect(etag1).toBeTruthy()
    const body1 = (await dataRes1.json()) as { records: Array<{ input: number }>; cost: unknown; updatedAt: string }
    expect(body1.records).toHaveLength(1)
    expect(body1.records[0].input).toBe(111)
    expect(body1.cost).toBeTruthy()
    expect(typeof body1.updatedAt).toBe("string")

    // Unchanged files -> 304 Not Modified
    const dataRes304 = await handler(
      new Request("http://127.0.0.1:8787/api/data", {
        headers: { "If-None-Match": etag1! },
      }),
    )
    expect(dataRes304.status).toBe(304)
    expect(dataRes304.headers.get("etag")).toBe(etag1)

    // Appending a new record invalidates ETag and returns updated data
    await appendFile(file, rec({ messageKey: "ses_a:m2", input: 222, created: "2026-01-01T10:01:00.000+08:00" }) + "\n")
    const dataRes2 = await handler(
      new Request("http://127.0.0.1:8787/api/data", {
        headers: { "If-None-Match": etag1! },
      }),
    )
    expect(dataRes2.status).toBe(200)
    expect(dataRes2.headers.get("etag")).not.toBe(etag1)
    const body2 = (await dataRes2.json()) as { records: Array<{ input: number }> }
    expect(body2.records.map((r) => r.input)).toEqual([111, 222])
  })

  test("starts and serves empty records cleanly when no log files exist yet", async () => {
    const dir = await tempDir()
    const handler = createDashboardFetch({ patterns: [join(dir, "*.jsonl")] })

    const res = await handler(new Request("http://127.0.0.1:8787/api/data"))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { records: unknown[] }
    expect(body.records).toEqual([])
  })

  test("returns 404 for unknown routes and 204 for /favicon.ico", async () => {
    const dir = await tempDir()
    const handler = createDashboardFetch({ patterns: [join(dir, "*.jsonl")] })
    const res = await handler(new Request("http://127.0.0.1:8787/nope"))
    expect(res.status).toBe(404)

    const fav = await handler(new Request("http://127.0.0.1:8787/favicon.ico"))
    expect(fav.status).toBe(204)
  })

  test("rejects non-loopback Host headers with 403 when bound to loopback", async () => {
    const dir = await tempDir()
    const handler = createDashboardFetch({ patterns: [join(dir, "*.jsonl")], host: "127.0.0.1" })

    const evil = await handler(new Request("http://127.0.0.1:8787/api/data", { headers: { Host: "evil.example:8787" } }))
    expect(evil.status).toBe(403)

    const okLocal = await handler(new Request("http://127.0.0.1:8787/api/data", { headers: { Host: "localhost:8787" } }))
    expect(okLocal.status).toBe(200)

    const okV6 = await handler(new Request("http://127.0.0.1:8787/api/data", { headers: { Host: "[::1]:8787" } }))
    expect(okV6.status).toBe(200)

    const lanHandler = createDashboardFetch({ patterns: [join(dir, "*.jsonl")], host: "0.0.0.0" })
    const okLan = await lanHandler(new Request("http://192.168.1.5:8787/api/data", { headers: { Host: "192.168.1.5:8787" } }))
    expect(okLan.status).toBe(200)
  })

  test("watches both XDG and legacy plugin config paths and invalidates ETag on OPENCODE_CONFIG edit", async () => {
    const watched = configWatchPaths()
    expect(watched).toContain(XDG_CONFIG_PATH)
    expect(watched).toContain(CONFIG_PATH)

    const dir = await tempDir()
    const logFile = join(dir, "timeline-2026-01-01.jsonl")
    const cfgFile = join(dir, "opencode.json")
    await writeFile(logFile, rec({ messageKey: "ses_a:m1", providerId: "deepseek", modelId: "deepseek-chat", input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.05 }) + "\n")
    await writeFile(cfgFile, JSON.stringify({ provider: { deepseek: { models: { "deepseek-chat": { cost: { input: 2, output: 0 } } } } } }))

    const prevEnv = process.env.OPENCODE_CONFIG
    process.env.OPENCODE_CONFIG = cfgFile
    try {
      const handler = createDashboardFetch({ patterns: [join(dir, "*.jsonl")] })
      const r1 = await handler(new Request("http://127.0.0.1:8787/api/data"))
      const etag1 = r1.headers.get("etag")!
      expect(r1.status).toBe(200)

      // Update pricing in opencode.json -> ETag invalidates and returns 200 instead of 304
      await Bun.sleep(10)
      await writeFile(cfgFile, JSON.stringify({ provider: { deepseek: { models: { "deepseek-chat": { cost: { input: 5, output: 0 } } } } } }))
      const r2 = await handler(new Request("http://127.0.0.1:8787/api/data", { headers: { "If-None-Match": etag1 } }))
      expect(r2.status).toBe(200)
      expect(r2.headers.get("etag")).not.toBe(etag1)
    } finally {
      if (prevEnv === undefined) delete process.env.OPENCODE_CONFIG
      else process.env.OPENCODE_CONFIG = prevEnv
    }
  })

  test("startDashboardServer serves live HTTP requests end-to-end", async () => {
    const dir = await tempDir()
    await writeFile(join(dir, "timeline-2026-01-01.jsonl"), rec({ messageKey: "ses_a:m1" }) + "\n")
    const server = startDashboardServer({ patterns: [join(dir, "*.jsonl")], host: "127.0.0.1", port: 0 })
    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/api/data`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as { records: unknown[] }
      expect(body.records).toHaveLength(1)
    } finally {
      server.stop(true)
    }
  })

  test("GET / embeds INITIAL_ETAG and INITIAL_CURSOR so first poll hits 304, and ?since= returns delta on append and full on truncation", async () => {
    const dir = await tempDir()
    const file = join(dir, "timeline-2026-01-01.jsonl")
    await writeFile(file, rec({ messageKey: "ses_a:m1", input: 100, isComplete: false }) + "\n")

    const handler = createDashboardFetch({ patterns: [join(dir, "*.jsonl")] })

    const htmlRes = await handler(new Request("http://127.0.0.1:8787/"))
    const html = await htmlRes.text()
    const etagMatch = html.match(/var INITIAL_ETAG = ((?:"(?:\\.|[^"\\])*")|null)/)
    const cursorMatch = html.match(/var INITIAL_CURSOR = ((?:"(?:\\.|[^"\\])*")|null)/)
    expect(etagMatch).toBeTruthy()
    expect(cursorMatch).toBeTruthy()
    const initialEtag = JSON.parse(etagMatch![1]) as string
    const initialCursor = JSON.parse(cursorMatch![1]) as string
    expect(initialEtag).toBeTruthy()
    expect(initialCursor).toMatch(/^[^:]+:\d+:\d+$/)

    // First auto tick using embedded ETag + cursor gets 304 immediately
    const res304 = await handler(
      new Request(`http://127.0.0.1:8787/api/data?since=${encodeURIComponent(initialCursor)}`, {
        headers: { "If-None-Match": initialEtag },
      }),
    )
    expect(res304.status).toBe(304)

    // Append an update to m1 + a new m2 -> ?since= returns mode: "delta" with only those 2 records
    await appendFile(
      file,
      rec({ messageKey: "ses_a:m1", input: 150, recordedAt: "2026-01-01T10:00:05.000+08:00", isComplete: true }) +
        "\n" +
        rec({ messageKey: "ses_a:m2", input: 200, created: "2026-01-01T10:01:00.000+08:00" }) +
        "\n",
    )
    const deltaRes = await handler(
      new Request(`http://127.0.0.1:8787/api/data?since=${encodeURIComponent(initialCursor)}`, {
        headers: { "If-None-Match": initialEtag },
      }),
    )
    expect(deltaRes.status).toBe(200)
    const deltaBody = (await deltaRes.json()) as { mode: string; cursor: string; records: Array<{ messageKey: string; input: number }> }
    expect(deltaBody.mode).toBe("delta")
    expect(deltaBody.records.map((r) => [r.messageKey, r.input])).toEqual([
      ["ses_a:m1", 150],
      ["ses_a:m2", 200],
    ])

    // Truncating/rewriting the file resets generation and falls back to mode: "full"
    await writeFile(file, rec({ messageKey: "ses_a:m3", input: 300 }) + "\n")
    const fullRes = await handler(
      new Request(`http://127.0.0.1:8787/api/data?since=${encodeURIComponent(deltaBody.cursor)}`),
    )
    expect(fullRes.status).toBe(200)
    const fullBody = (await fullRes.json()) as { mode: string; records: Array<{ messageKey: string; input: number }> }
    expect(fullBody.mode).toBe("full")
    expect(fullBody.records.map((r) => [r.messageKey, r.input])).toEqual([["ses_a:m3", 300]])
  })

  test("defers incomplete trailing JSONL line until newline arrives without losing the record", async () => {
    const dir = await tempDir()
    const file = join(dir, "timeline-2026-01-01.jsonl")
    const line1 = rec({ messageKey: "ses_a:m1", input: 100 })
    const line2 = rec({ messageKey: "ses_a:m2", input: 200, created: "2026-01-01T10:01:00.000+08:00" })
    const half = line2.slice(0, Math.floor(line2.length / 2))
    const rest = line2.slice(Math.floor(line2.length / 2))

    await writeFile(file, line1 + "\n" + half)
    const handler = createDashboardFetch({ patterns: [join(dir, "*.jsonl")] })

    const r1 = await handler(new Request("http://127.0.0.1:8787/api/data"))
    const b1 = (await r1.json()) as { cursor: string; records: Array<{ input: number }> }
    expect(b1.records.map((r) => r.input)).toEqual([100])

    await appendFile(file, rest + "\n")
    const r2 = await handler(new Request(`http://127.0.0.1:8787/api/data?since=${encodeURIComponent(b1.cursor)}`))
    const b2 = (await r2.json()) as { mode: string; records: Array<{ input: number }> }
    expect(b2.mode).toBe("delta")
    expect(b2.records.map((r) => r.input)).toEqual([200])
  })

  test("coalesces concurrent /api/data requests onto a single snapshot refresh", async () => {
    const dir = await tempDir()
    await writeFile(join(dir, "timeline-2026-01-01.jsonl"), rec({ messageKey: "ses_a:m1", input: 111 }) + "\n")
    const handler = createDashboardFetch({ patterns: [join(dir, "*.jsonl")] })

    const [r1, r2] = await Promise.all([
      handler(new Request("http://127.0.0.1:8787/api/data")),
      handler(new Request("http://127.0.0.1:8787/api/data")),
    ])
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)
    const [b1, b2] = await Promise.all([
      r1.json() as Promise<{ updatedAt: string; records: unknown[] }>,
      r2.json() as Promise<{ updatedAt: string; records: unknown[] }>,
    ])
    expect(b1.updatedAt).toBe(b2.updatedAt)
    expect(b1.records).toHaveLength(1)
  })

  test("HEAD / and HEAD /api/data return ETag headers with empty bodies", async () => {
    const dir = await tempDir()
    await writeFile(join(dir, "timeline-2026-01-01.jsonl"), rec({ messageKey: "ses_a:m1" }) + "\n")
    const handler = createDashboardFetch({ patterns: [join(dir, "*.jsonl")] })

    const headHtml = await handler(new Request("http://127.0.0.1:8787/", { method: "HEAD" }))
    expect(headHtml.status).toBe(200)
    expect(headHtml.headers.get("etag")).toBeTruthy()
    expect(await headHtml.text()).toBe("")

    const headData = await handler(new Request("http://127.0.0.1:8787/api/data", { method: "HEAD" }))
    expect(headData.status).toBe(200)
    expect(headData.headers.get("etag")).toBeTruthy()
    expect(await headData.text()).toBe("")
  })

  test("recovers cleanly with mode: full across real log rotation and deltaLog overflow", async () => {
    const dir = await tempDir()
    const active = join(dir, "timeline-2026-01-01.jsonl")
    const backup = `${active}.1`
    await writeFile(active, rec({ messageKey: "ses_a:m1", input: 100 }) + "\n")

    const handler = createDashboardFetch({ patterns: [join(dir, "timeline-*.jsonl*")] })
    const r1 = await handler(new Request("http://127.0.0.1:8787/api/data"))
    const b1 = (await r1.json()) as { cursor: string; records: Array<{ messageKey: string }> }
    expect(b1.records.map((r) => r.messageKey)).toEqual(["ses_a:m1"])

    // Simulate real log rotation: active -> .1, new active file created
    await rename(active, backup)
    await writeFile(active, rec({ messageKey: "ses_a:m2", input: 200, created: "2026-01-01T10:01:00.000+08:00" }) + "\n")

    const rotRes = await handler(new Request(`http://127.0.0.1:8787/api/data?since=${encodeURIComponent(b1.cursor)}`))
    const rotBody = (await rotRes.json()) as { mode: string; cursor: string; records: Array<{ messageKey: string }> }
    expect(rotBody.mode).toBe("full")
    expect(rotBody.records.map((r) => r.messageKey)).toEqual(["ses_a:m1", "ses_a:m2"])

    // Exceed MAX_DELTA_LOG (5000) so an earlier cursor falls back from delta to full
    const bulk: string[] = []
    for (let i = 0; i < 5005; i++) {
      bulk.push(rec({ messageKey: `ses_a:bulk_${i}`, input: i, created: "2026-01-01T10:02:00.000+08:00" }))
    }
    await appendFile(active, bulk.join("\n") + "\n")
    const overflowRes = await handler(new Request(`http://127.0.0.1:8787/api/data?since=${encodeURIComponent(rotBody.cursor)}`))
    const overflowBody = (await overflowRes.json()) as { mode: string; cursor: string; records: unknown[] }
    expect(overflowBody.mode).toBe("full")
    expect(overflowBody.records).toHaveLength(5007)

    // Subsequent in-window append still serves mode: delta after overflow trimmed old entries
    await appendFile(active, rec({ messageKey: "ses_a:after_overflow", input: 777, created: "2026-01-01T10:03:00.000+08:00" }) + "\n")
    const afterRes = await handler(new Request(`http://127.0.0.1:8787/api/data?since=${encodeURIComponent(overflowBody.cursor)}`))
    const afterBody = (await afterRes.json()) as { mode: string; records: Array<{ messageKey: string }> }
    expect(afterBody.mode).toBe("delta")
    expect(afterBody.records.map((r) => r.messageKey)).toEqual(["ses_a:after_overflow"])
  })

  test("falls back to mode: full after server restart even when generation and seq reset to 1:0", async () => {
    const dir = await tempDir()
    const file = join(dir, "timeline-2026-01-01.jsonl")
    await writeFile(
      file,
      [
        rec({ messageKey: "ses_a:m1", input: 100 }),
        rec({ messageKey: "ses_a:m2", input: 200, created: "2026-01-01T10:01:00.000+08:00" }),
      ].join("\n") + "\n",
    )

    const handler1 = createDashboardFetch({ patterns: [join(dir, "*.jsonl")] })
    const res1 = await handler1(new Request("http://127.0.0.1:8787/api/data"))
    const etag1 = res1.headers.get("etag")!
    const body1 = (await res1.json()) as { mode: string; cursor: string; records: Array<{ messageKey: string }> }
    expect(body1.mode).toBe("full")
    expect(body1.records).toHaveLength(2)

    // New records written while server is restarted (new createDashboardFetch instance starts at gen=1, seq=0)
    await appendFile(
      file,
      [
        rec({ messageKey: "ses_a:m3", input: 300, created: "2026-01-01T10:02:00.000+08:00" }),
        rec({ messageKey: "ses_a:m4", input: 400, created: "2026-01-01T10:03:00.000+08:00" }),
        rec({ messageKey: "ses_a:m5", input: 500, created: "2026-01-01T10:04:00.000+08:00" }),
      ].join("\n") + "\n",
    )
    const handler2 = createDashboardFetch({ patterns: [join(dir, "*.jsonl")] })
    const res2 = await handler2(
      new Request(`http://127.0.0.1:8787/api/data?since=${encodeURIComponent(body1.cursor)}`, {
        headers: { "If-None-Match": etag1 },
      }),
    )
    expect(res2.status).toBe(200)
    const body2 = (await res2.json()) as { mode: string; cursor: string; records: Array<{ messageKey: string }> }
    expect(body2.mode).toBe("full")
    expect(body2.records.map((r) => r.messageKey)).toEqual([
      "ses_a:m1",
      "ses_a:m2",
      "ses_a:m3",
      "ses_a:m4",
      "ses_a:m5",
    ])
    expect(body2.cursor).not.toBe(body1.cursor)
  })
})

const DEFAULT_COST: CostDisplayEmbed = {
  currency: "CNY",
  costUnit: "USD",
  rate: 6.77,
  symbol: "¥",
  decimals: 3,
  minDisplay: 0.01,
  chartLabel: "Cost (¥)",
  costNote: "JSONL cost is USD; displayed as CNY @ 6.77",
}

type FakeOpt = { value: string; textContent: string }
type FakeOptionsCollection = {
  length: number
  clearCount: number
  [index: number]: FakeOpt
}
type FakeEl = {
  id: string
  value: string
  checked: boolean
  disabled: boolean
  hidden: boolean
  textContent: string
  title: string
  innerHTML: string
  style: Record<string, string>
  dataset: Record<string, string>
  attrs: Record<string, string>
  classes: Set<string>
  classList: {
    add: (c: string) => void
    remove: (c: string) => void
    toggle: (c: string, force?: boolean) => boolean
    contains: (c: string) => boolean
  }
  children: FakeOpt[]
  options: FakeOptionsCollection
  setAttribute: (k: string, v: string) => void
  getAttribute: (k: string) => string | null
  appendChild: (child: FakeOpt) => FakeOpt
  addEventListener: (type: string, fn: (e?: unknown) => void) => void
  dispatch: (type: string, extra?: Record<string, unknown>) => void
  getContext: () => Record<string, never> | null
}

function makeFakeDom(options?: { withCanvas?: boolean }) {
  const byId = new Map<string, FakeEl>()
  const selectIds = new Set(["filterSession", "filterScope", "filterProducer", "filterProvider", "filterModel", "pageSize", "autoRefresh"])
  const makeEl = (id: string, initialValue = ""): FakeEl => {
    const listeners = new Map<string, Array<(e?: unknown) => void>>()
    const children: FakeOpt[] = []
    const attrs: Record<string, string> = {}
    const classes = new Set<string>()
    let currentValue = initialValue
    let clearCount = 0

    const optionsTarget: FakeOptionsCollection = {
      get length() {
        return children.length
      },
      set length(n: number) {
        if (n === 0) clearCount++
        children.length = n
      },
      get clearCount() {
        return clearCount
      },
    }
    const optionsProxy = new Proxy(optionsTarget, {
      get(target, prop) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) {
          return children[Number(prop)]
        }
        return Reflect.get(target, prop)
      },
    })

    const isSelect = selectIds.has(id)
    const el: FakeEl = {
      id,
      get value() {
        return currentValue
      },
      set value(next: string) {
        if (isSelect) {
          if (children.some((o) => o.value === next)) currentValue = next
          else if (children.length > 0) currentValue = ""
        } else {
          currentValue = next
        }
      },
      checked: true,
      disabled: false,
      hidden: false,
      textContent: "",
      title: "",
      innerHTML: "",
      style: {},
      dataset: {},
      attrs,
      classes,
      classList: {
        add(c: string) { classes.add(c) },
        remove(c: string) { classes.delete(c) },
        toggle(c: string, force?: boolean) {
          const on = force !== undefined ? force : !classes.has(c)
          if (on) classes.add(c)
          else classes.delete(c)
          return on
        },
        contains(c: string) { return classes.has(c) },
      },
      children,
      options: optionsProxy,
      setAttribute(k: string, v: string) {
        attrs[k] = v
      },
      getAttribute(k: string) {
        return k in attrs ? attrs[k] : null
      },
      appendChild(child: FakeOpt) {
        children.push(child)
        if (isSelect && currentValue === "" && children.length === 1) {
          currentValue = child.value
        }
        return child
      },
      addEventListener(type: string, fn: (e?: unknown) => void) {
        const list = listeners.get(type) ?? []
        list.push(fn)
        listeners.set(type, list)
      },
      dispatch(type: string, extra?: Record<string, unknown>) {
        if (el.disabled && type === "click") return
        for (const fn of listeners.get(type) ?? []) fn({ target: el, ...extra })
      },
      getContext() {
        return options?.withCanvas ? {} : null
      },
    }
    byId.set(id, el)
    return el
  }

  for (const id of [
    "subtitle",
    "costNote",
    "summaryGrid",
    "heatmapGrid",
    "heatmapMeta",
    "heatmapLegend",
    "hmMetricTokens",
    "hmMetricCalls",
    "hmMetricCost",
    "hmMetricHit",
    "modelMixMeta",
    "modelMixRows",
    "thSessionCost",
    "sessionBody",
    "detailBody",
    "chartTokens",
    "chartHitCost",
    "chartDuration",
    "filterDateFrom",
    "filterDateTo",
    "presetAll",
    "presetToday",
    "dayPrev",
    "dayNext",
    "presetLastN",
    "presetLastNWrap",
    "filterSearch",
    "filterSearchClear",
    "filterReset",
    "toggleStack",
    "btnRefresh",
    "liveStatus",
  ]) {
    makeEl(id)
  }
  makeEl("filterLastDays", "7")
  for (const id of ["filterSession", "filterScope", "filterProducer", "filterProvider", "filterModel"]) {
    const el = makeEl(id, "")
    el.appendChild({ value: "all", textContent: "All" })
    el.value = "all"
  }
  const scopeEl = byId.get("filterScope")!
  scopeEl.appendChild({ value: "main", textContent: "main" })
  scopeEl.appendChild({ value: "child", textContent: "child" })

  const pageEl = makeEl("pageSize", "")
  for (const v of ["20", "50", "100", "500", "99999"]) pageEl.appendChild({ value: v, textContent: v })
  pageEl.value = "50"

  const autoEl = makeEl("autoRefresh", "")
  for (const v of ["0", "5000", "15000", "30000"]) autoEl.appendChild({ value: v, textContent: v })
  autoEl.value = "0"

  const document = {
    getElementById(id: string) {
      return byId.get(id) ?? null
    },
    querySelectorAll() {
      return []
    },
    createElement(tag: string) {
      return { tag, value: "", textContent: "", className: "", style: {} }
    },
    body: {
      appendChild() {},
    },
  }
  return { document, byId }
}

function localDay(offset: number) {
  const d = new Date()
  d.setHours(12, 0, 0, 0)
  d.setDate(d.getDate() + offset)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function runDashboard(
  html: string,
  fakeFetch?: (url: string, init?: { headers?: Record<string, string> }) => unknown,
) {
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
  expect(scriptMatch).toBeTruthy()
  const { document, byId } = makeFakeDom()
  const runner = new Function("document", "fetch", "setInterval", "clearInterval", "setTimeout", "clearTimeout", scriptMatch![1])
  const fetchImpl =
    fakeFetch ?? (async () => ({ ok: true, status: 304, headers: { get: () => null }, json: async () => ({}) }))
  runner(document, fetchImpl, () => 1, () => {}, setTimeout, clearTimeout)
  return byId
}

describe("genHTML (static vs live refresh behavior)", () => {
  test("static HTML omits live toolbar and sets LIVE_MODE = false", () => {
    const html = genHTML([JSON.parse(rec())], DEFAULT_COST)
    expect(html).toContain("var LIVE_MODE = false")
    expect(html).not.toContain('id="liveBar"')
    expect(html).not.toContain('id="btnRefresh"')
    expect(html).not.toContain('id="autoRefresh"')
  })

  test("model mix ranks models by total-token share and shows percentages", () => {
    const rows = [
      JSON.parse(rec({ messageKey: "a", modelId: "alpha", input: 300, output: 0, cacheRead: 100, cacheWrite: 0 })),
      JSON.parse(rec({ messageKey: "b", modelId: "beta", input: 100, output: 0, cacheRead: 0, cacheWrite: 0 })),
    ]
    const html = genHTML(rows, DEFAULT_COST, { live: true })
    expect(html).toContain('id="modelMixRows"')
    expect(html).toContain("Model Mix")

    const byId = runDashboard(html)
    expect(byId.get("summaryGrid")!.innerHTML).not.toContain(">Models<")

    const mix = byId.get("modelMixRows")!.innerHTML
    expect(byId.get("modelMixMeta")!.textContent).toBe("2 models \u00b7 500 tokens")
    expect(mix).toContain("width:max(2px,80.0%)")
    expect(mix).toContain("80.0%")
    expect(mix).toContain("20.0%")
    expect(mix.indexOf("alpha")).toBeLessThan(mix.indexOf("beta"))

    // README claim: the panel follows filters.
    byId.get("filterModel")!.value = "beta"
    ;(byId.get("filterModel")!.dispatch as (t: string) => void)("change")
    const filtered = byId.get("modelMixRows")!.innerHTML
    expect(filtered).toContain("beta")
    expect(filtered).not.toContain("alpha")
    expect(filtered).toContain("100.0%")
  })

  test("model mix shows <0.1% for tiny token shares", () => {
    const rows = [
      JSON.parse(rec({ messageKey: "a", modelId: "big", input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 })),
      JSON.parse(rec({ messageKey: "b", modelId: "tiny", input: 1, output: 0, cacheRead: 0, cacheWrite: 0 })),
    ]
    const byId = runDashboard(genHTML(rows, DEFAULT_COST, { live: true }))
    expect(byId.get("modelMixRows")!.innerHTML).toContain("<0.1%")
  })

  test("model mix shows an empty state when no rows match", () => {
    const byId = runDashboard(genHTML([], DEFAULT_COST, { live: true }))
    expect(byId.get("modelMixRows")!.innerHTML).toContain("No model data for the current filters.")
  })

  test("summary, model mix, session table, and chart series include reasoning tokens (and guard missing reasoning)", () => {
    const legacy = JSON.parse(
      rec({ messageKey: "legacy", rootSessionId: "ses_legacy", modelId: "legacy-m", input: 100, output: 50, cacheRead: 200, cacheWrite: 0 }),
    ) as Record<string, unknown>
    delete legacy.reasoning

    const rows = [
      JSON.parse(
        rec({ messageKey: "rsn", rootSessionId: "ses_rsn", modelId: "reason-m", input: 100, output: 200, reasoning: 300, cacheRead: 400, cacheWrite: 0 }),
      ),
      legacy,
    ]
    const html = genHTML(rows, DEFAULT_COST, { live: true })
    expect(html).toContain("input + output + reasoning + cache read + cache write")
    expect(html).toContain("Output=generated + reasoning tokens")
    expect(html).toContain("Total Tokens and Output include reasoning tokens")

    const byId = runDashboard(html)
    // Summary: input=200, output=250, reasoning=300 (Out=550), cacheRead=600, total=1350 (1.4K)
    const summary = byId.get("summaryGrid")!.innerHTML
    expect(summary).toContain(">1.4K<")
    expect(summary).toContain("Out 550 (rsn 300)")

    // Model mix: reason-m = 1000 tokens (74.1%), legacy-m = 350 tokens (25.9%), total = 1.4K tokens
    expect(byId.get("modelMixMeta")!.textContent).toBe("2 models \u00b7 1.4K tokens")
    const mix = byId.get("modelMixRows")!.innerHTML
    expect(mix).toContain("74.1%")
    expect(mix).toContain("25.9%")

    // Activity heatmap tokens total also includes reasoning via totalTokens(r)
    expect(byId.get("heatmapMeta")!.textContent).toContain("1.4K tokens")

    // Negative/non-finite reasoning passed programmatically is clamped to 0 instead of subtracting from totals
    const negRow = JSON.parse(
      rec({ messageKey: "neg", rootSessionId: "ses_neg", modelId: "neg-m", input: 100, output: 200, reasoning: -50, cacheRead: 0, cacheWrite: 0 }),
    )
    const negById = runDashboard(genHTML([negRow], DEFAULT_COST, { live: true }))
    expect(negById.get("summaryGrid")!.innerHTML).toContain("Out 200")
    expect(negById.get("summaryGrid")!.innerHTML).toContain(">300<")

    // Session table: ses_rsn Output = 500 (with tooltip), Total = 0.00M (1000 / 1e6) — check exact 1.00M via larger case below
    const sessionHtml = byId.get("sessionBody")!.innerHTML
    expect(sessionHtml).toContain('title="output 200 + reasoning 300">500<')
    expect(sessionHtml).toContain(">50<")
    expect(sessionHtml).not.toContain("NaN")

    // Per-call detail keeps raw JSONL output (200) matching EXPAND_FIELDS
    const detailHtml = byId.get("detailBody")!.innerHTML
    expect(detailHtml).toContain(">200<")
    expect(detailHtml).not.toContain("NaN")

    // Larger reasoning row verifies Session Summary Total Tokens column includes reasoning (0.40M + 0.60M = 1.00M)
    const bigRow = JSON.parse(
      rec({ messageKey: "big", rootSessionId: "ses_big", modelId: "big-m", input: 100_000, output: 100_000, reasoning: 600_000, cacheRead: 200_000, cacheWrite: 0 }),
    )
    const bigById = runDashboard(genHTML([bigRow], DEFAULT_COST, { live: true }))
    const bigSession = bigById.get("sessionBody")!.innerHTML
    expect(bigSession).toContain(">1.00M<")
    expect(bigSession).toContain(">700,000<")

    // Token Volume chart Output series folds reasoning and guards missing reasoning
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
    expect(scriptMatch).toBeTruthy()
    const chartDom = makeFakeDom({ withCanvas: true })
    const charts: Array<{ data: { datasets: Array<{ label: string; data: Array<number | null> }> } }> = []
    class FakeChart {
      data: { datasets: Array<{ label: string; data: Array<number | null> }> }
      constructor(_ctx: unknown, cfg: { data: { datasets: Array<{ label: string; data: Array<number | null> }> } }) {
        this.data = cfg.data
        charts.push(this)
      }
      update() {}
    }
    new Function("document", "fetch", "Chart", "setInterval", "clearInterval", "setTimeout", "clearTimeout", scriptMatch![1])(
      chartDom.document,
      async () => new Response("{}", { status: 200 }),
      FakeChart,
      () => 1,
      () => {},
      () => 1,
      () => {},
    )
    const outputSeries = charts[0].data.datasets[1]
    expect(outputSeries.label).toBe("Output")
    expect(outputSeries.data).toEqual([500, 50])
  })

  test("provider filter sits before model, acts as an independent AND filter, and handles missing providerId", async () => {
    const rows = [
      JSON.parse(rec({ messageKey: "k1", providerId: "acp", modelId: "shared-model", input: 100 })),
      JSON.parse(rec({ messageKey: "k2", providerId: "opencode", modelId: "shared-model", input: 200 })),
      JSON.parse(rec({ messageKey: "k3", modelId: "legacy-model", input: 300 })),
    ]
    const html = genHTML(rows, DEFAULT_COST, { live: true })
    expect(html).toContain('id="filterProvider"')
    expect(html.indexOf('id="filterProvider"')).toBeLessThan(html.indexOf('id="filterModel"'))
    expect(html).toContain('"providerId"')

    const byId = runDashboard(html)
    const provSel = byId.get("filterProvider")!
    const modelSel = byId.get("filterModel")!
    expect(provSel.children.map((o) => o.value)).toEqual(["all", "acp", "opencode", "unknown"])
    expect(modelSel.children.map((o) => o.value)).toEqual(["all", "legacy-model", "shared-model"])

    // Filtering by provider does not narrow the model dropdown options (independent AND filters).
    provSel.value = "acp"
    provSel.dispatch("change")
    expect(modelSel.children.map((o) => o.value)).toEqual(["all", "legacy-model", "shared-model"])
    expect(byId.get("detailBody")!.innerHTML).toContain("k1")
    expect(byId.get("detailBody")!.innerHTML).not.toContain("k2")
    expect(byId.get("detailBody")!.innerHTML).not.toContain("k3")

    // Combining provider + incompatible model yields 0 matching rows (true AND).
    modelSel.value = "legacy-model"
    modelSel.dispatch("change")
    expect(byId.get("modelMixRows")!.innerHTML).toContain("No model data for the current filters.")

    // Reset restores all selects, and search matches providerId.
    byId.get("filterReset")!.dispatch("click")
    expect(provSel.value).toBe("all")
    expect(modelSel.value).toBe("all")

    byId.get("filterSearch")!.value = "opencode"
    byId.get("filterSearch")!.dispatch("input")
    await Bun.sleep(230)
    expect(byId.get("detailBody")!.innerHTML).toContain("k2")
    expect(byId.get("detailBody")!.innerHTML).not.toContain("k1")

    // Search also matches normalized "unknown" when providerId is absent.
    byId.get("filterSearch")!.value = "unknown"
    byId.get("filterSearch")!.dispatch("input")
    await Bun.sleep(230)
    expect(byId.get("detailBody")!.innerHTML).toContain("k3")
    expect(byId.get("detailBody")!.innerHTML).not.toContain("k1")
  })

  test("time presets support All, Today, and custom Last N days with manual date override", () => {
    const today = localDay(0)
    const twoDaysAgo = localDay(-2)
    const tenDaysAgo = localDay(-10)
    const rows = [
      JSON.parse(rec({ messageKey: "old", created: `${tenDaysAgo}T10:00:00.000+00:00` })),
      JSON.parse(rec({ messageKey: "mid", created: `${twoDaysAgo}T10:00:00.000+00:00` })),
      JSON.parse(rec({ messageKey: "now", created: `${today}T10:00:00.000+00:00` })),
    ]
    const html = genHTML(rows, DEFAULT_COST)
    expect(html).toContain('id="presetAll"')
    expect(html).toContain('id="presetToday"')
    expect(html).toContain('id="presetLastN"')
    expect(html).toContain('id="filterLastDays"')

    const byId = runDashboard(html)
    // Default is All (full date range)
    expect(byId.get("presetAll")!.getAttribute("aria-pressed")).toBe("true")
    expect(byId.get("filterDateFrom")!.value).toBe(tenDaysAgo)
    expect(byId.get("filterDateTo")!.value).toBe(today)

    // Today filters to today's date only
    byId.get("presetToday")!.dispatch("click")
    expect(byId.get("presetToday")!.getAttribute("aria-pressed")).toBe("true")
    expect(byId.get("presetAll")!.getAttribute("aria-pressed")).toBe("false")
    expect(byId.get("filterDateFrom")!.value).toBe(today)
    expect(byId.get("filterDateTo")!.value).toBe(today)
    expect(byId.get("detailBody")!.innerHTML).toContain("now")
    expect(byId.get("detailBody")!.innerHTML).not.toContain("mid")
    expect(byId.get("detailBody")!.innerHTML).not.toContain("old")

    // Focusing or clicking the Last-N numeric input (or its "days" label) activates Last N days
    byId.get("filterLastDays")!.dispatch("focus")
    expect(byId.get("presetLastN")!.getAttribute("aria-pressed")).toBe("true")
    expect(byId.get("presetToday")!.getAttribute("aria-pressed")).toBe("false")
    byId.get("presetAll")!.dispatch("click")
    expect(byId.get("presetAll")!.getAttribute("aria-pressed")).toBe("true")
    byId.get("filterLastDays")!.dispatch("click")
    expect(byId.get("presetLastN")!.getAttribute("aria-pressed")).toBe("true")

    // Last N days with N=3 includes today, yesterday, twoDaysAgo (excludes tenDaysAgo)
    byId.get("filterLastDays")!.value = "3"
    byId.get("filterLastDays")!.dispatch("input")
    expect(byId.get("presetLastN")!.getAttribute("aria-pressed")).toBe("true")
    expect(byId.get("filterDateFrom")!.value).toBe(twoDaysAgo)
    expect(byId.get("filterDateTo")!.value).toBe(today)
    expect(byId.get("detailBody")!.innerHTML).toContain("now")
    expect(byId.get("detailBody")!.innerHTML).toContain("mid")
    expect(byId.get("detailBody")!.innerHTML).not.toContain("old")

    // Manual date edit clears active preset highlight
    byId.get("filterDateFrom")!.value = tenDaysAgo
    byId.get("filterDateFrom")!.dispatch("change")
    expect(byId.get("presetLastN")!.getAttribute("aria-pressed")).toBe("false")
    expect(byId.get("presetAll")!.getAttribute("aria-pressed")).toBe("false")
    expect(byId.get("detailBody")!.innerHTML).toContain("old")

    // Reset restores All preset and full date range
    byId.get("filterReset")!.dispatch("click")
    expect(byId.get("presetAll")!.getAttribute("aria-pressed")).toBe("true")
    expect(byId.get("filterDateFrom")!.value).toBe(tenDaysAgo)
    expect(byId.get("filterDateTo")!.value).toBe(today)
  })

  test("filter panel separates time+reset, facets, and full-width search row with inline clear and active count", () => {
    const rows = [
      JSON.parse(rec({ messageKey: "alpha_key", providerId: "acp", modelId: "m1" })),
      JSON.parse(rec({ messageKey: "beta_key", providerId: "opencode", modelId: "m2" })),
    ]
    const html = genHTML(rows, DEFAULT_COST)
    expect(html).toContain('class="filter-panel"')
    expect(html).toContain('class="fp-time-row"')
    expect(html).toContain('class="fp-facets"')
    expect(html).toContain('class="fp-search-row"')
    expect(html).toContain('class="table-controls"')
    expect(html.indexOf('id="summaryGrid"')).toBeLessThan(html.indexOf('class="filter-panel"'))
    expect(html.indexOf('class="filter-panel"')).toBeLessThan(html.indexOf('class="model-mix"'))
    expect(html.indexOf('id="filterReset"')).toBeLessThan(html.indexOf('class="fp-facets"'))
    expect(html.indexOf('class="fp-facets"')).toBeLessThan(html.indexOf('class="fp-search-row"'))

    const byId = runDashboard(html)
    const resetBtn = byId.get("filterReset")!
    const clearBtn = byId.get("filterSearchClear")!
    const searchEl = byId.get("filterSearch")!

    expect(resetBtn.textContent).toBe("Reset")
    expect(resetBtn.getAttribute("data-active")).toBe("false")
    expect(clearBtn.hidden).toBe(true)

    byId.get("filterProvider")!.value = "acp"
    byId.get("filterProvider")!.dispatch("change")
    expect(resetBtn.textContent).toBe("Reset (1)")
    expect(resetBtn.getAttribute("data-active")).toBe("true")

    searchEl.value = "alpha"
    searchEl.dispatch("input")
    expect(clearBtn.hidden).toBe(false)
    expect(resetBtn.textContent).toBe("Reset (2)")

    // Inline clear clears search immediately and restores rows
    clearBtn.dispatch("click")
    expect(searchEl.value).toBe("")
    expect(clearBtn.hidden).toBe(true)
    expect(resetBtn.textContent).toBe("Reset (1)")

    // Escape key in search also clears search
    searchEl.value = "beta"
    searchEl.dispatch("input")
    expect(clearBtn.hidden).toBe(false)
    searchEl.dispatch("keydown", { key: "Escape" })
    expect(searchEl.value).toBe("")
    expect(clearBtn.hidden).toBe(true)

    resetBtn.dispatch("click")
    expect(resetBtn.textContent).toBe("Reset")
    expect(resetBtn.getAttribute("data-active")).toBe("false")
  })

  test("live refresh rebuilds filters without duplicating options, preserves user filters, and only extends pinned date range", async () => {
    const initial = [JSON.parse(rec({ messageKey: "m1", rootSessionId: "ses_1", modelId: "m1", created: "2026-01-01T10:00:00.000+08:00" }))]
    const html = genHTML(initial, DEFAULT_COST, { live: true })
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
    expect(scriptMatch).toBeTruthy()

    const { document, byId } = makeFakeDom()
    const calls: Array<{ url: string; ifNoneMatch: string | null }> = []
    let nextResponses: Array<{ status: number; etag?: string; body?: unknown }> = [
      {
        status: 200,
        etag: '"v2"',
        body: {
          records: [
            ...initial,
            JSON.parse(rec({ messageKey: "m2", rootSessionId: "ses_2", modelId: "m2", created: "2026-01-02T10:00:00.000+08:00" })),
          ],
          cost: DEFAULT_COST,
          updatedAt: "2026-01-02T10:00:05.000Z",
        },
      },
      { status: 304, etag: '"v2"' },
      {
        status: 200,
        etag: '"v3"',
        body: {
          records: [
            ...initial,
            JSON.parse(rec({ messageKey: "m2", rootSessionId: "ses_2", modelId: "m2", created: "2026-01-02T10:00:00.000+08:00" })),
            JSON.parse(rec({ messageKey: "m3", rootSessionId: "ses_2", modelId: "m2", created: "2026-01-03T10:00:00.000+08:00" })),
          ],
          cost: DEFAULT_COST,
          updatedAt: "2026-01-03T10:00:05.000Z",
        },
      },
    ]

    const fakeFetch = async (url: string, init?: { headers?: Record<string, string> }) => {
      calls.push({ url, ifNoneMatch: init?.headers?.["If-None-Match"] ?? null })
      const next = nextResponses.shift()!
      return {
        ok: next.status >= 200 && next.status < 300,
        status: next.status,
        headers: { get: (k: string) => (k.toLowerCase() === "etag" ? (next.etag ?? null) : null) },
        json: async () => next.body,
      }
    }

    const runner = new Function("document", "fetch", "setInterval", "clearInterval", "setTimeout", "clearTimeout", scriptMatch![1])
    runner(document, fakeFetch, () => 1, () => {}, () => 1, () => {})

    // Initial state: 1 session, date range pinned to 2026-01-01..2026-01-01, status shows initial timestamp (not "Live")
    expect(byId.get("liveStatus")!.textContent).toMatch(/^Last updated: \d{2}:\d{2}:\d{2}$/)
    expect(byId.get("modelMixRows")!.innerHTML).toContain("100.0%")
    expect(byId.get("filterDateFrom")!.value).toBe("2026-01-01")
    expect(byId.get("filterDateTo")!.value).toBe("2026-01-01")
    const selSession = byId.get("filterSession")!
    selSession.value = "ses_1"

    // Trigger manual refresh #1 (200 with new day 2026-01-02 + ses_2)
    ;(byId.get("btnRefresh")!.dispatch as (t: string) => void)("click")
    await Bun.sleep(10)

    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe("/api/data")
    expect(byId.get("liveStatus")!.textContent).toMatch(/^Last updated: \d{2}:\d{2}:\d{2}$/)
    // No duplicate options: All + ses_1 + ses_2 = 3
    expect((selSession.children as Array<{ value: string }>).map((o) => o.value)).toEqual(["all", "ses_1", "ses_2"])
    // Selected session preserved
    expect(selSession.value).toBe("ses_1")
    // Pinned dateTo extended to 2026-01-02
    expect(byId.get("filterDateTo")!.value).toBe("2026-01-02")

    // Trigger manual refresh #2 (304 Not Modified) -> sends If-None-Match and keeps consistent "Last updated:" label
    ;(byId.get("btnRefresh")!.dispatch as (t: string) => void)("click")
    await Bun.sleep(10)
    expect(calls[1].ifNoneMatch).toBe('"v2"')
    expect(byId.get("liveStatus")!.textContent).toMatch(/^Last updated: \d{2}:\d{2}:\d{2}$/)

    // User manually narrows filterDateTo to 2026-01-01, then refresh #3 brings 2026-01-03
    byId.get("filterDateTo")!.value = "2026-01-01"
    ;(byId.get("btnRefresh")!.dispatch as (t: string) => void)("click")
    await Bun.sleep(10)
    expect(byId.get("filterDateTo")!.value).toBe("2026-01-01")
  })

  test("live refresh preserves provider filter and keeps Today / Last N days presets anchored", async () => {
    const today = localDay(0)
    const twoDaysAgo = localDay(-2)
    const initial = [
      JSON.parse(rec({ messageKey: "k_old", providerId: "acp", created: "2026-01-01T10:00:00.000+00:00" })),
      JSON.parse(rec({ messageKey: "k_today", providerId: "acp", created: `${today}T10:00:00.000+00:00` })),
    ]
    const html = genHTML(initial, DEFAULT_COST, { live: true })
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
    expect(scriptMatch).toBeTruthy()

    const { document, byId } = makeFakeDom()
    const payloads = [
      {
        records: [
          ...initial,
          JSON.parse(rec({ messageKey: "k_other", providerId: "opencode", created: `${today}T11:00:00.000+00:00` })),
          JSON.parse(rec({ messageKey: "k_mid", providerId: "acp", created: `${twoDaysAgo}T10:00:00.000+00:00` })),
        ],
        cost: DEFAULT_COST,
        updatedAt: `${today}T11:05:00.000Z`,
      },
      {
        records: [
          ...initial,
          JSON.parse(rec({ messageKey: "k_other", providerId: "opencode", created: `${today}T11:00:00.000+00:00` })),
          JSON.parse(rec({ messageKey: "k_mid", providerId: "acp", created: `${twoDaysAgo}T10:00:00.000+00:00` })),
        ],
        cost: DEFAULT_COST,
        updatedAt: `${today}T11:06:00.000Z`,
      },
    ]
    const fakeFetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => `"${payloads.length}"` },
      json: async () => payloads.shift(),
    })

    const runner = new Function("document", "fetch", "setInterval", "clearInterval", "setTimeout", "clearTimeout", scriptMatch![1])
    runner(document, fakeFetch, () => 1, () => {}, setTimeout, clearTimeout)

    byId.get("filterProvider")!.value = "acp"
    byId.get("presetToday")!.dispatch("click")
    expect(byId.get("filterDateFrom")!.value).toBe(today)
    expect(byId.get("filterDateTo")!.value).toBe(today)

    // Refresh #1 keeps Today preset and filterProvider = acp
    byId.get("btnRefresh")!.dispatch("click")
    await Bun.sleep(10)
    expect(byId.get("filterProvider")!.value).toBe("acp")
    expect(byId.get("presetToday")!.getAttribute("aria-pressed")).toBe("true")
    expect(byId.get("filterDateFrom")!.value).toBe(today)
    expect(byId.get("filterDateTo")!.value).toBe(today)
    expect(byId.get("detailBody")!.innerHTML).toContain("k_today")
    expect(byId.get("detailBody")!.innerHTML).not.toContain("k_other")
    expect(byId.get("detailBody")!.innerHTML).not.toContain("k_mid")

    // Switch to Last 3 days and refresh #2 -> keeps Last 3 days anchored
    byId.get("filterLastDays")!.value = "3"
    byId.get("filterLastDays")!.dispatch("input")
    byId.get("btnRefresh")!.dispatch("click")
    await Bun.sleep(10)
    expect(byId.get("presetLastN")!.getAttribute("aria-pressed")).toBe("true")
    expect(byId.get("filterDateFrom")!.value).toBe(twoDaysAgo)
    expect(byId.get("filterDateTo")!.value).toBe(today)
    expect(byId.get("detailBody")!.innerHTML).toContain("k_mid")
    expect(byId.get("detailBody")!.innerHTML).not.toContain("k_old")
  })

  test("day stepper (< Today >) steps calendar days, respects bounds, and stays pinned across live refresh", async () => {
    const today = localDay(0)
    const yesterday = localDay(-1)
    const twoDaysAgo = localDay(-2)
    const rows = [
      JSON.parse(rec({ messageKey: "d2", created: `${twoDaysAgo}T10:00:00.000+00:00` })),
      JSON.parse(rec({ messageKey: "d1", created: `${yesterday}T10:00:00.000+00:00` })),
      JSON.parse(rec({ messageKey: "d0", created: `${today}T10:00:00.000+00:00` })),
    ]
    const html = genHTML(rows, DEFAULT_COST, { live: true })
    expect(html).toContain('class="fp-day-nav"')
    expect(html).toContain('id="dayPrev"')
    expect(html).toContain('id="dayNext"')
    // Day stepper sits between range presets and date inputs
    expect(html.indexOf('class="fp-presets"')).toBeLessThan(html.indexOf('class="fp-day-nav"'))
    expect(html.indexOf('class="fp-day-nav"')).toBeLessThan(html.indexOf('class="fp-dates"'))

    const byId = runDashboard(html)
    const dayPrev = byId.get("dayPrev")!
    const dayNext = byId.get("dayNext")!
    const presetToday = byId.get("presetToday")!

    // Default All ends at today -> > is disabled, < jumps to yesterday
    expect(dayNext.disabled).toBe(true)
    expect(dayNext.title).toBe("Already at latest day")
    expect(dayPrev.disabled).toBe(false)
    expect(dayPrev.title).toBe(`Previous day (${yesterday})`)

    dayPrev.dispatch("click")
    expect(byId.get("filterDateFrom")!.value).toBe(yesterday)
    expect(byId.get("filterDateTo")!.value).toBe(yesterday)
    expect(presetToday.getAttribute("aria-pressed")).toBe("false")
    expect(presetToday.classList.contains("active")).toBe(false)
    expect(byId.get("filterReset")!.textContent).toBe("Reset (1)")
    expect(dayNext.disabled).toBe(false)
    expect(dayNext.title).toBe(`Next day (${today})`)
    expect(dayPrev.disabled).toBe(false)
    expect(byId.get("detailBody")!.innerHTML).toContain("d1")
    expect(byId.get("detailBody")!.innerHTML).not.toContain("d0")
    expect(byId.get("detailBody")!.innerHTML).not.toContain("d2")

    // Step < to earliest day -> < disables at fullMinDate
    dayPrev.dispatch("click")
    expect(byId.get("filterDateFrom")!.value).toBe(twoDaysAgo)
    expect(byId.get("filterDateTo")!.value).toBe(twoDaysAgo)
    expect(dayPrev.disabled).toBe(true)
    expect(dayPrev.title).toBe("No earlier dates")
    expect(dayNext.disabled).toBe(false)
    expect(byId.get("detailBody")!.innerHTML).toContain("d2")

    // Step > back to yesterday, then > to today -> Today becomes active and > disables
    dayNext.dispatch("click")
    expect(byId.get("filterDateFrom")!.value).toBe(yesterday)
    expect(byId.get("filterDateTo")!.value).toBe(yesterday)
    expect(presetToday.getAttribute("aria-pressed")).toBe("false")

    dayNext.dispatch("click")
    expect(byId.get("filterDateFrom")!.value).toBe(today)
    expect(byId.get("filterDateTo")!.value).toBe(today)
    expect(presetToday.getAttribute("aria-pressed")).toBe("true")
    expect(presetToday.classList.contains("active")).toBe(true)
    expect(dayNext.disabled).toBe(true)
    expect(byId.get("detailBody")!.innerHTML).toContain("d0")

    // From All/Last N, Today snaps to today and < steps to yesterday
    byId.get("presetAll")!.dispatch("click")
    expect(dayNext.disabled).toBe(true)
    dayPrev.dispatch("click")
    expect(byId.get("filterDateFrom")!.value).toBe(yesterday)
    presetToday.dispatch("click")
    expect(byId.get("filterDateFrom")!.value).toBe(today)
    expect(presetToday.getAttribute("aria-pressed")).toBe("true")
  })

  test("day stepper anchors to To on historical static exports and stays pinned when live data adds a new day", async () => {
    const today = localDay(0)
    const yesterday = localDay(-1)
    const twoDaysAgo = localDay(-2)

    // Historical export (All = 2026-01-01..2026-01-05): first < lands on To (2026-01-05)
    const pastRows = [
      JSON.parse(rec({ messageKey: "p1", created: "2026-01-01T10:00:00.000+00:00" })),
      JSON.parse(rec({ messageKey: "p5", created: "2026-01-05T10:00:00.000+00:00" })),
    ]
    const pastById = runDashboard(genHTML(pastRows, DEFAULT_COST))
    pastById.get("dayPrev")!.dispatch("click")
    expect(pastById.get("filterDateFrom")!.value).toBe("2026-01-05")
    expect(pastById.get("filterDateTo")!.value).toBe("2026-01-05")
    pastById.get("dayPrev")!.dispatch("click")
    expect(pastById.get("filterDateFrom")!.value).toBe("2026-01-04")
    pastById.get("dayNext")!.dispatch("click")
    expect(pastById.get("filterDateFrom")!.value).toBe("2026-01-05")

    // Empty dataset disables both < and >
    const emptyById = runDashboard(genHTML([], DEFAULT_COST))
    expect(emptyById.get("dayPrev")!.disabled).toBe(true)
    expect(emptyById.get("dayPrev")!.title).toBe("No earlier dates")
    expect(emptyById.get("dayNext")!.disabled).toBe(true)
    expect(emptyById.get("dayNext")!.title).toBe("Already at latest day")

    // Live refresh: user pins yesterday when yesterday === fullMaxDate, then today arrives
    const initial = [
      JSON.parse(rec({ messageKey: "k_prev", created: `${twoDaysAgo}T10:00:00.000+00:00` })),
      JSON.parse(rec({ messageKey: "k_yest", created: `${yesterday}T10:00:00.000+00:00` })),
    ]
    const liveHtml = genHTML(initial, DEFAULT_COST, { live: true })
    const scriptMatch = liveHtml.match(/<script>([\s\S]*?)<\/script>/)
    expect(scriptMatch).toBeTruthy()
    const { document, byId } = makeFakeDom()
    const fakeFetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => '"v2"' },
      json: async () => ({
        records: [
          ...initial,
          JSON.parse(rec({ messageKey: "k_today", created: `${today}T10:00:00.000+00:00` })),
        ],
        cost: DEFAULT_COST,
        updatedAt: `${today}T10:05:00.000Z`,
      }),
    })
    const runner = new Function("document", "fetch", "setInterval", "clearInterval", "setTimeout", "clearTimeout", scriptMatch![1])
    runner(document, fakeFetch, () => 1, () => {}, () => 1, () => {})

    byId.get("dayPrev")!.dispatch("click")
    expect(byId.get("filterDateFrom")!.value).toBe(yesterday)
    expect(byId.get("filterDateTo")!.value).toBe(yesterday)
    expect(byId.get("dayNext")!.disabled).toBe(false)

    byId.get("btnRefresh")!.dispatch("click")
    await Bun.sleep(10)
    expect(byId.get("filterDateFrom")!.value).toBe(yesterday)
    expect(byId.get("filterDateTo")!.value).toBe(yesterday)
    expect(byId.get("detailBody")!.innerHTML).toContain("k_yest")
    expect(byId.get("detailBody")!.innerHTML).not.toContain("k_today")
  })

  test("calendar heatmap sits between filter panel and model mix, switches metrics, filters on day click, and survives live refresh", async () => {
    const today = localDay(0)
    const yesterday = localDay(-1)
    const twoDaysAgo = localDay(-2)
    const rows = [
      // twoDaysAgo: 1 call, high tokens (1000), low cost (0.01), low hit (20%)
      JSON.parse(rec({ messageKey: "h_t2", providerId: "acp", created: `${twoDaysAgo}T10:00:00.000+00:00`, input: 800, output: 0, cacheRead: 200, cacheWrite: 0, cost: 0.01, hitPercent: 20 })),
      // yesterday: 2 calls, medium tokens (300 total), highest cost (0.50), high hit (95%)
      JSON.parse(rec({ messageKey: "h_y1", providerId: "acp", created: `${yesterday}T10:00:00.000+00:00`, input: 10, output: 10, cacheRead: 130, cacheWrite: 0, cost: 0.25, hitPercent: 95 })),
      JSON.parse(rec({ messageKey: "h_y2", providerId: "opencode", created: `${yesterday}T11:00:00.000+00:00`, input: 10, output: 10, cacheRead: 130, cacheWrite: 0, cost: 0.25, hitPercent: 95 })),
      // today: 1 call, small tokens (100), skippedForHit=true (no plottable hit)
      JSON.parse(rec({ messageKey: "h_d0", providerId: "acp", created: `${today}T10:00:00.000+00:00`, input: 100, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.02, hitPercent: null, skippedForHit: true })),
    ]
    const html = genHTML(rows, DEFAULT_COST, { live: true })

    // Placement: summaryGrid -> filter-panel -> activity-heatmap -> model-mix
    expect(html).toContain('class="activity-heatmap"')
    expect(html.indexOf('class="filter-panel"')).toBeLessThan(html.indexOf('class="activity-heatmap"'))
    expect(html.indexOf('class="activity-heatmap"')).toBeLessThan(html.indexOf('class="model-mix"'))

    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
    expect(scriptMatch).toBeTruthy()
    const { document, byId } = makeFakeDom()
    const fakeFetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => '"v2"' },
      json: async () => ({
        records: [
          ...rows,
          JSON.parse(rec({ messageKey: "h_y3", providerId: "acp", created: `${yesterday}T12:00:00.000+00:00`, input: 1500, output: 0, cacheRead: 500, cacheWrite: 0, cost: 0.80, hitPercent: 25 })),
        ],
        cost: DEFAULT_COST,
        updatedAt: `${today}T12:05:00.000Z`,
      }),
    })
    const runner = new Function("document", "fetch", "setInterval", "clearInterval", "setTimeout", "clearTimeout", scriptMatch![1])
    runner(document, fakeFetch, () => 1, () => {}, () => 1, () => {})

    const grid = byId.get("heatmapGrid")!
    const meta = byId.get("heatmapMeta")!
    const legend = byId.get("heatmapLegend")!

    // Default metric = tokens: twoDaysAgo (1000) is level 4, today (100) is level 1
    expect(byId.get("hmMetricTokens")!.getAttribute("aria-pressed")).toBe("true")
    expect(grid.innerHTML).toContain(`data-date="${twoDaysAgo}" data-level="4"`)
    expect(grid.innerHTML).toContain(`data-date="${today}" data-level="1"`)
    expect(meta.textContent).toContain("3 active days")
    expect(meta.textContent).toContain("4 calls")
    expect(legend.innerHTML).toContain("Less")
    expect(legend.innerHTML).toContain("More")

    // Switch metric to calls: yesterday (2 calls) is level 4, others (1 call) are level 1
    byId.get("hmMetricCalls")!.dispatch("click")
    expect(byId.get("hmMetricCalls")!.getAttribute("aria-pressed")).toBe("true")
    expect(byId.get("hmMetricTokens")!.getAttribute("aria-pressed")).toBe("false")
    expect(grid.innerHTML).toContain(`data-date="${yesterday}" data-level="4"`)
    expect(grid.innerHTML).toContain(`data-date="${twoDaysAgo}" data-level="1"`)

    // Switch metric to cost: yesterday (0.50) is level 4, twoDaysAgo (0.01) is level 1
    byId.get("hmMetricCost")!.dispatch("click")
    expect(grid.innerHTML).toContain(`data-date="${yesterday}" data-level="4"`)
    expect(grid.innerHTML).toContain(`data-date="${twoDaysAgo}" data-level="1"`)

    // Switch metric to hit: yesterday (95%) -> level 4, twoDaysAgo (20%) -> level 1, today (skipped) -> level 0
    byId.get("hmMetricHit")!.dispatch("click")
    expect(grid.innerHTML).toContain('data-mode="hit"')
    expect(grid.innerHTML).toContain(`data-date="${yesterday}" data-level="4"`)
    expect(grid.innerHTML).toContain(`data-date="${twoDaysAgo}" data-level="1"`)
    expect(grid.innerHTML).toContain(`data-date="${today}" data-level="0"`)
    expect(legend.innerHTML).toContain("No hit data")
    expect(legend.innerHTML).toContain("&gt;90%")

    // Facet filter narrows heatmap data (acp excludes opencode's yesterday call)
    byId.get("hmMetricCalls")!.dispatch("click")
    byId.get("filterProvider")!.value = "acp"
    byId.get("filterProvider")!.dispatch("change")
    expect(meta.textContent).toContain("3 calls")
    // All 3 days now have 1 acp call -> equal positive values get level 4
    expect(grid.innerHTML).toContain(`data-date="${yesterday}" data-level="4"`)
    expect(grid.innerHTML).toContain(`data-date="${twoDaysAgo}" data-level="4"`)
    byId.get("filterProvider")!.value = "all"
    byId.get("filterProvider")!.dispatch("change")

    // Clicking a day cell selects that single day, dims others, and clicking again restores All
    const clickCell = (dateStr: string) => {
      const target = {
        getAttribute: (k: string) => (k === "data-date" ? dateStr : null),
        closest: (sel: string) => (sel === ".hm-cell" ? target : null),
      }
      grid.dispatch("click", { target })
    }
    clickCell(yesterday)
    expect(byId.get("filterDateFrom")!.value).toBe(yesterday)
    expect(byId.get("filterDateTo")!.value).toBe(yesterday)
    expect(byId.get("filterReset")!.textContent).toBe("Reset (1)")
    expect(grid.innerHTML).toContain(`data-date="${yesterday}"`)
    expect(grid.innerHTML).toMatch(new RegExp(`class="hm-cell hm-selected"[^>]*data-date="${yesterday}"`))
    expect(grid.innerHTML).toMatch(new RegExp(`class="hm-cell hm-dim"[^>]*data-date="${twoDaysAgo}"`))
    expect(byId.get("detailBody")!.innerHTML).toContain("h_y1")
    expect(byId.get("detailBody")!.innerHTML).not.toContain("h_t2")

    // Live refresh preserves metric mode (calls) and pinned day (yesterday), while updating yesterday's data
    byId.get("btnRefresh")!.dispatch("click")
    await Bun.sleep(10)
    expect(byId.get("hmMetricCalls")!.getAttribute("aria-pressed")).toBe("true")
    expect(byId.get("filterDateFrom")!.value).toBe(yesterday)
    expect(meta.textContent).toContain("5 calls")
    expect(byId.get("detailBody")!.innerHTML).toContain("h_y3")

    // Clicking the already-selected day toggles back to All
    clickCell(yesterday)
    expect(byId.get("presetAll")!.getAttribute("aria-pressed")).toBe("true")
    expect(byId.get("filterDateFrom")!.value).toBe(twoDaysAgo)
    expect(byId.get("filterDateTo")!.value).toBe(today)

    // Empty dataset renders 0 active days cleanly
    const emptyById = runDashboard(genHTML([], DEFAULT_COST))
    expect(emptyById.get("heatmapMeta")!.textContent).toContain("0 active days")

    // Max-tied days still receive level 4, and month label spans never overflow column 54
    const fourDaysAgo = localDay(-4)
    const threeDaysAgo = localDay(-3)
    const tieRows = [
      JSON.parse(rec({ messageKey: "t_low", created: `${fourDaysAgo}T10:00:00.000+00:00`, input: 10, output: 0, cacheRead: 0, cacheWrite: 0 })),
      JSON.parse(rec({ messageKey: "t_m1", created: `${threeDaysAgo}T10:00:00.000+00:00`, input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 })),
      JSON.parse(rec({ messageKey: "t_m2", created: `${twoDaysAgo}T10:00:00.000+00:00`, input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 })),
      JSON.parse(rec({ messageKey: "t_m3", created: `${yesterday}T10:00:00.000+00:00`, input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 })),
      JSON.parse(rec({ messageKey: "t_m4", created: `${today}T10:00:00.000+00:00`, input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 })),
    ]
    const tieById = runDashboard(genHTML(tieRows, DEFAULT_COST))
    const tieGrid = tieById.get("heatmapGrid")!.innerHTML
    expect(tieGrid).toContain(`data-date="${fourDaysAgo}" data-level="1"`)
    expect(tieGrid).toContain(`data-date="${threeDaysAgo}" data-level="4"`)
    expect(tieGrid).toContain(`data-date="${today}" data-level="4"`)
    for (const m of tieGrid.matchAll(/grid-column:(\d+) \/ span (\d+)/g)) {
      expect(Number(m[1]) + Number(m[2]) - 1).toBeLessThanOrEqual(54)
    }
  })

  test("custom date edits clear stale Reset count, keep stepped To pinned across live refresh, and jump next from before minDay to minDay", async () => {
    const today = localDay(0)
    const yesterday = localDay(-1)
    const twoDaysAgo = localDay(-2)
    const threeDaysAgo = localDay(-3)
    const tenDaysAgo = localDay(-10)
    const rows = [
      JSON.parse(rec({ messageKey: "r_old", created: `${threeDaysAgo}T10:00:00.000+00:00` })),
      JSON.parse(rec({ messageKey: "r_mid", created: `${twoDaysAgo}T10:00:00.000+00:00` })),
      JSON.parse(rec({ messageKey: "r_yest", created: `${yesterday}T10:00:00.000+00:00` })),
    ]
    const html = genHTML(rows, DEFAULT_COST, { live: true })
    const { document, byId } = makeFakeDom()
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
    expect(scriptMatch).toBeTruthy()
    const fakeFetch = async () =>
      new Response(
        JSON.stringify({
          mode: "full",
          records: [
            ...rows,
            JSON.parse(rec({ messageKey: "r_today", created: `${today}T10:00:00.000+00:00` })),
          ],
        }),
        { status: 200, headers: { ETag: '"v2"' } },
      )
    new Function("document", "fetch", "setInterval", "clearInterval", "setTimeout", "clearTimeout", scriptMatch![1])(
      document,
      fakeFetch,
      () => 1,
      () => {},
      () => 1,
      () => {},
    )

    // Editing To back to fullMaxDate clears Reset (1)
    byId.get("filterDateFrom")!.value = twoDaysAgo
    byId.get("filterDateFrom")!.dispatch("change")
    expect(byId.get("filterReset")!.textContent).toBe("Reset (1)")
    byId.get("filterDateFrom")!.value = threeDaysAgo
    byId.get("filterDateFrom")!.dispatch("change")
    expect(byId.get("filterReset")!.textContent).toBe("Reset")

    // Clearing both inputs clears Reset (1) and restores All
    byId.get("filterDateFrom")!.value = ""
    byId.get("filterDateFrom")!.dispatch("change")
    byId.get("filterDateTo")!.value = ""
    byId.get("filterDateTo")!.dispatch("change")
    expect(byId.get("filterReset")!.textContent).toBe("Reset")
    expect(byId.get("presetAll")!.getAttribute("aria-pressed")).toBe("true")

    // Custom dt < minDay jumps > directly to minDay
    byId.get("filterDateFrom")!.value = threeDaysAgo
    byId.get("filterDateTo")!.value = tenDaysAgo
    byId.get("filterDateTo")!.dispatch("change")
    expect(byId.get("dayNext")!.disabled).toBe(false)
    expect(byId.get("dayNext")!.title).toBe(`Next day (${threeDaysAgo})`)

    // Reset -> step dayPrev (yesterday) -> edit From to twoDaysAgo -> live refresh must keep To pinned at yesterday
    byId.get("filterReset")!.dispatch("click")
    byId.get("dayPrev")!.dispatch("click")
    expect(byId.get("filterDateTo")!.value).toBe(yesterday)
    byId.get("filterDateFrom")!.value = twoDaysAgo
    byId.get("filterDateFrom")!.dispatch("change")
    byId.get("btnRefresh")!.dispatch("click")
    await Bun.sleep(10)
    expect(byId.get("filterDateFrom")!.value).toBe(twoDaysAgo)
    expect(byId.get("filterDateTo")!.value).toBe(yesterday)
  })

  test("skips rebuilding unchanged selects, preserves pinned-at-max date, expanded rows, model/producer filters, delta merge, and in-place charts", async () => {
    const initial = [
      JSON.parse(rec({ messageKey: "m1", rootSessionId: "ses_1", modelId: "m1", producer: "opencode/1", created: "2026-01-01T10:00:00.000+08:00" })),
      JSON.parse(rec({ messageKey: "m2", rootSessionId: "ses_1", modelId: "m2", producer: "acp/1", created: "2026-01-02T10:00:00.000+08:00" })),
    ]
    const html = genHTML(initial, DEFAULT_COST, { live: true, initialEtag: '"v1"', initialCursor: "1:2" })
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
    expect(scriptMatch).toBeTruthy()

    const { document, byId } = makeFakeDom({ withCanvas: true })
    const calls: Array<{ url: string; ifNoneMatch: string | null }> = []
    let nextResponses: Array<{ status: number; etag?: string; body?: unknown }> = [
      // Poll 1: delta with a new record for same session/model/producer on a new day 2026-01-03
      {
        status: 200,
        etag: '"v2"',
        body: {
          mode: "delta",
          cursor: "1:3",
          records: [
            JSON.parse(rec({ messageKey: "m3", rootSessionId: "ses_1", modelId: "m2", producer: "acp/1", created: "2026-01-03T10:00:00.000+08:00" })),
          ],
          cost: DEFAULT_COST,
          updatedAt: "2026-01-03T10:00:05.000Z",
        },
      },
      // Poll 2: delta updating m2 in-place
      {
        status: 200,
        etag: '"v3"',
        body: {
          mode: "delta",
          cursor: "1:4",
          records: [
            JSON.parse(rec({ messageKey: "m2", rootSessionId: "ses_1", modelId: "m2", producer: "acp/1", input: 999, created: "2026-01-02T10:00:00.000+08:00" })),
          ],
          cost: DEFAULT_COST,
          updatedAt: "2026-01-03T10:00:10.000Z",
        },
      },
    ]

    const fakeFetch = async (url: string, init?: { headers?: Record<string, string> }) => {
      calls.push({ url, ifNoneMatch: init?.headers?.["If-None-Match"] ?? null })
      const next = nextResponses.shift()!
      return {
        ok: next.status >= 200 && next.status < 300,
        status: next.status,
        headers: { get: (k: string) => (k.toLowerCase() === "etag" ? (next.etag ?? null) : null) },
        json: async () => next.body,
      }
    }

    let chartCreates = 0
    let chartDestroys = 0
    let chartUpdates = 0
    class FakeChart {
      data: unknown
      options: unknown
      constructor(_ctx: unknown, cfg: { data: unknown; options: unknown }) {
        chartCreates++
        this.data = cfg.data
        this.options = cfg.options
      }
      update() {
        chartUpdates++
      }
      destroy() {
        chartDestroys++
      }
    }

    const runner = new Function("document", "fetch", "Chart", "setInterval", "clearInterval", "setTimeout", "clearTimeout", scriptMatch![1])
    runner(document, fakeFetch, FakeChart, () => 1, () => {}, () => 1, () => {})

    // Initial charts created once (3 charts)
    expect(chartCreates).toBe(3)
    expect(chartDestroys).toBe(0)

    const selSession = byId.get("filterSession")!
    const selModel = byId.get("filterModel")!
    const selProducer = byId.get("filterProducer")!
    const clearsAfterInit = selSession.options.clearCount
    expect(clearsAfterInit).toBe(1)

    // User pins model & producer filters, and deliberately pins filterDateTo at current max (2026-01-02)
    selModel.value = "m2"
    selProducer.value = "acp/1"
    byId.get("filterDateTo")!.value = "2026-01-02"
    byId.get("filterDateTo")!.dispatch("change")

    // Simulate expanding row m2 via detailBody click
    const detailBody = byId.get("detailBody")!
    const dpRow = {
      dataset: { key: "m2" },
      classList: { contains: (c: string) => c === "dp" },
      nextElementSibling: {
        classList: {
          contains: (c: string) => c === "dr",
          toggle: () => true,
        },
      },
      querySelector: () => ({ innerHTML: "" }),
    }
    detailBody.dispatch("click", { target: { closest: (s: string) => (s === ".dp" ? dpRow : null) } })

    // Trigger refresh #1 (uses INITIAL_ETAG + INITIAL_CURSOR)
    byId.get("btnRefresh")!.dispatch("click")
    await Bun.sleep(10)

    expect(calls[0]).toEqual({ url: "/api/data?since=1%3A2", ifNoneMatch: '"v1"' })
    // Option lists unchanged -> rebuildSelect did NOT clear <select> options!
    expect(selSession.options.clearCount).toBe(clearsAfterInit)
    expect(selModel.options.clearCount).toBe(clearsAfterInit)
    expect(selProducer.options.clearCount).toBe(clearsAfterInit)
    // User-selected filters and user-pinned-at-max dateTo preserved!
    expect(selModel.value).toBe("m2")
    expect(selProducer.value).toBe("acp/1")
    expect(byId.get("filterDateTo")!.value).toBe("2026-01-02")
    // Charts updated in place without destroy/recreate
    expect(chartCreates).toBe(3)
    expect(chartDestroys).toBe(0)
    expect(chartUpdates).toBeGreaterThan(0)

    // Trigger refresh #2 (updates m2 input=999; expanded row class "dr open" stays open!)
    byId.get("btnRefresh")!.dispatch("click")
    await Bun.sleep(10)
    expect(calls[1]).toEqual({ url: "/api/data?since=1%3A3", ifNoneMatch: '"v2"' })
    expect(detailBody.innerHTML).toContain('class="dr open" data-key="m2"')
    expect(detailBody.innerHTML).toContain("999")
    expect(detailBody.innerHTML).not.toContain("m3") // excluded by filterDateTo=2026-01-02

    // Reset unpins dateTo and reveals 2026-01-03
    byId.get("filterReset")!.dispatch("click")
    expect(byId.get("filterDateTo")!.value).toBe("2026-01-03")
    expect(detailBody.innerHTML).toContain("m3")
  })

  test("non-matching delta keeps #subtitle showing filtered counts rather than RAW_DATA totals", async () => {
    const initial = [
      JSON.parse(rec({ messageKey: "m1", rootSessionId: "ses_1", modelId: "m1", created: "2026-01-01T10:00:00.000+08:00" })),
    ]
    const html = genHTML(initial, DEFAULT_COST, { live: true, initialEtag: '"v1"', initialCursor: "1:1" })
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
    expect(scriptMatch).toBeTruthy()

    const { document, byId } = makeFakeDom()
    const fakeFetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: (k: string) => (k.toLowerCase() === "etag" ? '"v2"' : null) },
      json: async () => ({
        mode: "delta",
        cursor: "1:2",
        records: [
          JSON.parse(rec({ messageKey: "m2", rootSessionId: "ses_2", modelId: "m2", created: "2026-01-02T10:00:00.000+08:00" })),
        ],
        cost: DEFAULT_COST,
        updatedAt: "2026-01-02T10:00:05.000Z",
      }),
    })

    const runner = new Function("document", "fetch", "setInterval", "clearInterval", "setTimeout", "clearTimeout", scriptMatch![1])
    runner(document, fakeFetch, () => 1, () => {}, () => 1, () => {})

    byId.get("filterSession")!.value = "ses_1"
    byId.get("filterSession")!.dispatch("change")
    expect(byId.get("subtitle")!.textContent).toBe("1 records (filtered), 1 sessions, m1")

    byId.get("btnRefresh")!.dispatch("click")
    await Bun.sleep(10)
    expect(byId.get("subtitle")!.textContent).toBe("1 records (filtered), 1 sessions, m1")
  })

  test("Auto interval selector registers/clears timers, guards overlapping fetches, and handles mode: full reset to empty", async () => {
    const initial = [
      JSON.parse(rec({ messageKey: "m1", rootSessionId: "ses_1", modelId: "m1", created: "2026-01-01T10:00:00.000+08:00" })),
    ]
    const html = genHTML(initial, DEFAULT_COST, { live: true, initialEtag: '"v1"', initialCursor: "1:1" })
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
    expect(scriptMatch).toBeTruthy()

    const { document, byId } = makeFakeDom()
    const intervals = new Map<number, { fn: () => void; ms: number }>()
    const cleared: number[] = []
    let nextTimerId = 1
    const fakeSetInterval = (fn: () => void, ms: number) => {
      const id = nextTimerId++
      intervals.set(id, { fn, ms })
      return id
    }
    const fakeClearInterval = (id: number) => {
      cleared.push(id)
      intervals.delete(id)
    }

    let resolvePending!: (val: unknown) => void
    let fetchCount = 0
    const queued: Array<() => Promise<unknown>> = [
      () => new Promise((r) => { resolvePending = r }),
      async () => ({
        ok: true,
        status: 200,
        headers: { get: (k: string) => (k.toLowerCase() === "etag" ? '"v2"' : null) },
        json: async () => ({
          mode: "full",
          cursor: "2:0",
          records: [],
          cost: DEFAULT_COST,
          updatedAt: "2026-01-02T10:00:00.000Z",
        }),
      }),
    ]
    const fakeFetch = () => {
      fetchCount++
      return queued.shift()!()
    }

    const runner = new Function("document", "fetch", "setInterval", "clearInterval", "setTimeout", "clearTimeout", scriptMatch![1])
    runner(document, fakeFetch, fakeSetInterval, fakeClearInterval, () => 1, () => {})

    const selAuto = byId.get("autoRefresh")!
    selAuto.value = "5000"
    selAuto.dispatch("change")
    expect(intervals.size).toBe(1)
    const firstTimer = intervals.get(1)!
    expect(firstTimer.ms).toBe(5000)

    // First auto tick starts a fetch; overlapping manual/auto tick is dropped while liveInFlight is true
    firstTimer.fn()
    firstTimer.fn()
    byId.get("btnRefresh")!.dispatch("click")
    expect(fetchCount).toBe(1)
    expect(byId.get("btnRefresh")!.disabled).toBe(true)

    resolvePending({
      ok: true,
      status: 200,
      headers: { get: (k: string) => (k.toLowerCase() === "etag" ? '"v1b"' : null) },
      json: async () => ({
        mode: "delta",
        cursor: "1:2",
        records: [JSON.parse(rec({ messageKey: "m2", created: "2026-01-02T10:00:00.000+08:00" }))],
        cost: DEFAULT_COST,
        updatedAt: "2026-01-02T09:59:00.000Z",
      }),
    })
    await Bun.sleep(10)
    expect(byId.get("btnRefresh")!.disabled).toBe(false)
    expect(byId.get("detailBody")!.innerHTML).toContain("m2")
    expect(byId.get("filterDateFrom")!.value).toBe("2026-01-01")
    expect(byId.get("filterDateTo")!.value).toBe("2026-01-02")

    // Switch interval 5000 -> 15000 clears old timer, and polling mode: full -> [] resets unpinned dates
    selAuto.value = "15000"
    selAuto.dispatch("change")
    expect(cleared).toEqual([1])
    expect(intervals.get(2)?.ms).toBe(15000)

    intervals.get(2)!.fn()
    await Bun.sleep(10)
    expect(fetchCount).toBe(2)
    expect(byId.get("filterDateFrom")!.value).toBe("")
    expect(byId.get("filterDateTo")!.value).toBe("")
    expect(byId.get("subtitle")!.textContent).toBe("0 records — waiting for timeline logs...")

    // Switch back to Off (0) clears interval without starting a new one
    selAuto.value = "0"
    selAuto.dispatch("change")
    expect(cleared).toEqual([1, 2])
    expect(intervals.size).toBe(0)
  })

  test("downsamples charts to at most 500 points on large histories while preserving 1:1 points when filtered", async () => {
    const initial: unknown[] = []
    for (let i = 0; i < 1197; i++) {
      const mm = String(Math.floor(i / 60)).padStart(2, "0")
      const ss = String(i % 60).padStart(2, "0")
      initial.push(
        JSON.parse(
          rec({
            messageKey: `big_${i}`,
            rootSessionId: "ses_big",
            input: 10,
            output: 5,
            cacheRead: 80,
            cacheWrite: 5,
            hitPercent: 80,
            cost: 0.01,
            durationMs: 1000,
            created: `2026-01-01T10:${mm}:${ss}.000+08:00`,
          }),
        ),
      )
    }
    for (let i = 0; i < 3; i++) {
      initial.push(
        JSON.parse(
          rec({
            messageKey: `small_${i}`,
            rootSessionId: "ses_small",
            input: 20,
            output: 10,
            cacheRead: 70,
            cacheWrite: 0,
            hitPercent: 70,
            cost: 0.02,
            durationMs: 500,
            created: `2026-01-01T11:00:0${i}.000+08:00`,
          }),
        ),
      )
    }

    const html = genHTML(initial as never, DEFAULT_COST, { live: true, initialEtag: '"v1"', initialCursor: "inst1:1:0" })
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
    expect(scriptMatch).toBeTruthy()

    const { document, byId } = makeFakeDom({ withCanvas: true })
    const charts: Array<{ data: { labels: string[]; datasets: Array<{ data: Array<number | null> }> } }> = []
    class FakeChart {
      data: { labels: string[]; datasets: Array<{ data: Array<number | null> }> }
      options: unknown
      constructor(_ctx: unknown, cfg: { data: { labels: string[]; datasets: Array<{ data: Array<number | null> }> }; options: unknown }) {
        this.data = cfg.data
        this.options = cfg.options
        charts.push(this)
      }
      update() {}
      destroy() {}
    }

    const fakeFetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: (k: string) => (k.toLowerCase() === "etag" ? '"v2"' : null) },
      json: async () => ({
        mode: "delta",
        cursor: "inst1:1:1",
        records: [
          JSON.parse(
            rec({
              messageKey: "big_delta",
              rootSessionId: "ses_big",
              input: 100,
              output: 50,
              cacheRead: 200,
              cacheWrite: 25,
              hitPercent: 60,
              cost: 0.05,
              durationMs: 1000,
              created: "2026-01-01T12:00:00.000+08:00",
            }),
          ),
        ],
        cost: DEFAULT_COST,
        updatedAt: "2026-01-01T12:00:05.000Z",
      }),
    })

    const runner = new Function("document", "fetch", "Chart", "setInterval", "clearInterval", "setTimeout", "clearTimeout", scriptMatch![1])
    runner(document, fakeFetch, FakeChart, () => 1, () => {}, () => 1, () => {})

    expect(charts).toHaveLength(3)
    const [tokChart, hitCostChart, durChart] = charts
    expect(tokChart.data.labels.length).toBeLessThanOrEqual(500)
    expect(hitCostChart.data.labels.length).toBe(tokChart.data.labels.length)
    expect(durChart.data.labels.length).toBe(tokChart.data.labels.length)

    // Per-call bucket averages keep scale consistent (no 2x sawtooth across unequal-count buckets)
    expect(Math.min(...tokChart.data.datasets[0].data.map((v) => v ?? 0))).toBeGreaterThanOrEqual(10)
    expect(Math.max(...tokChart.data.datasets[0].data.map((v) => v ?? 0))).toBeLessThanOrEqual(20)
    expect(Math.max(...hitCostChart.data.datasets[1].data.map((v) => v ?? 0))).toBeCloseTo(0.02 * DEFAULT_COST.rate, 5)
    expect(Math.max(...durChart.data.datasets[0].data.map((v) => v ?? 0))).toBeLessThanOrEqual(1000)

    // Matching live delta stays capped at <= 500 points while reflecting the new record in the tail bucket
    byId.get("btnRefresh")!.dispatch("click")
    await Bun.sleep(10)
    expect(tokChart.data.labels.length).toBeLessThanOrEqual(500)
    expect(tokChart.data.datasets[0].data[tokChart.data.datasets[0].data.length - 1]).toBeGreaterThan(20)

    // Filtering down to ses_small (3 calls) switches cleanly back to 1:1 per-call points
    byId.get("filterSession")!.value = "ses_small"
    byId.get("filterSession")!.dispatch("change")
    expect(tokChart.data.labels).toHaveLength(3)
    expect(durChart.data.datasets[0].data).toEqual([500, 500, 500])

    // Explicit 750-record non-multiple check: unequal bucket sizes (1 vs 2) produce zero sawtooth
    const uniform750 = Array.from({ length: 750 }, (_, i) =>
      JSON.parse(
        rec({
          messageKey: `u_${i}`,
          input: 100,
          cost: 0.01,
          created: `2026-01-01T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000+08:00`,
        }),
      ),
    )
    const html750 = genHTML(uniform750 as never, DEFAULT_COST, { live: false })
    const script750 = html750.match(/<script>([\s\S]*?)<\/script>/)![1]
    const dom750 = makeFakeDom({ withCanvas: true })
    const charts750: Array<{ data: { labels: string[]; datasets: Array<{ data: Array<number | null> }> } }> = []
    class FakeChart750 {
      data: { labels: string[]; datasets: Array<{ data: Array<number | null> }> }
      constructor(_ctx: unknown, cfg: { data: { labels: string[]; datasets: Array<{ data: Array<number | null> }> } }) {
        this.data = cfg.data
        charts750.push(this)
      }
      update() {}
    }
    new Function("document", "fetch", "Chart", "setInterval", "clearInterval", "setTimeout", "clearTimeout", script750)(
      dom750.document,
      fakeFetch,
      FakeChart750,
      () => 1,
      () => {},
      () => 1,
      () => {},
    )
    expect(charts750[0].data.labels).toHaveLength(500)
    expect(new Set(charts750[0].data.datasets[0].data)).toEqual(new Set([100]))
    expect(new Set(charts750[1].data.datasets[1].data.map((v) => Number((v ?? 0).toFixed(6))))).toEqual(
      new Set([Number((0.01 * DEFAULT_COST.rate).toFixed(6))]),
    )
  })

  test("day stepper caps historical static exports at fullMaxDate and jumps single-day df===dt<minDay to minDay", () => {
    const pastRows = [
      JSON.parse(rec({ messageKey: "p1", created: "2026-01-01T10:00:00.000+00:00" })),
      JSON.parse(rec({ messageKey: "p5", created: "2026-01-05T10:00:00.000+00:00" })),
    ]
    const pastById = runDashboard(genHTML(pastRows, DEFAULT_COST))
    // On All (dt === fullMaxDate === 2026-01-05) in static mode, > must stay disabled
    expect(pastById.get("dayNext")!.disabled).toBe(true)
    expect(pastById.get("dayNext")!.title).toBe("Already at latest day")

    // Stepping < to 2026-01-05 keeps > disabled
    pastById.get("dayPrev")!.dispatch("click")
    expect(pastById.get("filterDateFrom")!.value).toBe("2026-01-05")
    expect(pastById.get("dayNext")!.disabled).toBe(true)

    // Single-day mode below minDay jumps > straight to minDay
    pastById.get("filterDateFrom")!.value = "2025-12-08"
    pastById.get("filterDateTo")!.value = "2025-12-08"
    pastById.get("filterDateTo")!.dispatch("change")
    expect(pastById.get("dayPrev")!.disabled).toBe(true)
    expect(pastById.get("dayNext")!.disabled).toBe(false)
    expect(pastById.get("dayNext")!.title).toBe("Next day (2026-01-01)")
    pastById.get("dayNext")!.dispatch("click")
    expect(pastById.get("filterDateFrom")!.value).toBe("2026-01-01")
    expect(pastById.get("filterDateTo")!.value).toBe("2026-01-01")

    // Single-day mode above maxDay clamps < to maxDay and disables >
    pastById.get("filterDateFrom")!.value = "2026-01-10"
    pastById.get("filterDateTo")!.value = "2026-01-10"
    pastById.get("filterDateTo")!.dispatch("change")
    expect(pastById.get("dayNext")!.disabled).toBe(true)
    expect(pastById.get("dayPrev")!.title).toBe("Previous day (2026-01-05)")
    pastById.get("dayPrev")!.dispatch("click")
    expect(pastById.get("filterDateFrom")!.value).toBe("2026-01-05")
    expect(pastById.get("filterDateTo")!.value).toBe("2026-01-05")

    // Live mode also jumps single-day df === dt < minDay straight to minDay
    const liveRows = [
      JSON.parse(rec({ messageKey: "l1", created: "2026-12-25T10:00:00.000+00:00" })),
      JSON.parse(rec({ messageKey: "l2", created: "2026-12-26T10:00:00.000+00:00" })),
    ]
    const liveById = runDashboard(genHTML(liveRows, DEFAULT_COST, { live: true }))
    liveById.get("filterDateFrom")!.value = "2026-12-08"
    liveById.get("filterDateTo")!.value = "2026-12-08"
    liveById.get("filterDateTo")!.dispatch("change")
    expect(liveById.get("dayNext")!.title).toBe("Next day (2026-12-25)")
  })

  test("heatmap ignores malformed created dates without NaN cells or Object.prototype pollution", () => {
    const valid = JSON.parse(rec({ messageKey: "ok", created: "2026-12-01T10:00:00.000+00:00", input: 100 }))
    const badZ = JSON.parse(rec({ messageKey: "badz", created: "zzzz", input: 50 }))
    const badProto = JSON.parse(rec({ messageKey: "badp", created: "__proto__", input: 50 }))
    const badOnly = [badZ, badProto]

    const protoBefore = Object.keys(Object.prototype)
    try {
      const badById = runDashboard(genHTML(badOnly, DEFAULT_COST))
      expect(badById.get("heatmapGrid")!.innerHTML).not.toContain("NaN-NaN-NaN")
      expect(badById.get("heatmapMeta")!.textContent).toContain("0 active days")
      expect(Object.prototype.hasOwnProperty.call(Object.prototype, "calls")).toBe(false)
      expect(Object.prototype.hasOwnProperty.call(Object.prototype, "tokens")).toBe(false)
      expect(Object.keys(Object.prototype)).toEqual(protoBefore)

      const badGarbage = JSON.parse(rec({ messageKey: "badg", created: "2026-01-01garbage", input: 50 }))
      const mixedById = runDashboard(genHTML([badZ, badProto, badGarbage, valid], DEFAULT_COST))
      expect(mixedById.get("heatmapGrid")!.innerHTML).not.toContain("NaN-NaN-NaN")
      expect(mixedById.get("heatmapGrid")!.innerHTML).toContain('data-date="2026-12-01" data-level="4"')
      expect(mixedById.get("heatmapGrid")!.innerHTML).toContain('data-date="2026-01-01" data-level="0"')
      expect(mixedById.get("heatmapMeta")!.textContent).toContain("1 active day")
      expect(mixedById.get("filterDateFrom")!.value).toBe("2026-12-01")
      expect(mixedById.get("filterDateTo")!.value).toBe("2026-12-01")
      // getFilteredData also excludes malformed rows when a date filter is active
      expect(mixedById.get("detailBody")!.innerHTML).toContain("ok")
      expect(mixedById.get("detailBody")!.innerHTML).not.toContain("badz")
      expect(mixedById.get("detailBody")!.innerHTML).not.toContain("badp")
      expect(mixedById.get("detailBody")!.innerHTML).not.toContain("badg")
      expect(Object.keys(Object.prototype)).toEqual(protoBefore)

      // Static export heatmap anchors to fullMaxDate with no trailing empty days beyond data
      const lastCellMatches = [...mixedById.get("heatmapGrid")!.innerHTML.matchAll(/data-date="(\d{4}-\d{2}-\d{2})"/g)]
      expect(lastCellMatches[lastCellMatches.length - 1]?.[1]).toBe("2026-12-01")
    } finally {
      for (const k of ["calls", "tokens", "cost", "hitSum", "hitCount"]) {
        if (Object.prototype.hasOwnProperty.call(Object.prototype, k)) {
          delete (Object.prototype as Record<string, unknown>)[k]
        }
      }
    }
  })

  test("render-dashboard-screenshot is timezone-independent and emits static HTML without wall-clock timestamp", async () => {
    const checkCounts = (tz: string) => {
      const res = Bun.spawnSync(
        [
          "bun",
          "-e",
          'import { buildDemoRecords } from "./scripts/render-dashboard-screenshot.ts"; const r = buildDemoRecords("2026-12-02"); const days = new Set(r.map(x => x.created.slice(0,10))); console.log(JSON.stringify({ records: r.length, days: days.size }));',
        ],
        { env: { ...process.env, TZ: tz }, stdout: "pipe", stderr: "pipe" },
      )
      expect(res.exitCode).toBe(0)
      return JSON.parse(res.stdout.toString()) as { records: number; days: number }
    }
    expect(checkCounts("UTC")).toEqual({ records: 530, days: 188 })
    expect(checkCounts("America/Los_Angeles")).toEqual({ records: 530, days: 188 })

    const dir = await tempDir()
    const htmlOut = join(dir, "demo.html")
    const shotRes = Bun.spawnSync(
      ["bun", "scripts/render-dashboard-screenshot.ts", "--end-date", "2026-12-02", "--html-only", htmlOut],
      { stdout: "pipe", stderr: "pipe" },
    )
    expect(shotRes.exitCode).toBe(0)
    const html = await Bun.file(htmlOut).text()
    expect(html).toContain("var LIVE_MODE = false")
    expect(html).not.toContain('id="liveStatus"')
  })

  test("live refresh does not poison ETag on json() failure and recovers from synchronous fetch() throw", async () => {
    const rec1 = JSON.parse(rec({ messageKey: "s1:m1", modelId: "claude", created: "2026-12-01T10:00:00.000+00:00" }))
    const rec2 = JSON.parse(rec({ messageKey: "s1:m2", modelId: "claude", created: "2026-12-01T10:05:00.000+00:00" }))
    const sentEtags: Array<string | undefined> = []
    let call = 0
    const byId = runDashboard(
      genHTML([rec1], DEFAULT_COST, { live: true, initialEtag: '"v1"', initialCursor: "inst:1:1" }),
      (_url, init) => {
        call++
        sentEtags.push(init?.headers?.["If-None-Match"])
        if (call === 1) {
          return Promise.resolve({
            ok: true,
            status: 200,
            headers: { get: (k: string) => (k.toLowerCase() === "etag" ? '"v2"' : null) },
            json: () => Promise.reject(new SyntaxError("truncated JSON")),
          })
        }
        if (call === 2) {
          throw new TypeError("sync fetch failure")
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: (k: string) => (k.toLowerCase() === "etag" ? '"v2"' : null) },
          json: () => Promise.resolve({ mode: "delta", cursor: "inst:1:2", updatedAt: "2026-12-01T10:05:01Z", records: [rec2] }),
        })
      },
    )

    // 1. res.json() rejects -> Refresh failed, ETag must stay "v1"
    byId.get("btnRefresh")!.dispatch("click")
    await Bun.sleep(10)
    expect(byId.get("liveStatus")!.textContent).toBe("Refresh failed")
    expect(byId.get("btnRefresh")!.disabled).toBe(false)

    // 2. sync throw from fetch() -> must not wedge liveInFlight or btnRefresh
    byId.get("btnRefresh")!.dispatch("click")
    await Bun.sleep(10)
    expect(byId.get("liveStatus")!.textContent).toBe("Refresh failed")
    expect(byId.get("btnRefresh")!.disabled).toBe(false)

    // 3. recovery refresh must still send original "v1" and apply rec2
    byId.get("btnRefresh")!.dispatch("click")
    await Bun.sleep(10)
    expect(sentEtags).toEqual(['"v1"', '"v1"', '"v1"'])
    expect(byId.get("liveStatus")!.textContent).toContain("Last updated:")
    expect(byId.get("subtitle")!.textContent).toContain("2 records (filtered)")
  })

  test("live mode: full reset to empty under Today/Last N clears day nav, and empty->non-empty delta refreshes heatmap & filter badge", async () => {
    const rec1 = JSON.parse(rec({ messageKey: "s1:m1", scope: "main", created: "2026-12-01T10:00:00.000+00:00" }))
    const rec2 = JSON.parse(rec({ messageKey: "s1:m2", scope: "main", created: "2026-12-02T10:00:00.000+00:00" }))

    // Case A: non-empty -> full empty reset while Today is active must disable both day steppers
    const emptyById = runDashboard(
      genHTML([rec1, rec2], DEFAULT_COST, { live: true, initialEtag: '"v1"', initialCursor: "inst:1:2" }),
      async () => ({
        ok: true,
        status: 200,
        headers: { get: () => '"v2"' },
        json: async () => ({ mode: "full", cursor: "inst:2:0", records: [] }),
      }),
    )
    emptyById.get("presetToday")!.dispatch("click")
    emptyById.get("btnRefresh")!.dispatch("click")
    await Bun.sleep(10)
    expect(emptyById.get("dayPrev")!.disabled).toBe(true)
    expect(emptyById.get("dayNext")!.disabled).toBe(true)

    // Case B: empty -> delta with non-matching facet filter must still un-disable heatmap & update Reset badge
    const deltaById = runDashboard(
      genHTML([], DEFAULT_COST, { live: true, initialEtag: '"v0"', initialCursor: "inst:1:0" }),
      async () => ({
        ok: true,
        status: 200,
        headers: { get: () => '"v1"' },
        json: async () => ({ mode: "delta", cursor: "inst:1:1", records: [rec1] }),
      }),
    )
    deltaById.get("filterScope")!.value = "child"
    deltaById.get("filterScope")!.dispatch("change")
    deltaById.get("presetToday")!.dispatch("click")
    expect(deltaById.get("filterReset")!.textContent).toBe("Reset (1)")
    expect(deltaById.get("heatmapGrid")!.innerHTML).toContain("disabled")

    deltaById.get("btnRefresh")!.dispatch("click")
    await Bun.sleep(10)
    expect(deltaById.get("heatmapGrid")!.innerHTML).not.toContain("disabled")
    expect(deltaById.get("filterReset")!.textContent).toBe("Reset (2)")

    // Case C: malformed-date-only full reset clears stale date inputs so later valid delta isn't hidden
    const badRec = JSON.parse(rec({ messageKey: "s1:bad", created: "not-a-date" }))
    const laterRec = JSON.parse(rec({ messageKey: "s1:m5", scope: "main", created: "2026-12-05T10:00:00.000+00:00" }))
    let malCall = 0
    const malById = runDashboard(
      genHTML([rec1, rec2], DEFAULT_COST, { live: true, initialEtag: '"v1"', initialCursor: "inst:1:2" }),
      async () => {
        malCall++
        return {
          ok: true,
          status: 200,
          headers: { get: () => `"v${malCall + 1}"` },
          json: async () =>
            malCall === 1
              ? { mode: "full", cursor: "inst:2:1", records: [badRec] }
              : { mode: "delta", cursor: "inst:2:2", records: [laterRec] },
        }
      },
    )
    malById.get("btnRefresh")!.dispatch("click")
    await Bun.sleep(10)
    expect(malById.get("filterDateFrom")!.value).toBe("")
    expect(malById.get("filterDateTo")!.value).toBe("")
    malById.get("btnRefresh")!.dispatch("click")
    await Bun.sleep(10)
    expect(malById.get("filterDateFrom")!.value).toBe("2026-12-05")
    expect(malById.get("subtitle")!.textContent).toContain("1 records (filtered)")

    // Case D: Last N with empty #filterLastDays + empty full reset still disables day steppers
    const lastNById = runDashboard(
      genHTML([rec1, rec2], DEFAULT_COST, { live: true, initialEtag: '"v1"', initialCursor: "inst:1:2" }),
      async () => ({
        ok: true,
        status: 200,
        headers: { get: () => '"v2"' },
        json: async () => ({ mode: "full", cursor: "inst:2:0", records: [] }),
      }),
    )
    lastNById.get("presetLastN")!.dispatch("click")
    lastNById.get("filterLastDays")!.value = ""
    lastNById.get("btnRefresh")!.dispatch("click")
    await Bun.sleep(10)
    expect(lastNById.get("dayPrev")!.disabled).toBe(true)
    expect(lastNById.get("dayNext")!.disabled).toBe(true)

    // Case E: non-matching delta expanding fullMaxDate under custom preset updates #filterReset badge
    const customById = runDashboard(
      genHTML([rec1], DEFAULT_COST, { live: true, initialEtag: '"v1"', initialCursor: "inst:1:1" }),
      async () => ({
        ok: true,
        status: 200,
        headers: { get: () => '"v2"' },
        json: async () => ({ mode: "delta", cursor: "inst:1:2", records: [laterRec] }),
      }),
    )
    customById.get("filterScope")!.value = "child"
    customById.get("filterScope")!.dispatch("change")
    customById.get("filterDateTo")!.value = "2026-12-01"
    customById.get("filterDateTo")!.dispatch("change")
    expect(customById.get("filterReset")!.textContent).toBe("Reset (1)")
    customById.get("btnRefresh")!.dispatch("click")
    await Bun.sleep(10)
    expect(customById.get("filterReset")!.textContent).toBe("Reset (2)")
  })
})
