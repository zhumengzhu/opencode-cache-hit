import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createPluginRuntime } from "../src/plugin-runtime.ts"
import { getStickyHistory, STICKY_SESSION_LIMIT } from "../src/session-messages.ts"
import { DEFAULT_PLUGIN_CONFIG } from "../src/plugin-config.ts"
import type { LlmCallRecord } from "../src/timeline/types.ts"
import { appendTimelineRecord, timelineDailyLogPath } from "../src/timeline/writer.ts"
import type { AssistantMessage, TuiApi, TuiEvent } from "../src/types.ts"

function createMockApi(): TuiApi & { emit: (event: TuiEvent) => void } {
  const listeners = new Map<TuiEvent["type"], Set<(event: never) => void>>()
  return {
    state: {
      path: { directory: process.cwd() },
      provider: [],
      session: {
        messages: () => [],
        get: () => undefined,
      },
      part: () => undefined,
    },
    client: {
      session: {
        list: async () => [],
      },
    },
    event: {
      on: (type, fn) => {
        const set = listeners.get(type) ?? new Set()
        set.add(fn as (event: never) => void)
        listeners.set(type, set)
        return () => set.delete(fn as (event: never) => void)
      },
    },
    emit: (event) => {
      for (const fn of listeners.get(event.type) ?? []) {
        fn(event as never)
      }
    },
  }
}

const sampleTimelineRow: LlmCallRecord = {
  schema: 1,
  recordedAt: "2026-12-12T10:00:05.000-08:00",
  sessionId: "ses_1",
  rootSessionId: "ses_1",
  scope: "main",
  messageKey: "ses_1:msg_disk_1",
  modelId: "gemini-4-neon",
  providerId: "acp",
  created: "2026-12-12T10:00:00.000-08:00",
  completedAt: "2026-12-12T10:00:05.000-08:00",
  durationMs: 5000,
  isComplete: true,
  input: 100,
  output: 200,
  reasoning: 0,
  cacheRead: 900,
  cacheWrite: 0,
  cost: 0.25,
  hitPercent: 90,
  skippedForHit: false,
  skippedForMetrics: false,
  ttftMs: 800,
  ttftSource: "sdk",
  finish: "stop",
}

