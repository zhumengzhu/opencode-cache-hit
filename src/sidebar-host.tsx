/** @jsxImportSource @opentui/solid */
import { createSignal, createMemo, createEffect, onCleanup, untrack } from "solid-js"
import { CacheHitSidebar } from "./widget.tsx"
import { isToolSummaryEnabled } from "./plugin-config.ts"
import { createCostFormatter, createRateFormatter } from "./format-cost.ts"
import { createTimelineCollector } from "./timeline/collector.ts"
import {
  createFirstPartTimeTracker,
  earliestPartStart,
  STREAM_PART_TYPES,
} from "./first-part-time.ts"
import { createToolTimingTracker } from "./tool-timing.ts"
import { createItlTracker } from "./itl-tracker.ts"
import { createInstantSpeedTracker } from "./instant-speed.ts"
import type { AssistantMessage, SubAgentSummary, TuiApi } from "./types.ts"
import {
  invalidateStickyHistory,
  invalidateStickyMessage,
  isCompleteDirectHistory,
  loadSessionMessages,
  mergeHistoryMessage,
  previewStickyHistory,
  reconcileStickyHistory,
  recordLiveStickyMessage,
  type SessionMessageLoadStatus,
  type StickyHistoryStore,
} from "./session-messages.ts"
import {
  emptySessionSnapshot,
  aggregateFromSessionObject,
  aggregateSessionFromMessages,
  latestContextTokens,
  mainSessionHasStats,
  subAgentHasStats,
  toSubAgentSummary,
  withModelFallback,
} from "./stats.ts"
import { createChildSessionSync } from "./child-session-sync.ts"
import type { SessionListEntry } from "./session-list.ts"
import { loadPluginConfig } from "./load-config.ts"
import { computeAvgTokenTpotMs, computeAvgTokenSpeed } from "./token-speed.ts"
import {
  initialStreamingNow,
  measureStreamingNow,
  type StreamingNow,
} from "./streaming-state.ts"

/**
 * Session-scoped sidebar host. Bumps `refreshTick` on message and tick events
 * so memos re-compute.
 *
 * Where available, session.get() provides DB-level aggregate cost/tokens
 * (not capped at 100 messages). This method was added in opencode#26644
 * (2026-05-12) — forks that split earlier (e.g. MiMo-Code) lack it.
 * When absent, the code falls back to session.messages(), which is limited
 * to the most recent 100 messages per call.
 *
 * Timeline writes are event-driven: message → handleMessage → appendFile.
 */
/**
 * Per-TuiApi cache of live/loaded assistant messages with real usage, keyed by
 * sessionId then message identity. Survives session switches and sidebar
 * unmount/remount while staying isolated per plugin instance.
 */
const stickyHistoryByApi = new WeakMap<TuiApi, StickyHistoryStore>()

function getStickyStore(api: TuiApi): StickyHistoryStore {
  let store = stickyHistoryByApi.get(api)
  if (!store) {
    store = new Map()
    stickyHistoryByApi.set(api, store)
  }
  return store
}

