import { createFirstPartTimeTracker, earliestPartStart, STREAM_PART_TYPES, type FirstPartTimeTracker } from "./first-part-time.ts"
import { createInstantSpeedTracker, type InstantSpeedTracker } from "./instant-speed.ts"
import { createItlTracker } from "./itl-tracker.ts"
import { isToolSummaryEnabled, type PluginConfig } from "./plugin-config.ts"
import { loadPluginConfig } from "./load-config.ts"
import {
  invalidateStickyHistory,
  invalidateStickyMessage,
  isCompleteDirectHistory,
  messageIsStickyWorthy,
  previewStickyHistory,
  reconcileStickyHistory,
  recordLiveStickyMessage,
  type SessionMessageLoadResult,
  type StickyHistoryStore,
} from "./session-messages.ts"
import { summarizeHistoryUsage } from "./stats.ts"
import { createTimelineCollector } from "./timeline/collector.ts"
import { resolveTimelineDir } from "./timeline/files.ts"
import { createTimelineReader } from "./timeline/reader.ts"
import { createToolTimingTracker } from "./tool-timing.ts"
import type { AssistantMessage, TuiApi } from "./types.ts"

export type SessionBinding = {
  getRootSessionId: () => string
  getChildIds: () => readonly string[]
  getConfig: () => PluginConfig
}

export type ReconcileHistoryOptions = {
  mainHasStats?: boolean
  isStale?: () => boolean
}

export type PluginRuntime = {
  readonly stickyStore: StickyHistoryStore
  readonly firstPartTracker: FirstPartTimeTracker
  readonly instantSpeed: InstantSpeedTracker
  seedTtftFromParts: (msg: AssistantMessage) => void
  sampleStream: (messageID: string) => void
  bindSession: (binding: SessionBinding) => () => void
  previewSessionHistory: (sid: string, mirror: readonly AssistantMessage[]) => AssistantMessage[]
  reconcileSessionHistory: (
    sid: string,
    result: SessionMessageLoadResult,
    opts?: ReconcileHistoryOptions,
  ) => Promise<AssistantMessage[] | null>
  onFirstPart: (cb: () => void) => () => void
  dispose: () => void
}

/**
 * Determine whether a loaded session history may benefit from disk timeline
 * backfill: skips brand-new empty sessions and normal sessions whose turns
 * already carry non-input usage without tokenless completed replay rows.
 */
export function needsTimelineRehydration(
  result: SessionMessageLoadResult,
  mainHasStats: boolean,
): boolean {
  if (result.messages.length === 0 && isCompleteDirectHistory(result) && !mainHasStats) {
    return false
  }
  const summary = summarizeHistoryUsage(result.messages)
  if (!summary.hasNonInputUsage) return true
  return summary.hasCompletedTokenlessReplay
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
  // Tracks only currently suspended disk-rehydration calls so mid-scan `session-deleted`
  // or `dispose` cancels in-flight writes without keeping unbounded per-session state.
  const activeLoads = new Map<string, Array<{ cancelled: boolean }>>()
  const timelineReader = createTimelineReader()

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
      recordLiveStickyMessage(stickyStore, sid, msg)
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
    const inflight = activeLoads.get(event.sessionID)
    if (inflight) {
      for (const token of inflight) token.cancelled = true
    }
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

  const previewSessionHistory = (
    sid: string,
    mirror: readonly AssistantMessage[],
  ): AssistantMessage[] => (sid ? previewStickyHistory(stickyStore, sid, mirror) : [])

  const reconcileSessionHistory = async (
    sid: string,
    result: SessionMessageLoadResult,
    opts?: ReconcileHistoryOptions,
  ): Promise<AssistantMessage[] | null> => {
    if (disposed || opts?.isStale?.()) return null
    if (!sid) return result.messages

    const timelineCfg = currentConfig().timeline
    const complete = isCompleteDirectHistory(result)
    let backfill: AssistantMessage[] | undefined

    if (timelineCfg.enabled && needsTimelineRehydration(result, opts?.mainHasStats ?? false)) {
      const logsDir = resolveTimelineDir(timelineCfg)
      const token = { cancelled: false }
      const list = activeLoads.get(sid) ?? []
      list.push(token)
      activeLoads.set(sid, list)

      try {
        const disk = await timelineReader.readSession(logsDir, sid)
        if (disposed || token.cancelled || opts?.isStale?.()) return null
        let appliedTtft = false
        for (const pt of disk.firstPartTimes) {
          if (firstPartTracker.seed(pt.messageId, pt.startTime, pt.source)) {
            appliedTtft = true
          }
        }
        if (appliedTtft) notifyFirstPart()
        const worthy = disk.messages.filter(messageIsStickyWorthy)
        if (worthy.length > 0) backfill = worthy
      } finally {
        const cur = activeLoads.get(sid)
        if (cur) {
          const remaining = cur.filter((t) => t !== token)
          if (remaining.length > 0) activeLoads.set(sid, remaining)
          else activeLoads.delete(sid)
        }
      }
    }

    if (disposed || opts?.isStale?.()) return null
    return reconcileStickyHistory(stickyStore, sid, result.messages, complete, { backfill })
  }

  return {
    stickyStore,
    firstPartTracker,
    instantSpeed,
    seedTtftFromParts,
    sampleStream,
    previewSessionHistory,
    reconcileSessionHistory,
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
      for (const tokens of activeLoads.values()) {
        for (const token of tokens) token.cancelled = true
      }
      activeLoads.clear()
      timelineReader.clear()
      unsubMessage()
      unsubDeleted()
      unsubRemoved()
      unsubPart()
      unsubDelta()
      firstPartListeners.clear()
      firstPartTracker.dispose()
      toolTiming.dispose()
      itlTracker.reset()
      instantSpeed.reset()
      timeline.dispose()
    },
  }
}
