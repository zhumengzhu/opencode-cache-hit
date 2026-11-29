import { afterAll, describe, expect, test } from "bun:test"
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createDashboardFetch, genHTML, parseArgs } from "../scripts/timeline-dashboard.ts"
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

  test("returns 404 for unknown routes", async () => {
    const dir = await tempDir()
    const handler = createDashboardFetch({ patterns: [join(dir, "*.jsonl")] })
    const res = await handler(new Request("http://127.0.0.1:8787/nope"))
    expect(res.status).toBe(404)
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
type FakeEl = {
  id: string
  value: string
  checked: boolean
  disabled: boolean
  textContent: string
  innerHTML: string
  style: Record<string, string>
  dataset: Record<string, string>
  children: FakeOpt[]
  options: FakeOpt[]
  appendChild: (child: FakeOpt) => FakeOpt
  addEventListener: (type: string, fn: (e?: unknown) => void) => void
  dispatch: (type: string) => void
  getContext: () => null
}

function makeFakeDom() {
  const byId = new Map<string, FakeEl>()
  const makeEl = (id: string, initialValue = ""): FakeEl => {
    const listeners = new Map<string, Array<(e?: unknown) => void>>()
    const children: FakeOpt[] = []
    const el: FakeEl = {
      id,
      value: initialValue,
      checked: true,
      disabled: false,
      textContent: "",
      innerHTML: "",
      style: {},
      dataset: {},
      children,
      options: children,
      appendChild(child: FakeOpt) {
        children.push(child)
        return child
      },
      addEventListener(type: string, fn: (e?: unknown) => void) {
        const list = listeners.get(type) ?? []
        list.push(fn)
        listeners.set(type, list)
      },
      dispatch(type: string) {
        for (const fn of listeners.get(type) ?? []) fn({ target: el })
      },
      getContext() {
        return null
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
    const el = makeEl(id, "all")
    el.appendChild({ value: "all", textContent: "All" })
  }
  makeEl("pageSize", "50")
  makeEl("autoRefresh", "0")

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
})
