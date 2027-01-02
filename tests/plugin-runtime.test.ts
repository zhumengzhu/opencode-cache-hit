import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createPluginRuntime, needsTimelineRehydration } from "../src/plugin-runtime.ts"
import {
  getStickyHistory,
  STICKY_SESSION_LIMIT,
  type SessionMessageLoadResult,
} from "../src/session-messages.ts"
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

const tokenlessReplayFor = (id: string, finish = "stop"): AssistantMessage => ({
  id,
  messageID: id,
  role: "assistant",
  modelID: "gemini-4-neon",
  providerID: "acp",
  finish,
  time: { created: Date.parse("2026-12-12T10:00:00.000-08:00"), completed: Date.parse("2026-12-12T10:00:05.000-08:00") },
})

const directComplete = (messages: AssistantMessage[]): SessionMessageLoadResult => ({
  messages,
  status: "complete",
  source: "direct",
})

const directCapped = (messages: AssistantMessage[]): SessionMessageLoadResult => ({
  messages,
  status: "capped",
  source: "direct",
})

describe("needsTimelineRehydration", () => {
  test("skips brand-new empty sessions and normal sessions with aborted turns", () => {
    expect(needsTimelineRehydration(directComplete([]), false)).toBe(false)
    expect(needsTimelineRehydration(directComplete([]), true)).toBe(true)

    const normalWithAbort: AssistantMessage[] = [
      {
        id: "m_ok",
        role: "assistant",
        finish: "stop",
        time: { created: 1000, completed: 2000 },
        tokens: { input: 10, output: 20, cache: { read: 80, write: 0 } },
        cost: 0.1,
      },
      {
        id: "m_abort",
        role: "assistant",
        finish: "abort",
        time: { created: 3000, completed: 3100 },
      },
      {
        id: "m_err",
        role: "assistant",
        finish: "error",
        time: { created: 4000, completed: 4100 },
      },
    ]
    expect(needsTimelineRehydration(directComplete(normalWithAbort), true)).toBe(false)
  })

  test("triggers on tokenless replays, input-only stubs, and mixed stop replays", () => {
    expect(needsTimelineRehydration(directComplete([tokenlessReplayFor("m1")]), false)).toBe(true)
    expect(
      needsTimelineRehydration(
        directComplete([
          {
            id: "m_stub",
            role: "assistant",
            time: { created: 1000, completed: 1000 },
            tokens: { input: 261_300, output: 0, cache: { read: 0, write: 0 } },
          },
        ]),
        true,
      ),
    ).toBe(true)
    expect(
      needsTimelineRehydration(
        directComplete([
          tokenlessReplayFor("m_old", "stop"),
          {
            id: "m_live",
            role: "assistant",
            finish: "stop",
            time: { created: 5000, completed: 6000 },
            tokens: { input: 10, output: 20, cache: { read: 80, write: 0 } },
            cost: 0.1,
          },
        ]),
        true,
      ),
    ).toBe(true)
    expect(
      needsTimelineRehydration(
        directComplete([
          tokenlessReplayFor("m_len", "length"),
          {
            id: "m_live_2",
            role: "assistant",
            finish: "stop",
            time: { created: 5000, completed: 6000 },
            tokens: { input: 10, output: 20, cache: { read: 80, write: 0 } },
            cost: 0.1,
          },
        ]),
        true,
      ),
    ).toBe(true)
  })
})

