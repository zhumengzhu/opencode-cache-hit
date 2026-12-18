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
    expect(initialCursor).toMatch(/^\d+:\d+$/)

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
  textContent: string
  innerHTML: string
  style: Record<string, string>
  dataset: Record<string, string>
  attrs: Record<string, string>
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
  const selectIds = new Set(["filterSession", "filterScope", "filterProducer", "filterModel", "pageSize", "autoRefresh"])
  const makeEl = (id: string, initialValue = ""): FakeEl => {
    const listeners = new Map<string, Array<(e?: unknown) => void>>()
    const children: FakeOpt[] = []
    const attrs: Record<string, string> = {}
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
      textContent: "",
      innerHTML: "",
      style: {},
      dataset: {},
      attrs,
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
    "thSessionCost",
    "sessionBody",
    "detailBody",
    "chartTokens",
    "chartHitCost",
    "chartDuration",
    "filterDateFrom",
    "filterDateTo",
    "filterSearch",
    "filterReset",
    "toggleStack",
    "btnRefresh",
    "liveStatus",
  ]) {
    makeEl(id)
  }
  for (const id of ["filterSession", "filterScope", "filterProducer", "filterModel"]) {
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

describe("genHTML (static vs live refresh behavior)", () => {
  test("static HTML omits live toolbar and sets LIVE_MODE = false", () => {
    const html = genHTML([JSON.parse(rec())], DEFAULT_COST)
    expect(html).toContain("var LIVE_MODE = false")
    expect(html).not.toContain('id="liveBar"')
    expect(html).not.toContain('id="btnRefresh"')
    expect(html).not.toContain('id="autoRefresh"')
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
})
