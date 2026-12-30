import { createFirstPartTimeTracker, earliestPartStart, STREAM_PART_TYPES, type FirstPartTimeTracker } from "./first-part-time.ts"
import { createInstantSpeedTracker, type InstantSpeedTracker } from "./instant-speed.ts"
import { createItlTracker } from "./itl-tracker.ts"
import { isToolSummaryEnabled, type PluginConfig } from "./plugin-config.ts"
import { loadPluginConfig } from "./load-config.ts"
import {
  invalidateStickyHistory,
  invalidateStickyMessage,
  messageIsStickyWorthy,
  recordLiveStickyMessage,
  STICKY_SESSION_LIMIT,
  type StickyHistoryStore,
} from "./session-messages.ts"
import { createTimelineCollector } from "./timeline/collector.ts"
import { readTimelineSessionMessages } from "./timeline/reader.ts"
import { resolveTimelineDir } from "./timeline/writer.ts"
import { createToolTimingTracker } from "./tool-timing.ts"
import type { AssistantMessage, TuiApi } from "./types.ts"

export type SessionBinding = {
  getRootSessionId: () => string
  getChildIds: () => readonly string[]
  getConfig: () => PluginConfig
}

export type PluginRuntime = {
  readonly stickyStore: StickyHistoryStore
  readonly firstPartTracker: FirstPartTimeTracker
  readonly instantSpeed: InstantSpeedTracker
  seedTtftFromParts: (msg: AssistantMessage) => void
  sampleStream: (messageID: string) => void
  bindSession: (binding: SessionBinding) => () => void
  rehydrateSession: (sid: string) => Promise<boolean>
  onFirstPart: (cb: () => void) => () => void
  dispose: () => void
}

/**
 * Plugin-lifetime event capture bound to a `TuiApi` instance.
 *
 * Lives across session switches and sidebar unmount/remount (e.g. navigating to
 * the Home / new-session screen) so background turns are never dropped from
 * timeline JSONL or sticky live usage.
 */
