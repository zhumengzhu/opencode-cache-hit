import type { AssistantMessage, SessionObject, SessionSnapshot, SubAgentSummary } from "./types.ts"
import { resolveContextTokens, validContextTokens } from "./context-tokens.ts"

export function mainSessionHasStats(main: SessionSnapshot): boolean {
  return (
    main.cacheRead > 0 ||
    main.cacheWrite > 0 ||
    main.cost > 0 ||
    main.input > 0 ||
    main.output > 0
  )
}

export function emptySessionSnapshot(): SessionSnapshot {
  return { model: "", providerID: "", input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }
}

export function aggregateFromSessionObject(session: SessionObject): SessionSnapshot {
  const t = session.tokens
  const c = t?.cache
  return {
    model: session.model?.id ?? "",
    providerID: session.model?.providerID ?? "",
    input: t?.input ?? 0,
    output: t?.output ?? 0,
    reasoning: t?.reasoning ?? 0,
    cacheRead: c?.read ?? 0,
    cacheWrite: c?.write ?? 0,
    cost: session.cost ?? 0,
  }
}

export function aggregateSessionFromMessages(messages: readonly AssistantMessage[]): SessionSnapshot {
  let model = "",
    providerID = "",
    input = 0,
    output = 0,
    reasoning = 0,
    cacheRead = 0,
    cacheWrite = 0,
    cost = 0
  for (const msg of messages) {
    if (msg.role !== "assistant" || !isInteractiveAssistantMessage(msg)) continue
    const t = msg.tokens ?? {}
    input += t.input ?? 0
    output += t.output ?? 0
    reasoning += t.reasoning ?? 0
    cacheRead += t.cache?.read ?? 0
    cacheWrite += t.cache?.write ?? 0
    cost += msg.cost ?? 0
    if (msg.modelID) model = msg.modelID
    if (msg.providerID) providerID = msg.providerID
  }
  return { model, providerID, input, output, reasoning, cacheRead, cacheWrite, cost }
}

const ADDITIVE_SESSION_FIELDS = ["input", "output", "reasoning", "cacheRead", "cacheWrite", "cost"] as const

/**
 * Reconcile the DB-level session aggregate against message-derived totals.
 * - No base stats → messages are the only source.
 * - An input-only `cost: 0` context stub (`input > 0` with zero output/reasoning/cache/cost,
 *   no usage-bearing messages, and at least one completed tokenless replay row) is rejected
 *   in favor of message totals so ACP context-window occupancy never renders as uncached miss
 *   tokens, while preserving legitimate `cost: 0` input-only or pre-load sessions.
 * - A message source that exceeds the base in ANY additive field proves the
 *   base is stale/incomplete, so the whole message snapshot wins rather than
 *   mixing fields from two snapshots. An incomplete history can still provide
 *   that proof; a subset that does not exceed the base never displaces it.
 * - Assumes host `session.get().tokens` is billing-shaped (not context-only
 *   occupancy). This holds for prompt-dialect / dual-reporting ACP bridges,
 *   which accumulate `PromptResponse.usage` into `session.usage.updated` and
 *   skip zero-usage interrupted turns. In context / `usage_update` dialect
 *   (before any `PromptResponse.usage` arrives), `session.usage.updated` emits
 *   a single-step context snapshot instead; when message totals exceed it on
 *   any additive field (e.g. `output`/`cacheRead`), message totals still win.
 */
export function reconcileMainSessionSnapshot(
  base: SessionSnapshot,
  messageTotals: SessionSnapshot,
  messagesOrSummary: readonly AssistantMessage[] | HistoryUsageSummary,
): SessionSnapshot {
  if (!mainSessionHasStats(base)) return messageTotals
  if (isInputOnlyContextStub(base, messagesOrSummary)) return messageTotals
  const staleBase = ADDITIVE_SESSION_FIELDS.some(
    (field) => messageTotals[field] > base[field] + 1e-9,
  )
  return staleBase ? messageTotals : base
}