export function CacheHitSidebarHost(props: {
  sessionId: string
  theme: Record<string, unknown>
  api: TuiApi
}) {
  const [refreshTick, setRefreshTick] = createSignal(0)
  const [childIds, setChildIds] = createSignal<string[]>([])
  const [childEntries, setChildEntries] = createSignal<SessionListEntry[]>([])
  const [historyMessages, setHistoryMessages] = createSignal<AssistantMessage[]>([])
  const [historyStatus, setHistoryStatus] = createSignal<SessionMessageLoadStatus>("complete")
  let historyLoadGeneration = 0

  /** Re-read cache-hit.config.json when parent session changes (picks up edits without full plugin reload). */
  const runtimeConfig = createMemo(() => {
    void props.sessionId
    return loadPluginConfig()
  })
  const display = createMemo(() => runtimeConfig().display)
  const cacheTTL = createMemo(() => runtimeConfig().cacheTTL)
  const dynamicPricing = createMemo(() => runtimeConfig().dynamicPricing)
  const timelineConfig = createMemo(() => runtimeConfig().timeline)
  /** Currency formatting lives with the config it derives from, so cost edits reload like the rest. */
  const formatters = createMemo(() => {
    const cost = runtimeConfig().cost
    return { formatCost: createCostFormatter(cost), formatRate: createRateFormatter(cost) }
  })

  const bumpRefresh = () => setRefreshTick((v) => v + 1)

  const firstPartTracker = createFirstPartTimeTracker()
  onCleanup(() => firstPartTracker.dispose())

  const toolTiming = createToolTimingTracker({
    isSummaryEnabled: (tool) => isToolSummaryEnabled(timelineConfig().toolSummary, tool),
  })
  onCleanup(() => toolTiming.dispose())

  const itlTracker = createItlTracker()
  /** Trailing-window stream sampler behind the Speed → Now row. */
  const instantSpeed = createInstantSpeedTracker()

  const timeline = createTimelineCollector({
    getConfig: () => timelineConfig(),
    getRootSessionId: () => props.sessionId,
    getChildIds: childIds,
    firstPartTime: firstPartTracker,
    toolTiming,
    itlTracker,
    getDynamicPricing: () => dynamicPricing(),
    getProviders: () => props.api.state.provider,
  })
  onCleanup(() => timeline.dispose())

  const childSync = createChildSessionSync({
    client: props.api.client.session,
    getParentId: () => props.sessionId,
    setChildIds,
    setChildEntries,
    onSynced: () => {
      bumpRefresh()
    },
  })
  onCleanup(() => childSync.dispose())

  const mainSnap = createMemo(() => {
    void refreshTick()
    const sid = props.sessionId
    if (!sid) return emptySessionSnapshot()
    // session.get() (opencode#26644, 2026-05-12) may be absent on forks like MiMo-Code.
    const session = props.api.state.session.get?.(sid)
    if (session) {
      const snap = aggregateFromSessionObject(session)
      if (mainSessionHasStats(snap)) {
        const msgs = props.api.state.session.messages(sid)
        return msgs ? withModelFallback(snap, msgs) : snap
      }
    }
    const msgs = props.api.state.session.messages(sid)
    return msgs?.length ? aggregateSessionFromMessages(msgs) : emptySessionSnapshot()
  })

  const mainMessages = createMemo(() => {
    void refreshTick()
    const sid = props.sessionId
    if (!sid) return [] as AssistantMessage[]
    return props.api.state.session.messages(sid) ?? []
  })

  const stickyStore = getStickyStore(props.api)

  const loadHistory = (sid: string) => {
    const generation = ++historyLoadGeneration
    const mirror = untrack(mainMessages)
    setHistoryMessages(sid ? previewStickyHistory(stickyStore, sid, mirror) : [])
    // Reset to "complete" so a session switch does not carry over the previous
    // session's "capped"/"unavailable" status (which would flash the hint until
    // the new load settles). The real status is set when the request completes.
    setHistoryStatus("complete")
    if (!sid) return
    void loadSessionMessages({
      client: props.api.client.session,
      sessionId: sid,
      fallback: mirror,
    }).then((result) => {
      if (generation !== historyLoadGeneration) return
      const merged = reconcileStickyHistory(
        stickyStore,
        sid,
        result.messages,
        isCompleteDirectHistory(result),
      )
      setHistoryMessages(merged)
      setHistoryStatus(result.status)
    })
  }

  const subAgentList = createMemo(() => {
    void refreshTick()
    const useTps = display().speedUnit === "tps"
    const createdById = new Map(childEntries().map((e) => [e.id, e.created]))
    return childIds()
      .map((cid) => {
        const created = createdById.get(cid)
        const session = props.api.state.session.get?.(cid)
        if (session) {
          const snap = aggregateFromSessionObject(session)
          if (subAgentHasStats(snap)) {
            const msgs = props.api.state.session.messages(cid)
            const merged = msgs ? withModelFallback(snap, msgs) : snap
            const speed = msgs
              ? (useTps ? computeAvgTokenSpeed(msgs) || undefined : computeAvgTokenTpotMs(msgs))
              : undefined
            const contextTokens = msgs?.length
              ? latestContextTokens(msgs, merged.input + merged.cacheRead)
              : undefined
            return toSubAgentSummary(cid, merged, speed, created, contextTokens)
          }
        }
        const msgs = props.api.state.session.messages(cid)
        if (!msgs?.length) return null
        const snap = aggregateSessionFromMessages(msgs)
        if (!subAgentHasStats(snap)) return null
        const speed = useTps ? computeAvgTokenSpeed(msgs) || undefined : computeAvgTokenTpotMs(msgs)
        const contextTokens = latestContextTokens(msgs, snap.input + snap.cacheRead)
        return toSubAgentSummary(cid, snap, speed, created, contextTokens)
      })
      .filter(Boolean) as SubAgentSummary[]
  })

  const [streamingNow, setStreamingNow] = createSignal<StreamingNow>(initialStreamingNow())

  /** Accumulated streamed characters of a message (text + reasoning parts). */
  const streamChars = (messageID: string): number => {
    const parts = props.api.state.part(messageID)
    if (!parts?.length) return 0
    let chars = 0
    for (const p of parts) {
      if (STREAM_PART_TYPES.has(p.type)) chars += p.text?.length ?? 0
    }
    return chars
  }

  /**
   * Fallback sample for messages whose deltas carried no payload: read the accumulated
   * length back from the parts store. Ignored once real delta chunks were counted.
   */
  const sampleStream = (messageID: string): void => {
    if (!messageID) return
    instantSpeed.sample(messageID, streamChars(messageID))
  }

  // firstPartTracker.get() returns the same Map instance (mutated in-place).
  // void refreshTick() forces SolidJS to re-evaluate dependents on each refresh
  // cycle, since reference equality alone would never trigger a re-run.
  const firstPartTime = createMemo(() => {
    void refreshTick()
    return firstPartTracker.get()
  })

  const recordPart = (
    messageID: string,
    partType: string,
    startTime: number,
    source: "sdk" | "tui",
  ): boolean => {
    const first = firstPartTracker.handlePart(messageID, partType, startTime, source)
    if (first) bumpRefresh()
    return first
  }

  const seedTtftFromParts = (msg: AssistantMessage) => {
    const msgID = msg.id ?? msg.messageID
    const created = msg.time?.created
    if (!msgID || typeof created !== "number" || firstPartTracker.get().has(msgID)) return
    const start = earliestPartStart(props.api.state.part(msgID), created)
    if (start !== undefined) {
      recordPart(msgID, "text", start, "sdk")
    }
  }

  const trackStreaming = () => {
    const messages = mainMessages()
    const last = messages[messages.length - 1]
    if (last?.role === "assistant" && !last.time?.completed) {
      seedTtftFromParts(last)
      sampleStream(last.id ?? last.messageID ?? "")
    }
    setStreamingNow(measureStreamingNow({ messages, speed: instantSpeed, now: Date.now() }))
  }

  createEffect(() => {
    // Adaptive polling: idle=3s, active=1s. trackStreaming() calls setStreamingNow(),
    // which triggers this effect to re-read the new phase and adjust the next interval.
    const ms = streamingNow().phase === "idle" ? 3000 : 1000
    const timer = setTimeout(trackStreaming, ms)
    onCleanup(() => clearTimeout(timer))
  })

  createEffect(() => {
    const sid = props.sessionId
    void props.api.state.path.directory
    childSync.resetForParentChange()
    timeline.resetForRootChange()
    // Keep firstPartTracker across session switches (bounded by messageID) so
    // switching A → B → A does not wipe TTFT or generation-speed denominators.
    toolTiming.reset()
    itlTracker.reset()
    instantSpeed.reset()
    setStreamingNow(initialStreamingNow())
    loadHistory(sid)
    if (sid) {
      childSync.loadChildren()
    }
  })

  createEffect(() => {
    const unsub = props.api.event.on("message", (event) => {
      bumpRefresh()
      const msg = event.info
      const sid = msg.sessionID
      childSync.onForeignSessionActivity(sid)
      if (msg.role === "assistant") {
        seedTtftFromParts(msg)
        // A finished call knows its real token count: calibrate chars→tokens so the
        // live **Now** window reports tokens/s instead of a raw chars/4 guess.
        if (msg.time?.completed) {
          const msgID = msg.id ?? msg.messageID
          const tokens = (msg.tokens?.output ?? 0) + (msg.tokens?.reasoning ?? 0)
          // The store may already be pruned; the counted chunks are the floor.
          const chars = Math.max(streamChars(msgID ?? ""), instantSpeed.charsObserved(msgID ?? ""))
          if (msgID && tokens > 0) instantSpeed.learn(chars, tokens)
        }
      }
      if (sid) {
        if (msg.role === "assistant") {
          recordLiveStickyMessage(stickyStore, sid, msg)
          if (sid === props.sessionId) {
            setHistoryMessages((messages) => mergeHistoryMessage(messages, msg))
          }
        }
        timeline.handleMessage(sid, msg)
      }
    })
    const unsubTick = props.api.event.on("tick", () => bumpRefresh())
    const unsubDeleted = props.api.event.on("session-deleted", (event) => {
      invalidateStickyHistory(stickyStore, event.sessionID)
      if (event.sessionID === props.sessionId) {
        historyLoadGeneration++
        setHistoryMessages([])
      }
      bumpRefresh()
    })
    const unsubRemoved = props.api.event.on("message-removed", (event) => {
      invalidateStickyMessage(stickyStore, event.sessionID, event.messageID)
      bumpRefresh()
      if (event.sessionID === props.sessionId) {
        setHistoryMessages((messages) =>
          messages.filter((msg) => msg.id !== event.messageID && msg.messageID !== event.messageID),
        )
      }
    })
    onCleanup(() => {
      unsub()
      unsubTick()
      unsubDeleted()
      unsubRemoved()
    })
  })

  createEffect(() => {
    const unsub1 = props.api.event.on("part", (event) => {
      const part = event.part
      if (STREAM_PART_TYPES.has(part.type)) sampleStream(part.messageID)
      if (STREAM_PART_TYPES.has(part.type) && typeof part.time?.start === "number") {
        const recorded = recordPart(part.messageID, part.type, part.time.start, "sdk")
        if (recorded) trackStreaming()
      }
      // When a tool part transitions to "pending" the model has decided to call a tool.
      // Capture the wall-clock time so pure-tool-calls responses (no text/reasoning
      // streaming parts) still have a TTFT value.  SDK timestamps on text/reasoning
      // parts take priority via the tracker's existing upgrade logic.
      // Only fire if the tool part has no SDK time.start (avoid redundant call when
      // the part already carried a valid timestamp and was handled by the branch above).
      // `pending` reaches this path only from V1: the V2 adapter emits running/completed/error.
      if (part.type === "tool" && !part.time?.start && part.state?.status === "pending") {
        const recorded = recordPart(part.messageID, "tool", Date.now(), "tui")
        if (recorded) trackStreaming()
      }
      if (part.type === "tool") {
        toolTiming.handleToolPart(part.messageID, part)
      }
    })
    const unsub2 = props.api.event.on("delta", (event) => {
      // `Date.now()` is the event-handler arrival time, not the true network-first-byte time.
      // It may lag by tens to hundreds of ms under UI thread pressure; used only as a
      // fallback when SDK-side part.time.start is unavailable (part events).
      const at = Date.now()
      // Count the chunk the event itself carries. Reading the parts store here instead
      // would over-count: durable `text/reasoning.ended` parts rewrite it with the whole
      // answer, and that rewrite lands while the message is still in flight — the window
      // then reads the entire call as one second of output.
      if (typeof event.chars === "number") {
        instantSpeed.addChars(event.messageID, event.chars, at)
      } else {
        instantSpeed.sample(event.messageID, streamChars(event.messageID), at)
      }
      const recorded = recordPart(event.messageID, event.field, at, "tui")
      itlTracker.trackChunk(event.messageID)
      if (recorded) trackStreaming()
    })
    onCleanup(() => {
      unsub1()
      unsub2()
    })
  })

  return (
    <CacheHitSidebar
      sessionId={() => props.sessionId}
      theme={props.theme}
      display={display()}
      cacheTTL={cacheTTL()}
      dynamicPricing={dynamicPricing()}
      messages={mainMessages}
      metricMessages={() => historyMessages()}
      metricMessageStatus={() => historyStatus()}
      main={mainSnap}
      subAgents={subAgentList}
      providers={() => props.api.state.provider}
      formatCost={(amount) => formatters().formatCost(amount)}
      formatRate={(perMillion) => formatters().formatRate(perMillion)}
      streamingNow={streamingNow}
      firstPartTime={firstPartTime}
    />
  )
}