export function createPluginRuntime(api: TuiApi): PluginRuntime {
  const fallbackConfig: PluginConfig = loadPluginConfig()
  let activeBinding: SessionBinding | undefined
  const currentConfig = () => activeBinding?.getConfig() ?? fallbackConfig
  let disposed = false
  const firstPartListeners = new Set<() => void>()
  const stickyStore: StickyHistoryStore = new Map()
  const hydratedDirsBySession = new Map<string, Set<string>>()
  const deletedSessionEpochs = new Map<string, number>()
  const rehydrating = new Map<string, Map<string, Promise<boolean>>>()

  const firstPartTracker = createFirstPartTimeTracker()
  const toolTiming = createToolTimingTracker({
    isSummaryEnabled: (tool) => isToolSummaryEnabled(currentConfig().timeline.toolSummary, tool),
  })
  const itlTracker = createItlTracker()
  /** Trailing-window stream sampler behind the Speed -> Now row. */
  const instantSpeed = createInstantSpeedTracker()
  const timeline = createTimelineCollector({
    getConfig: () => currentConfig().timeline,
    getRootSessionId: () => activeBinding?.getRootSessionId() ?? "",
    getChildIds: () => activeBinding?.getChildIds() ?? [],
    getParentId: (sid) => {
      const session = api.state.session.get?.(sid)
      if (!session) return undefined
      return session.parentID || null
    },
    firstPartTime: firstPartTracker,
    toolTiming,
    itlTracker,
    getDynamicPricing: () => currentConfig().dynamicPricing,
    getProviders: () => api.state.provider,
  })

  const notifyFirstPart = () => {
    for (const cb of firstPartListeners) cb()
  }

  const recordPart = (
    messageID: string,
    partType: string,
    startTime: number,
    source: "sdk" | "tui",
  ): boolean => {
    const first = firstPartTracker.handlePart(messageID, partType, startTime, source)
    if (first) notifyFirstPart()
    return first
  }

  const streamChars = (messageID: string): number => {
    const parts = api.state.part(messageID)
    if (!parts?.length) return 0
    let chars = 0
    for (const p of parts) {
      if (STREAM_PART_TYPES.has(p.type)) chars += p.text?.length ?? 0
    }
    return chars
  }

  /** Fallback sample for messages whose deltas carried no payload; ignored once delta chunks are counted. */
  const sampleStream = (messageID: string): void => {
    if (!messageID) return
    instantSpeed.sample(messageID, streamChars(messageID))
  }

  const seedTtftFromParts = (msg: AssistantMessage) => {
    const msgID = msg.id ?? msg.messageID
    const created = msg.time?.created
    if (!msgID || typeof created !== "number" || firstPartTracker.get().has(msgID)) return
    const start = earliestPartStart(api.state.part(msgID), created)
    if (start !== undefined) {
      recordPart(msgID, "text", start, "sdk")
    }
  }

  const recordStickyWithEviction = (sid: string, msg: AssistantMessage) => {
    const oldest =
      stickyStore.size >= STICKY_SESSION_LIMIT && !stickyStore.has(sid)
        ? stickyStore.keys().next().value
        : undefined
    recordLiveStickyMessage(stickyStore, sid, msg)
    if (oldest !== undefined && !stickyStore.has(oldest)) {
      hydratedDirsBySession.delete(oldest)
    }
  }

  const unsubMessage = api.event.on("message", (event) => {
    const msg = event.info
    const sid = msg.sessionID
    if (msg.role === "assistant") {
      seedTtftFromParts(msg)
      // Calibrate chars->tokens once a finished call reports real output + reasoning counts.
      if (msg.time?.completed) {
        const msgID = msg.id ?? msg.messageID
        const tokens = (msg.tokens?.output ?? 0) + (msg.tokens?.reasoning ?? 0)
        const chars = Math.max(streamChars(msgID ?? ""), instantSpeed.charsObserved(msgID ?? ""))
        if (msgID && tokens > 0) instantSpeed.learn(chars, tokens)
      }
    }
    if (!sid) return
    if (msg.role === "assistant") {
      recordStickyWithEviction(sid, msg)
    }
    timeline.handleMessage(sid, msg)
    if (msg.role === "assistant" && msg.time?.completed) {
      const msgID = msg.id ?? msg.messageID
      if (msgID) {
        // Freeze ITL quantiles / mark toolTiming evictable regardless of whether timeline appended.
        itlTracker.markComplete(msgID)
        toolTiming.markComplete(msgID)
      }
    }
  })

  const unsubDeleted = api.event.on("session-deleted", (event) => {
    invalidateStickyHistory(stickyStore, event.sessionID)
    hydratedDirsBySession.delete(event.sessionID)
    deletedSessionEpochs.set(event.sessionID, (deletedSessionEpochs.get(event.sessionID) ?? 0) + 1)
  })

  const unsubRemoved = api.event.on("message-removed", (event) => {
    invalidateStickyMessage(stickyStore, event.sessionID, event.messageID)
    itlTracker.delete(event.messageID)
    toolTiming.delete(event.messageID)
  })

  const unsubPart = api.event.on("part", (event) => {
    const part = event.part
    if (STREAM_PART_TYPES.has(part.type)) sampleStream(part.messageID)
    if (STREAM_PART_TYPES.has(part.type) && typeof part.time?.start === "number") {
      recordPart(part.messageID, part.type, part.time.start, "sdk")
    }
    // Pure-tool-call responses (no text/reasoning parts) still capture TTFT on V1 pending state.
    if (part.type === "tool" && !part.time?.start && part.state?.status === "pending") {
      recordPart(part.messageID, "tool", Date.now(), "tui")
    }
    if (part.type === "tool") {
      toolTiming.handleToolPart(part.messageID, part)
    }
  })

  const unsubDelta = api.event.on("delta", (event) => {
    const at = Date.now()
    // Count delta chunk payloads directly so durable part rewrites cannot fake a burst.
    if (typeof event.chars === "number") {
      instantSpeed.addChars(event.messageID, event.chars, at)
    } else {
      instantSpeed.sample(event.messageID, streamChars(event.messageID), at)
    }
    itlTracker.trackChunk(event.messageID)
    recordPart(event.messageID, event.field, at, "tui")
  })

  const markHydrated = (sid: string, logsDir: string) => {
    const dirs = hydratedDirsBySession.get(sid) ?? new Set<string>()
    dirs.add(logsDir)
    hydratedDirsBySession.delete(sid)
    hydratedDirsBySession.set(sid, dirs)
    while (hydratedDirsBySession.size > STICKY_SESSION_LIMIT) {
      const oldest = hydratedDirsBySession.keys().next().value
      if (oldest === undefined) break
      hydratedDirsBySession.delete(oldest)
    }
  }

  const rehydrateSession = (sid: string): Promise<boolean> => {
    const timelineCfg = currentConfig().timeline
    if (disposed || !sid || !timelineCfg.enabled) return Promise.resolve(false)
    const logsDir = resolveTimelineDir(timelineCfg)
    if (hydratedDirsBySession.get(sid)?.has(logsDir)) return Promise.resolve(false)
    const dirInflight = rehydrating.get(logsDir)
    const inflight = dirInflight?.get(sid)
    if (inflight) return inflight

    const startEpoch = deletedSessionEpochs.get(sid) ?? 0
    const task = (async () => {
      const result = await readTimelineSessionMessages({ logsDir, sessionId: sid })
      if (disposed || (deletedSessionEpochs.get(sid) ?? 0) !== startEpoch) return false
      if (!result.hadError) markHydrated(sid, logsDir)
      let appliedTtft = false
      for (const pt of result.firstPartTimes) {
        // Avoid letting legacy rows without ttftSource coerce to "sdk" and overwrite a live "tui" timestamp.
        if (pt.source === undefined && firstPartTracker.get().has(pt.messageId)) continue
        if (firstPartTracker.handlePart(pt.messageId, "text", pt.startTime, pt.source)) {
          appliedTtft = true
        }
      }
      const diskUsage = result.messages.filter(messageIsStickyWorthy)
      if (diskUsage.length === 0) return appliedTtft
      // recordLiveStickyMessage respects removal tombstones and lets richer live rows win.
      for (const msg of diskUsage) {
        recordStickyWithEviction(sid, msg)
      }
      return true
    })().finally(() => {
      const bucket = rehydrating.get(logsDir)
      if (bucket?.get(sid) === task) {
        bucket.delete(sid)
        if (bucket.size === 0) rehydrating.delete(logsDir)
      }
    })
    const bucket = dirInflight ?? new Map<string, Promise<boolean>>()
    bucket.set(sid, task)
    rehydrating.set(logsDir, bucket)
    return task
  }

  return {
    stickyStore,
    firstPartTracker,
    instantSpeed,
    seedTtftFromParts,
    sampleStream,
    rehydrateSession,
    bindSession: (binding) => {
      activeBinding = binding
      return () => {
        if (activeBinding === binding) activeBinding = undefined
      }
    },
    onFirstPart: (cb) => {
      firstPartListeners.add(cb)
      return () => firstPartListeners.delete(cb)
    },
    dispose: () => {
      disposed = true
      unsubMessage()
      unsubDeleted()
      unsubRemoved()
      unsubPart()
      unsubDelta()
      firstPartListeners.clear()
      hydratedDirsBySession.clear()
      rehydrating.clear()
      firstPartTracker.dispose()
      toolTiming.dispose()
      itlTracker.reset()
      instantSpeed.reset()
      timeline.dispose()
    },
  }
}