export function toSubAgentSummary(
  id: string,
  snap: SessionSnapshot,
  speed?: number,
  created?: number,
  contextTokens?: number,
): SubAgentSummary {
  const validCtx = validContextTokens(contextTokens)
  return {
    id,
    model: snap.model,
    providerID: snap.providerID,
    cost: snap.cost,
    input: snap.input,
    output: snap.output,
    reasoning: snap.reasoning,
    cacheRead: snap.cacheRead,
    cacheWrite: snap.cacheWrite,
    ...(validCtx !== undefined ? { contextTokens: validCtx } : {}),
    speed,
    created,
  }
}

export function aggregateSubAgents(subs: readonly SubAgentSummary[]): SessionSnapshot {
  const total = emptySessionSnapshot()
  for (const s of subs) {
    total.input += s.input
    total.output += s.output
    total.reasoning += s.reasoning
    total.cacheRead += s.cacheRead
    total.cacheWrite += s.cacheWrite
    total.cost += s.cost
  }
  return total
}

export function cacheHitRatio(cacheRead: number, input: number): number {
  const denom = cacheRead + input
  return denom > 0 ? cacheRead / denom : 0
}

export function subAgentHasStats(snap: SessionSnapshot): boolean {
  return (
    snap.cost > 0 ||
    snap.cacheRead > 0 ||
    snap.cacheWrite > 0 ||
    snap.input > 0 ||
    snap.output > 0 ||
    snap.reasoning > 0
  )
}

/**
 * Fill missing model / providerID from the last assistant message.
 * Session aggregates may have cost/tokens but lack model metadata;
 * this avoids losing pricing/display when session.get() is used.
 */
export function withModelFallback(
  snap: SessionSnapshot,
  messages: readonly AssistantMessage[],
): SessionSnapshot {
  if (snap.model && snap.providerID) return snap

  let model = snap.model
  let providerID = snap.providerID
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role !== "assistant") continue
    if (!model && m.modelID) model = m.modelID
    if (!providerID && m.providerID) providerID = m.providerID
    if (model && providerID) break
  }
  return model === snap.model && providerID === snap.providerID
    ? snap
    : { ...snap, model, providerID }
}

export function sidebarShouldShow(
  main: SessionSnapshot,
  subs: readonly SubAgentSummary[],
): boolean {
  return subs.length > 0 || mainSessionHasStats(main)
}

export type PerCallHitTrend = {
  hitPercent: number
  trendPercent: number
  hasTrend: boolean
  state: "steady" | "switch" | "warming"
}

export const UNKNOWN_LINEAGE_KEY = "unknown"

/** Assistant turns that represent an interactive, billable model call. */
export function isInteractiveAssistantMessage(msg: AssistantMessage): boolean {
  return msg.summary !== true && msg.agent !== "compaction"
}

/** Any positive token or cost field, including an input-only turn. */
export function messageHasUsage(msg: AssistantMessage): boolean {
  if (msg.role !== "assistant" || !isInteractiveAssistantMessage(msg)) return false
  const t = msg.tokens
  return (
    (t?.input ?? 0) > 0 ||
    (t?.output ?? 0) > 0 ||
    (t?.reasoning ?? 0) > 0 ||
    (t?.cache?.read ?? 0) > 0 ||
    (t?.cache?.write ?? 0) > 0 ||
    (msg.cost ?? 0) > 0
  )
}

const ABORTED_OR_ERROR_FINISHES = new Set(["error", "abort", "cancelled"])

export type HistoryUsageSummary = {
  hasUsage: boolean
  hasNonInputUsage: boolean
  hasContextTokens: boolean
  hasStickyWorthy: boolean
  hasCompletedTokenlessReplay: boolean
}

/** True when at least one interactive assistant message carries non-zero token or cost usage. */
export function hasMessageUsage(messages: readonly AssistantMessage[]): boolean {
  return messages.some(messageHasUsage)
}

