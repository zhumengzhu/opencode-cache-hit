import { afterAll, describe, expect, test } from "bun:test"
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { genHTML } from "../scripts/timeline-dashboard.ts"
import { createDashboardFetch } from "../scripts/timeline-dashboard/serve.ts"
import { normalizeCostDisplay, normalizeCostDisplayEmbed } from "../src/format-cost.ts"
import type { LlmCallRecord } from "../src/timeline/types.ts"

const dirs: string[] = []

afterAll(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })))
})

function buildLargeDataset(count: number): LlmCallRecord[] {
  const models = ["claude-sonnet-4-5", "deepseek-v3.2", "gpt-5.2-codex", "gemini-2.5-pro"]
  const providers = ["anthropic", "deepseek", "openai", "acp"]
  const out: LlmCallRecord[] = new Array(count)
  const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0)
  for (let i = 0; i < count; i++) {
    const dayOffset = i % 180
    const ts = new Date(baseMs + dayOffset * 86_400_000 + (i % 86_400) * 1000).toISOString()
    const sesNum = i % 200
    const mIdx = i % 4
    out[i] = {
      schema: 1,
      producer: "opencode/1.18.0",
      recordedAt: ts,
      sessionId: `ses_${sesNum}`,
      rootSessionId: `ses_${sesNum}`,
      scope: "main",
      messageKey: `ses_${sesNum}:msg_${i}`,
      providerId: providers[mIdx]!,
      modelId: models[mIdx]!,
      created: ts,
      completedAt: ts,
      durationMs: 500 + (i % 3000),
      isComplete: true,
      input: 1000 + (i % 5000),
      output: 200 + (i % 800),
      reasoning: i % 5 === 0 ? 150 : 0,
      cacheRead: 8000 + (i % 4000),
      cacheWrite: 0,
      cost: 0.012,
      hitPercent: 85.0,
      skippedForHit: false,
      skippedForMetrics: false,
    }
  }
  return out
}

function makePerfDom() {
  const byId = new Map<string, Record<string, unknown>>()
  const listeners = new Map<string, Array<() => unknown>>()
  const makeEl = (id: string) => {
    const isSelectAll =
      id === "filterSession" ||
      id === "filterScope" ||
      id === "filterProducer" ||
      id === "filterProvider" ||
      id === "filterModel"
    const el: Record<string, unknown> = {
      id,
      value: isSelectAll ? "all" : "",
      textContent: "",
      innerHTML: "",
      disabled: false,
      title: "",
      options: [] as Array<{ value: string; textContent: string }>,
      children: [] as unknown[],
      classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
      style: {},
      dataset: {},
      setAttribute() {},
      addEventListener(event: string, fn: () => unknown) {
        const key = `${id}:${event}`
        const list = listeners.get(key) ?? []
        list.push(fn)
        listeners.set(key, list)
      },
      querySelectorAll: () => [],
      querySelector: () => null,
      appendChild(child: { value?: string; textContent?: string }) {
        ;(el.children as unknown[]).push(child)
        if (child && typeof child.value === "string") {
          ;(el.options as Array<{ value: string; textContent: string }>).push({
            value: child.value,
            textContent: child.textContent ?? "",
          })
        }
        return child
      },
      getContext() {
        return {}
      },
    }
    byId.set(id, el)
    return el
  }

  const document = {
    body: {
      appendChild() {},
      removeChild() {},
    },
    getElementById(id: string) {
      return byId.get(id) ?? makeEl(id)
    },
    createElement(tag: string) {
      return {
        tagName: tag.toUpperCase(),
        value: "",
        textContent: "",
        innerHTML: "",
        title: "",
        className: "",
        dataset: {} as Record<string, string>,
        style: {} as Record<string, string>,
        children: [] as unknown[],
        classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
        addEventListener() {},
        setAttribute() {},
        appendChild(child: unknown) {
          this.children.push(child)
          return child
        },
      }
    },
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener() {},
  }
  return { document, byId, listeners }
}