describe("createPluginRuntime.reconcileSessionHistory", () => {
  let dir = ""

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cache-hit-runtime-"))
  })

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  test("does not read disk when timeline is disabled", async () => {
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

    const rep = tokenlessReplayFor("msg_disk_1")
    const merged = await runtime.reconcileSessionHistory("ses_1", directComplete([rep]))
    expect(merged).toEqual([rep])
    expect(runtime.stickyStore.get("ses_1")).toBeUndefined()
    runtime.dispose()
  })

  test("reconciles disk backfill with server history, preserves live rows, and recovers after stickyStore eviction across any caller", async () => {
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

    // Simulate an in-flight live turn in stickyStore.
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

    const merged = await runtime.reconcileSessionHistory(
      "ses_1",
      directComplete([tokenlessReplayFor("msg_disk_1")]),
    )
    expect(merged?.map((m) => m.id)).toEqual(["msg_disk_1", "msg_live_2"])
    expect(runtime.firstPartTracker.get().get("msg_disk_1")).toBe(
      Date.parse("2026-12-12T10:00:00.000-08:00") + 800,
    )

    // Evict ses_1 from stickyStore via previewSessionHistory + reconcileSessionHistory (no live message events).
    for (let i = 0; i < STICKY_SESSION_LIMIT + 5; i++) {
      const otherSid = `ses_other_${i}`
      const otherMsg: AssistantMessage = {
        ...liveMsg,
        id: `msg_evict_${i}`,
        messageID: `msg_evict_${i}`,
        sessionID: otherSid,
        time: { created: Date.parse("2026-12-12T10:01:00.000-08:00"), completed: Date.parse("2026-12-12T10:02:00.000-08:00") },
      }
      runtime.previewSessionHistory(otherSid, [otherMsg])
      await runtime.reconcileSessionHistory(otherSid, directComplete([otherMsg]))
    }
    expect(runtime.stickyStore.get("ses_1")).toBeUndefined()

    // Returning to ses_1 still restores msg_disk_1 cleanly from reader / disk.
    const restored = await runtime.reconcileSessionHistory(
      "ses_1",
      directComplete([tokenlessReplayFor("msg_disk_1")]),
    )
    expect(restored?.map((m) => m.id)).toEqual(["msg_disk_1"])
    expect(getStickyHistory(runtime.stickyStore, "ses_1")?.map((m) => m.id)).toEqual(["msg_disk_1"])

    runtime.dispose()
  })

  test("never resurrects offline deleted/reverted messages across complete snapshots", async () => {
    await appendTimelineRecord(timelineDailyLogPath(dir, "2026-12-12"), {
      ...sampleTimelineRow,
      messageKey: "ses_1:m_deleted",
      created: "2026-12-12T09:59:00.000-08:00",
      completedAt: "2026-12-12T09:59:05.000-08:00",
    })
    await appendTimelineRecord(timelineDailyLogPath(dir, "2026-12-12"), {
      ...sampleTimelineRow,
      messageKey: "ses_1:m_kept",
    })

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

    const keptReplay = tokenlessReplayFor("m_kept")
    const first = await runtime.reconcileSessionHistory("ses_1", directComplete([keptReplay]))
    const second = await runtime.reconcileSessionHistory("ses_1", directComplete([keptReplay]))
    expect(first?.map((m) => m.id)).toEqual(["m_kept"])
    expect(second?.map((m) => m.id)).toEqual(["m_kept"])
    expect(getStickyHistory(runtime.stickyStore, "ses_1")?.map((m) => m.id)).toEqual(["m_kept"])

    // When direct history is capped/incomplete, m_deleted is restored provisionally,
    // and then pruned once a complete snapshot omitting m_deleted arrives.
    const cappedRuntime = createPluginRuntime(api)
    cappedRuntime.bindSession({
      getRootSessionId: () => "ses_1",
      getChildIds: () => [],
      getConfig: () => ({
        ...DEFAULT_PLUGIN_CONFIG,
        timeline: { ...DEFAULT_PLUGIN_CONFIG.timeline, enabled: true, dir },
      }),
    })
    const cappedRes = await cappedRuntime.reconcileSessionHistory("ses_1", directCapped([keptReplay]))
    expect(cappedRes?.map((m) => m.id)).toEqual(["m_deleted", "m_kept"])
    const prunedRes = await cappedRuntime.reconcileSessionHistory("ses_1", directComplete([keptReplay]))
    expect(prunedRes?.map((m) => m.id)).toEqual(["m_kept"])

    runtime.dispose()
    cappedRuntime.dispose()
  })

  test("preserves zero-billing contextTokens rows and notifies firstPart listeners without clobbering tui source", async () => {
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

    let firstPartNotifications = 0
    runtime.onFirstPart(() => {
      firstPartNotifications++
    })

    const ctxMerged = await runtime.reconcileSessionHistory(
      "ses_ctx",
      directComplete([tokenlessReplayFor("msg_ctx")]),
    )
    expect(ctxMerged?.[0]?.contextTokens).toBe(240_000)
    expect(getStickyHistory(runtime.stickyStore, "ses_ctx")?.[0]?.contextTokens).toBe(240_000)

    // Pre-seed a live "tui" TTFT source; disk row with missing ttftSource must NOT clobber it.
    runtime.firstPartTracker.handlePart("msg_ttft", "text", 12345, "tui")
    const before = firstPartNotifications
    await runtime.reconcileSessionHistory("ses_ttft", directComplete([tokenlessReplayFor("msg_ttft")]))
    expect(runtime.firstPartTracker.getSource("msg_ttft")).toBe("tui")
    expect(runtime.firstPartTracker.get().get("msg_ttft")).toBe(12345)
    expect(firstPartNotifications).toBe(before)

    // Fresh TTFT-only disk row notifies firstPart listeners.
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
    await runtime.reconcileSessionHistory(
      "ses_ttft_new",
      directComplete([tokenlessReplayFor("msg_ttft_new")]),
    )
    expect(runtime.firstPartTracker.getSource("msg_ttft_new")).toBe("sdk")
    expect(firstPartNotifications).toBe(before + 1)

    runtime.dispose()
  })

  test("cancels in-flight reconcile on session-deleted/stale unmount and retries after readdir/read errors", async () => {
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

    const pending = runtime.reconcileSessionHistory(
      "ses_1",
      directComplete([tokenlessReplayFor("msg_disk_1")]),
    )
    api.emit({ type: "session-deleted", sessionID: "ses_1" })
    expect(await pending).toBeNull()
    expect(getStickyHistory(runtime.stickyStore, "ses_1")).toBeUndefined()

    // Reopening immediately after delete must NOT reuse the cancelled result.
    const reopened = await runtime.reconcileSessionHistory(
      "ses_1",
      directComplete([tokenlessReplayFor("msg_disk_1")]),
    )
    expect(reopened?.map((m) => m.id)).toEqual(["msg_disk_1"])

    // Stale unmount guard prevents mutating stickyStore or firstPartTracker.
    api.emit({ type: "session-deleted", sessionID: "ses_1" })
    let stale = false
    const stalePending = runtime.reconcileSessionHistory(
      "ses_1",
      directComplete([tokenlessReplayFor("msg_disk_1")]),
      { isStale: () => stale },
    )
    stale = true
    expect(await stalePending).toBeNull()
    expect(getStickyHistory(runtime.stickyStore, "ses_1")).toBeUndefined()

    // Non-ENOENT readdir EACCES / directory collision must not poison future recovery.
    const badDir = mkdtempSync(join(tmpdir(), "cache-hit-runtime-err-"))
    try {
      await appendTimelineRecord(timelineDailyLogPath(badDir, "2026-12-12"), {
        ...sampleTimelineRow,
        sessionId: "ses_err",
        rootSessionId: "ses_err",
        messageKey: "ses_err:msg_recovered",
      })
      runtime.bindSession({
        getRootSessionId: () => "ses_err",
        getChildIds: () => [],
        getConfig: () => ({
          ...DEFAULT_PLUGIN_CONFIG,
          timeline: { ...DEFAULT_PLUGIN_CONFIG.timeline, enabled: true, dir: badDir },
        }),
      })
      chmodSync(badDir, 0o000)
      const duringErr = await runtime.reconcileSessionHistory(
        "ses_err",
        directComplete([tokenlessReplayFor("msg_recovered")]),
      )
      expect(duringErr?.[0]?.tokens).toBeUndefined()
      chmodSync(badDir, 0o755)
      const afterFix = await runtime.reconcileSessionHistory(
        "ses_err",
        directComplete([tokenlessReplayFor("msg_recovered")]),
      )
      expect(afterFix?.[0]?.tokens?.cache?.read).toBe(900)
      expect(getStickyHistory(runtime.stickyStore, "ses_err")?.map((m) => m.id)).toEqual(["msg_recovered"])

      // Regular file as dir (ENOTDIR) -> replace with dir -> recovers.
      const fileDir = join(badDir, "not-a-dir")
      writeFileSync(fileDir, "oops", "utf8")
      runtime.bindSession({
        getRootSessionId: () => "ses_enotdir",
        getChildIds: () => [],
        getConfig: () => ({
          ...DEFAULT_PLUGIN_CONFIG,
          timeline: { ...DEFAULT_PLUGIN_CONFIG.timeline, enabled: true, dir: fileDir },
        }),
      })
      const enotdirRes = await runtime.reconcileSessionHistory(
        "ses_enotdir",
        directComplete([tokenlessReplayFor("msg_enotdir")]),
      )
      expect(enotdirRes?.[0]?.tokens).toBeUndefined()
      rmSync(fileDir, { force: true })
      mkdirSync(fileDir, { recursive: true })
      await appendTimelineRecord(timelineDailyLogPath(fileDir, "2026-12-12"), {
        ...sampleTimelineRow,
        sessionId: "ses_enotdir",
        rootSessionId: "ses_enotdir",
        messageKey: "ses_enotdir:msg_enotdir",
      })
      const recoveredDir = await runtime.reconcileSessionHistory(
        "ses_enotdir",
        directComplete([tokenlessReplayFor("msg_enotdir")]),
      )
      expect(recoveredDir?.[0]?.tokens?.cache?.read).toBe(900)
    } finally {
      chmodSync(badDir, 0o755)
      rmSync(badDir, { recursive: true, force: true })
    }

    runtime.dispose()
  })
})