describe("createPluginRuntime.rehydrateSession", () => {
  let dir = ""

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cache-hit-runtime-"))
  })

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  test("does nothing when timeline is disabled", async () => {
    await appendTimelineRecord(timelineDailyLogPath(dir, "2026-12-12"), sampleTimelineRow)
    const api = createMockApi()
    const runtime = createPluginRuntime(api)
    runtime.bindSession({
      getRootSessionId: () => "ses_1",
      getChildIds: () => [],
      getConfig: () => ({
        ...DEFAULT_PLUGIN_CONFIG,
        timeline: { ...DEFAULT_PLUGIN_CONFIG.timeline, enabled: false, dir },
      }),
    })

    const hydrated = await runtime.rehydrateSession("ses_1")
    expect(hydrated).toBe(false)
    expect(runtime.stickyStore.get("ses_1")).toBeUndefined()
    runtime.dispose()
  })

  test("rehydrates stickyStore and firstPartTracker from timeline and preserves newer live messages", async () => {
    await appendTimelineRecord(timelineDailyLogPath(dir, "2026-12-12"), sampleTimelineRow)
    const api = createMockApi()
    const runtime = createPluginRuntime(api)
    runtime.bindSession({
      getRootSessionId: () => "ses_1",
      getChildIds: () => [],
      getConfig: () => ({
        ...DEFAULT_PLUGIN_CONFIG,
        timeline: { ...DEFAULT_PLUGIN_CONFIG.timeline, enabled: true, dir },
      }),
    })

    // Simulate an in-flight live turn in stickyStore (incomplete so timeline.handleMessage does not flush it to disk).
    const liveMsg: AssistantMessage = {
      id: "msg_live_2",
      messageID: "msg_live_2",
      role: "assistant",
      sessionID: "ses_1",
      modelID: "gemini-4-neon",
      providerID: "acp",
      cost: 0.5,
      time: { created: Date.parse("2026-12-12T10:01:00.000-08:00") },
      tokens: { input: 50, output: 100, reasoning: 0, cache: { read: 950, write: 0 } },
    }
    api.emit({ type: "message", info: liveMsg })

    const hydrated = await runtime.rehydrateSession("ses_1")
    expect(hydrated).toBe(true)
    expect(getStickyHistory(runtime.stickyStore, "ses_1")?.map((m) => m.id)).toEqual(["msg_disk_1", "msg_live_2"])
    expect(runtime.firstPartTracker.get().get("msg_disk_1")).toBe(
      Date.parse("2026-12-12T10:00:00.000-08:00") + 800,
    )

    // Subsequent calls for the same session/dir do not re-scan disk even if a new file appears.
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      timelineDailyLogPath(dir, "2026-12-13"),
      JSON.stringify({ ...sampleTimelineRow, messageKey: "ses_1:msg_disk_late" }) + "\n",
    )
    expect(await runtime.rehydrateSession("ses_1")).toBe(false)
    expect(getStickyHistory(runtime.stickyStore, "ses_1")?.map((m) => m.id)).toEqual(["msg_disk_1", "msg_live_2"])

    // Visiting >STICKY_SESSION_LIMIT other sessions evicts ses_1 from stickyStore and must allow rehydration on return.
    for (let i = 0; i < STICKY_SESSION_LIMIT + 5; i++) {
      api.emit({
        type: "message",
        info: {
          ...liveMsg,
          id: `msg_evict_${i}`,
          messageID: `msg_evict_${i}`,
          sessionID: `ses_other_${i}`,
        },
      })
    }
    expect(runtime.stickyStore.get("ses_1")).toBeUndefined()
    expect(await runtime.rehydrateSession("ses_1")).toBe(true)
    expect(getStickyHistory(runtime.stickyStore, "ses_1")?.map((m) => m.id)).toEqual(["msg_disk_1", "msg_disk_late"])

    runtime.dispose()
  })

  test("preserves zero-billing contextTokens rows and TTFT-only rows without clobbering tui source", async () => {
    await appendTimelineRecord(timelineDailyLogPath(dir, "2026-12-12"), {
      ...sampleTimelineRow,
      sessionId: "ses_ctx",
      rootSessionId: "ses_ctx",
      messageKey: "ses_ctx:msg_ctx",
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
      contextTokens: 240_000,
      ttftMs: undefined,
      ttftSource: undefined,
    })
    await appendTimelineRecord(timelineDailyLogPath(dir, "2026-12-12"), {
      ...sampleTimelineRow,
      sessionId: "ses_ttft",
      rootSessionId: "ses_ttft",
      messageKey: "ses_ttft:msg_ttft",
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
      contextTokens: undefined,
      ttftMs: 420,
      ttftSource: undefined,
    })
    const api = createMockApi()
    const runtime = createPluginRuntime(api)
    runtime.bindSession({
      getRootSessionId: () => "ses_ctx",
      getChildIds: () => [],
      getConfig: () => ({
        ...DEFAULT_PLUGIN_CONFIG,
        timeline: { ...DEFAULT_PLUGIN_CONFIG.timeline, enabled: true, dir },
      }),
    })

    expect(await runtime.rehydrateSession("ses_ctx")).toBe(true)
    expect(getStickyHistory(runtime.stickyStore, "ses_ctx")?.[0]?.contextTokens).toBe(240_000)

    // Pre-seed a live "tui" TTFT source; disk row with missing ttftSource must NOT clobber it.
    runtime.firstPartTracker.handlePart("msg_ttft", "text", 12345, "tui")
    expect(await runtime.rehydrateSession("ses_ttft")).toBe(false)
    expect(runtime.firstPartTracker.getSource("msg_ttft")).toBe("tui")
    expect(runtime.firstPartTracker.get().get("msg_ttft")).toBe(12345)

    // Fresh TTFT-only disk row (no prior tracker entry) returns true so the host refreshes.
    await appendTimelineRecord(timelineDailyLogPath(dir, "2026-12-12"), {
      ...sampleTimelineRow,
      sessionId: "ses_ttft_new",
      rootSessionId: "ses_ttft_new",
      messageKey: "ses_ttft_new:msg_ttft_new",
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
      contextTokens: undefined,
      ttftMs: 650,
      ttftSource: "sdk",
    })
    expect(await runtime.rehydrateSession("ses_ttft_new")).toBe(true)
    expect(runtime.firstPartTracker.getSource("msg_ttft_new")).toBe("sdk")

    runtime.dispose()
  })

  test("in-flight rehydrateSession does not resurrect a session deleted mid-scan and retries after read error", async () => {
    await appendTimelineRecord(timelineDailyLogPath(dir, "2026-12-12"), sampleTimelineRow)
    const api = createMockApi()
    const runtime = createPluginRuntime(api)
    runtime.bindSession({
      getRootSessionId: () => "ses_1",
      getChildIds: () => [],
      getConfig: () => ({
        ...DEFAULT_PLUGIN_CONFIG,
        timeline: { ...DEFAULT_PLUGIN_CONFIG.timeline, enabled: true, dir },
      }),
    })

    const pending = runtime.rehydrateSession("ses_1")
    api.emit({ type: "session-deleted", sessionID: "ses_1" })
    expect(await pending).toBe(false)
    expect(getStickyHistory(runtime.stickyStore, "ses_1")).toBeUndefined()

    // Non-ENOENT directory collision triggers hadError -> must not poison hydrated cache.
    const badDir = mkdtempSync(join(tmpdir(), "cache-hit-runtime-err-"))
    try {
      mkdirSync(timelineDailyLogPath(badDir, "2026-12-12"))
      runtime.bindSession({
        getRootSessionId: () => "ses_err",
        getChildIds: () => [],
        getConfig: () => ({
          ...DEFAULT_PLUGIN_CONFIG,
          timeline: { ...DEFAULT_PLUGIN_CONFIG.timeline, enabled: true, dir: badDir },
        }),
      })
      expect(await runtime.rehydrateSession("ses_err")).toBe(false)
      rmSync(timelineDailyLogPath(badDir, "2026-12-12"), { recursive: true, force: true })
      await appendTimelineRecord(timelineDailyLogPath(badDir, "2026-12-12"), {
        ...sampleTimelineRow,
        sessionId: "ses_err",
        rootSessionId: "ses_err",
        messageKey: "ses_err:msg_recovered",
      })
      expect(await runtime.rehydrateSession("ses_err")).toBe(true)
      expect(getStickyHistory(runtime.stickyStore, "ses_err")?.map((m) => m.id)).toEqual(["msg_recovered"])
    } finally {
      rmSync(badDir, { recursive: true, force: true })
    }

    runtime.dispose()
  })
})