/** True when a completed interactive assistant row carries neither tokens, cost, nor contextTokens (and did not fail/abort). */
export function isCompletedTokenlessReplay(msg: AssistantMessage): boolean {
  return (
    msg.role === "assistant" &&
    isInteractiveAssistantMessage(msg) &&
    msg.time?.completed !== undefined &&
    !messageHasUsage(msg) &&
    validContextTokens(msg.contextTokens) === undefined &&
    !ABORTED_OR_ERROR_FINISHES.has(msg.finish ?? "")
  )
}

/** Single-pass summary of interactive assistant usage/replay flags across a message list. */
export function summarizeHistoryUsage(messages: readonly AssistantMessage[]): HistoryUsageSummary {
  let hasUsage = false
  let hasNonInputUsage = false
  let hasContextTokens = false
  let hasCompletedTokenlessReplay = false

  for (const msg of messages) {
    if (msg.role !== "assistant" || !isInteractiveAssistantMessage(msg)) continue
    const nonInput = messageHasNonInputUsage(msg)
    const usage = nonInput || (msg.tokens?.input ?? 0) > 0
    const ctx = validContextTokens(msg.contextTokens) !== undefined
    if (nonInput) hasNonInputUsage = true
    if (usage) hasUsage = true
    if (ctx) hasContextTokens = true
    if (!usage && !ctx && msg.time?.completed !== undefined && !ABORTED_OR_ERROR_FINISHES.has(msg.finish ?? "")) {
      hasCompletedTokenlessReplay = true
    }
  }

  return {
    hasUsage,
    hasNonInputUsage,
    hasContextTokens,
    hasStickyWorthy: hasUsage || hasContextTokens,
    hasCompletedTokenlessReplay,
  }
}

/**
 * True when a session aggregate reports only `input` tokens at `cost: 0`
 * (e.g. ACP context window occupancy) with no usage-bearing messages and at
 * least one completed tokenless replay row corroborating the cold/stub state.
 */
export function isInputOnlyContextStub(
  base: SessionSnapshot,
  messagesOrSummary: readonly AssistantMessage[] | HistoryUsageSummary,
): boolean {
  if (
    base.input <= 0 ||
    base.output !== 0 ||
    base.reasoning !== 0 ||
    base.cacheRead !== 0 ||
    base.cacheWrite !== 0 ||
    base.cost !== 0
  ) {
    return false
  }
  const summary = Array.isArray(messagesOrSummary)
    ? summarizeHistoryUsage(messagesOrSummary)
    : (messagesOrSummary as HistoryUsageSummary)
  return !summary.hasUsage && summary.hasCompletedTokenlessReplay
}

/**
 * Usage that proves a call actually consumed or produced model output/cache.
 * Input-only rows can be replay stubs or aborted requests, so they must not
 * shadow a call with real cache/output metrics when selecting active metrics.
 */
export function messageHasNonInputUsage(msg: AssistantMessage): boolean {
  if (msg.role !== "assistant" || !isInteractiveAssistantMessage(msg)) return false
  const t = msg.tokens
  return (
    (t?.output ?? 0) > 0 ||
    (t?.reasoning ?? 0) > 0 ||
    (t?.cache?.read ?? 0) > 0 ||
    (t?.cache?.write ?? 0) > 0 ||
    (msg.cost ?? 0) > 0
  )
}

/**
 * Rows that drive the active Model/TTL and per-turn Hit: prefer non-input
 * usage, then any usage, then the interactive rows as-is. History keeps every
 * row; only these metric drivers are narrowed.
 */
export function selectMetricAssistantMessages(messages: readonly AssistantMessage[]): AssistantMessage[] {
  const interactive = messages.filter(
    (msg) => msg.role === "assistant" && isInteractiveAssistantMessage(msg),
  )
  const withNonInput = interactive.filter(messageHasNonInputUsage)
  if (withNonInput.length > 0) return withNonInput
  const withUsage = interactive.filter(messageHasUsage)
  if (withUsage.length > 0) return withUsage
  return interactive
}

