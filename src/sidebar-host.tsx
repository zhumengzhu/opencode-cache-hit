/** @jsxImportSource @opentui/solid */
import { createSignal, createMemo, createEffect, onCleanup, untrack } from "solid-js"
import { CacheHitSidebar } from "./widget.tsx"
import { createCostFormatter, createRateFormatter } from "./format-cost.ts"
import type { PluginRuntime } from "./plugin-runtime.ts"
import type { AssistantMessage, SessionSnapshot, SubAgentSummary, TuiApi } from "./types.ts"
import {
  isCompleteDirectHistory,
  loadSessionMessages,
  mergeHistoryMessage,
  previewStickyHistory,
  reconcileStickyHistory,
  type SessionMessageLoadStatus,
} from "./session-messages.ts"
import {
  emptySessionSnapshot,
  aggregateFromSessionObject,
  aggregateSessionFromMessages,
  latestContextTokens,
  isCompletedTokenlessReplay,
  mainSessionHasStats,
  messageHasUsage,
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
export function CacheHitSidebarHost(props: {
  sessionId: string
  theme: Record<string, unknown>
  api: TuiApi
  runtime: PluginRuntime
}) {
  const [refreshTick, setRefreshTick] = createSignal(0)
  const [childIds, setChildIds] = createSignal<string[]>([])
  const [childEntries, setChildEntries] = createSignal<SessionListEntry[]>([])
  const [historyMessages, setHistoryMessages] = createSignal<AssistantMessage[]>([])
  const [historyStatus, setHistoryStatus] = createSignal<SessionMessageLoadStatus>("complete")
  let historyLoadGeneration = 0

  const runtime = props.runtime

  /** Re-read cache-hit.config.json when parent session changes (picks up edits without full plugin reload). */
  const runtimeConfig = createMemo(() => {
    void props.sessionId
    return loadPluginConfig()
  })
  const display = createMemo(() => runtimeConfig().display)
  const cacheTTL = createMemo(() => runtimeConfig().cacheTTL)
  const dynamicPricing = createMemo(() => runtimeConfig().dynamicPricing)
  /** Currency formatting lives with the config it derives from, so cost edits reload like the rest. */
  const formatters = createMemo(() => {
    const cost = runtimeConfig().cost
    return { formatCost: createCostFormatter(cost), formatRate: createRateFormatter(cost) }
  })

  const bumpRefresh = () => setRefreshTick((v) => v + 1)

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

  const stickyStore = runtime.stickyStore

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
    }).then(async (result) => {
      if (generation !== historyLoadGeneration) return
      const needsRehydrate =
        !result.messages.some(messageHasUsage) || result.messages.some(isCompletedTokenlessReplay)
      if (needsRehydrate && untrack(runtimeConfig).timeline.enabled) {
        const hydrated = await runtime.rehydrateSession(sid)
        if (generation !== historyLoadGeneration) return
        if (hydrated) bumpRefresh()
      }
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
    const buildSummary = (cid: string, snap: SessionSnapshot, msgs: AssistantMessage[] | undefined) => {
      const speed = msgs
        ? (useTps ? computeAvgTokenSpeed(msgs) || undefined : computeAvgTokenTpotMs(msgs))
        : undefined
      const contextTokens = msgs?.length
        ? latestContextTokens(msgs, snap.input + snap.cacheRead + snap.cacheWrite)
        : undefined
      return toSubAgentSummary(cid, snap, speed, createdById.get(cid), contextTokens)
    }
    return childIds()
      .map((cid) => {
        const session = props.api.state.session.get?.(cid)
        if (session) {
          const snap = aggregateFromSessionObject(session)
          if (subAgentHasStats(snap)) {
            const msgs = props.api.state.session.messages(cid)
            return buildSummary(cid, msgs ? withModelFallback(snap, msgs) : snap, msgs)
          }
        }
        const msgs = props.api.state.session.messages(cid)
        if (!msgs?.length) return null
        const snap = aggregateSessionFromMessages(msgs)
        if (!subAgentHasStats(snap)) return null
        return buildSummary(cid, snap, msgs)
      })
      .filter(Boolean) as SubAgentSummary[]
  })

  const [streamingNow, setStreamingNow] = createSignal<StreamingNow>(initialStreamingNow())

  // firstPartTracker.get() returns the same Map instance (mutated in-place).
  // void refreshTick() forces SolidJS to re-evaluate dependents on each refresh
  // cycle, since reference equality alone would never trigger a re-run.
  const firstPartTime = createMemo(() => {
    void refreshTick()
    return runtime.firstPartTracker.get()
  })

  const trackStreaming = () => {
    const messages = mainMessages()
    const last = messages[messages.length - 1]
    if (last?.role === "assistant" && !last.time?.completed) {
      runtime.seedTtftFromParts(last)
      runtime.sampleStream(last.id ?? last.messageID ?? "")
    }
    setStreamingNow(measureStreamingNow({ messages, speed: runtime.instantSpeed, now: Date.now() }))
  }

  createEffect(() => {
    // Adaptive polling: idle=3s, active=1s. trackStreaming() calls setStreamingNow(),
    // which triggers this effect to re-read the new phase and adjust the next interval.
    const ms = streamingNow().phase === "idle" ? 3000 : 1000
    const timer = setTimeout(trackStreaming, ms)
    onCleanup(() => clearTimeout(timer))
  })

  const unbindSession = runtime.bindSession({
    getRootSessionId: () => props.sessionId,
    getChildIds: childIds,
    getConfig: runtimeConfig,
  })
  onCleanup(unbindSession)

  createEffect(() => {
    const sid = props.sessionId
    void props.api.state.path.directory
    childSync.resetForParentChange()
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
      if (sid && sid === props.sessionId && msg.role === "assistant") {
        setHistoryMessages((messages) => mergeHistoryMessage(messages, msg))
      }
    })
    const unsubTick = props.api.event.on("tick", () => bumpRefresh())
    const unsubDeleted = props.api.event.on("session-deleted", (event) => {
      if (event.sessionID === props.sessionId) {
        historyLoadGeneration++
        setHistoryMessages([])
      }
      bumpRefresh()
    })
    const unsubRemoved = props.api.event.on("message-removed", (event) => {
      bumpRefresh()
      if (event.sessionID === props.sessionId) {
        setHistoryMessages((messages) =>
          messages.filter((msg) => msg.id !== event.messageID && msg.messageID !== event.messageID),
        )
      }
    })
    const unsubFirstPart = runtime.onFirstPart(() => {
      bumpRefresh()
      trackStreaming()
    })
    onCleanup(() => {
      unsub()
      unsubTick()
      unsubDeleted()
      unsubRemoved()
      unsubFirstPart()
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