describe("timeline-dashboard 50k scale & perf smoke", () => {
  test("client live refresh, filter population, and chart downsampling stay linear on 50,000 records", async () => {
    const records = buildLargeDataset(50_000)
    const cost = normalizeCostDisplayEmbed(normalizeCostDisplay(null))
    const html = genHTML([], cost, { live: true, initialEtag: '"init"', initialCursor: "inst:1:0" })
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)
    expect(scriptMatch).not.toBeNull()

    const { document, byId, listeners } = makePerfDom()
    const createdCharts: Array<{ data: { labels: unknown[]; datasets: Array<{ data: unknown[] }> } }> = []
    class FakeChart {
      data: { labels: unknown[]; datasets: Array<{ data: unknown[] }> }
      options: unknown
      constructor(_ctx: unknown, cfg: { data: { labels: unknown[]; datasets: Array<{ data: unknown[] }> }; options?: unknown }) {
        this.data = cfg.data
        this.options = cfg.options
        createdCharts.push(this)
      }
      update() {}
      destroy() {}
    }

    let jsonDelivered = false
    const fakeFetch = async () => {
      await new Promise((r) => setTimeout(r, 5))
      return {
        ok: true,
        status: 200,
        headers: new Headers({ etag: '"v2"' }),
        json: async () => {
          jsonDelivered = true
          return {
            mode: "full",
            cursor: "inst:1:1",
            updatedAt: "2026-07-01T00:00:00.000Z",
            records,
            cost,
          }
        },
      }
    }

    new Function("document", "fetch", "Chart", "setInterval", "clearInterval", "setTimeout", "clearTimeout", scriptMatch![1]!)(
      document,
      fakeFetch,
      FakeChart,
      () => 0,
      () => {},
      () => 0,
      () => {},
    )

    const refreshHandlers = listeners.get("btnRefresh:click") ?? []
    expect(refreshHandlers).toHaveLength(1)

    const t0 = performance.now()
    const pending = refreshHandlers[0]!()
    expect(pending).toBeInstanceOf(Promise)
    expect(jsonDelivered).toBe(false)
    expect(byId.get("liveStatus")?.textContent).toBe("Refreshing...")
    expect(byId.get("btnRefresh")?.disabled).toBe(true)
    await pending
    const elapsedMs = performance.now() - t0

    // Deterministic completion assertions prove fetch -> json -> applyLiveData -> refresh all ran before resolve.
    expect(jsonDelivered).toBe(true)
    expect(String(byId.get("liveStatus")?.textContent ?? "")).toMatch(/^Last updated:/)
    expect(byId.get("btnRefresh")?.disabled).toBe(false)
    expect((byId.get("filterSession")?.options as unknown[])?.length).toBe(201)
    expect((byId.get("filterModel")?.options as unknown[])?.length).toBe(5)
    expect(createdCharts.length).toBe(3)
    for (const chart of createdCharts) {
      expect(chart.data.labels.length).toBeLessThanOrEqual(500)
      expect(chart.data.labels.length).toBeGreaterThan(0)
    }
    // Loose guard against accidental O(n^2) regressions (~600ms locally; generous headroom for shared CI).
    expect(elapsedMs).toBeLessThan(10_000)
  })

  test("server ?since= incremental delta stays bounded on a 20k-record log", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cache-hit-perf-"))
    dirs.push(dir)
    const logPath = join(dir, "timeline-2026-06-15.jsonl")
    const records = buildLargeDataset(20_000)
    await writeFile(logPath, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`)

    const handler = createDashboardFetch({ patterns: [logPath] })
    const coldRes = await handler(new Request("http://127.0.0.1:8787/api/data", { headers: { host: "127.0.0.1:8787" } }))
    expect(coldRes.status).toBe(200)
    const coldJson = (await coldRes.json()) as { mode: string; cursor: string; records: LlmCallRecord[] }
    expect(coldJson.mode).toBe("full")
    expect(coldJson.records).toHaveLength(20_000)
    const etag = coldRes.headers.get("etag")!

    // Unchanged poll -> 304 fast path
    const t304 = performance.now()
    const notMod = await handler(
      new Request(`http://127.0.0.1:8787/api/data?since=${encodeURIComponent(coldJson.cursor)}`, {
        headers: { host: "127.0.0.1:8787", "if-none-match": etag },
      }),
    )
    expect(notMod.status).toBe(304)
    expect(performance.now() - t304).toBeLessThan(5000)

    // Append 1 new record -> incremental delta only
    const extra: LlmCallRecord = {
      ...records[0]!,
      messageKey: "ses_extra:msg_new",
      recordedAt: "2026-07-01T12:00:00.000Z",
      created: "2026-07-01T12:00:00.000Z",
    }
    await appendFile(logPath, `${JSON.stringify(extra)}\n`)

    const tDelta = performance.now()
    const deltaRes = await handler(
      new Request(`http://127.0.0.1:8787/api/data?since=${encodeURIComponent(coldJson.cursor)}`, {
        headers: { host: "127.0.0.1:8787", "if-none-match": etag },
      }),
    )
    const deltaMs = performance.now() - tDelta
    expect(deltaRes.status).toBe(200)
    const deltaJson = (await deltaRes.json()) as { mode: string; records: LlmCallRecord[] }
    expect(deltaJson.mode).toBe("delta")
    expect(deltaJson.records).toHaveLength(1)
    expect(deltaJson.records[0]!.messageKey).toBe("ses_extra:msg_new")
    expect(deltaMs).toBeLessThan(5000)
  })
})