export function messageLineageKey(msg: AssistantMessage): string {
  return msg.providerID && msg.modelID ? `${msg.providerID}:${msg.modelID}` : UNKNOWN_LINEAGE_KEY
}

export function compareAssistantMessages(a: AssistantMessage, b: AssistantMessage): number {
  const aCompleted = a.time?.completed ?? -Infinity
  const bCompleted = b.time?.completed ?? -Infinity
  if (aCompleted !== bCompleted) return aCompleted - bCompleted
  const aCreated = a.time?.created ?? -Infinity
  const bCreated = b.time?.created ?? -Infinity
  if (aCreated !== bCreated) return aCreated - bCreated
  return (a.id ?? a.messageID ?? "").localeCompare(b.id ?? b.messageID ?? "")
}

/**
 * Single-step context window occupancy for one assistant message: prefers a
 * valid positive explicit `contextTokens` over `input + cache.read + cache.write`.
 * Explicit `0`, negative, and non-finite values are rejected and do not override
 * the fallback.
 */
export function contextOccupancy(msg: AssistantMessage): number | undefined {
  return resolveContextTokens(
    msg.tokens?.input,
    msg.tokens?.cache?.read,
    msg.tokens?.cache?.write,
    msg.contextTokens,
  )
}

/**
 * Single-step context window occupancy of the chronologically latest interactive
 * assistant turn, preferring valid positive explicit `contextTokens` (including
 * zero-billing interrupted ACP turns) over `input + cache.read + cache.write`,
 * falling back to `fallback` when no turn has positive context.
 */
export function latestContextTokens(messages: readonly AssistantMessage[], fallback: number): number {
  let latestMsg: AssistantMessage | undefined
  let latestCtx = fallback
  for (const msg of messages) {
    if (!msg || msg.role !== "assistant" || !isInteractiveAssistantMessage(msg)) continue
    const ctx = contextOccupancy(msg)
    if (ctx === undefined) continue
    if (!latestMsg || compareAssistantMessages(latestMsg, msg) <= 0) {
      latestMsg = msg
      latestCtx = ctx
    }
  }
  return latestCtx
}

/** Single assistant turn hit % (0–100), or null if skipped / no denominator. */
export function perMessageHitPercent(msg: AssistantMessage): number | null {
  if (msg.role !== "assistant" || !isInteractiveAssistantMessage(msg)) return null
  const t = msg.tokens
  if (!t) return null
  const input = t.input ?? 0
  const read = t.cache?.read ?? 0
  const denom = read + input
  if (denom <= 0) return null
  return (read / denom) * 100
}

/**
 * Per-turn hit rates for the top Hit row (visual-cache).
 * Skips summary and compaction assistant messages — not full LLM pricing turns.
 */
export function computePerCallHitTrend(messages: readonly AssistantMessage[]): PerCallHitTrend {
  const calls = selectMetricAssistantMessages(messages)
    .slice()
    .sort(compareAssistantMessages)
    .map((msg) => ({
      msg,
      hit: perMessageHitPercent(msg),
    }))
    .filter((call) => call.hit !== null)
  const last = calls[calls.length - 1]
  if (!last) {
    return { hitPercent: 0, trendPercent: 0, hasTrend: false, state: "warming" }
  }
  const previous = calls[calls.length - 2]
  const hit = last.hit ?? 0
  const switched = Boolean(previous && messageLineageKey(last.msg) !== messageLineageKey(previous.msg))
  const state = !previous ? "warming" : switched ? "switch" : "steady"
  return {
    hitPercent: hit,
    trendPercent: previous && !switched ? hit - (previous.hit ?? 0) : 0,
    hasTrend: Boolean(previous && !switched),
    state,
  }
}

export function shortModelName(modelId: string): string {
  if (!modelId) return ""
  return modelId.includes("/") ? (modelId.split("/").pop() ?? modelId) : modelId
}
