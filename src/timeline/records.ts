import { validContextTokens } from "../context-tokens.ts"
import { generationDurationMs, timingFromAssistantMessage } from "../message-timing.ts"
import { isInteractiveAssistantMessage, perMessageHitPercent } from "../stats.ts"
import type { AssistantMessage } from "../types.ts"
import type { LlmCallRecord } from "./types.ts"
import type { ToolDurationRecord } from "../tool-timing.ts"
import { PLUGIN_VERSION } from "../version.ts"

/** Convert milliseconds timestamp to ISO 8601 with local timezone offset. */
export function msToISOString(ms: number): string {
  const d = new Date(ms)
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? "+" : "-"
  const hh = String(Math.floor(Math.abs(off) / 60)).padStart(2, "0")
  const mm = String(Math.abs(off) % 60).padStart(2, "0")
  const pad = (n: number, len = 2) => String(n).padStart(len, "0")
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `.${pad(d.getMilliseconds(), 3)}${sign}${hh}:${mm}`
  )
}

export function messageKeyFor(msg: AssistantMessage, sessionId: string): string {
  const id = msg.id ?? msg.messageID
  if (typeof id === "string" && id.length > 0) return `${sessionId}:${id}`
  const created = msg.time?.created ?? 0
  return `${sessionId}:${created}:${msg.modelID ?? ""}`
}

export function assistantMessageToRecord(
  msg: AssistantMessage,
  sessionId: string,
  rootSessionId: string,
  scope: "main" | "child",
  recordedAt: number,
  firstPartTime?: number,
  ttftSource?: "sdk" | "tui",
  toolDurations?: ToolDurationRecord[],
  itlP50?: number,
  itlP90?: number,
  itlCount?: number,
): LlmCallRecord | null {
  if (msg.role !== "assistant") return null
  const timing = timingFromAssistantMessage(msg)
  if (!timing) return null
  const t = msg.tokens ?? {}
  const skippedForMetrics = !isInteractiveAssistantMessage(msg)
  const output = t.output ?? 0
  const reasoning = t.reasoning ?? 0
  const tokens = output + reasoning
  const ttftMs = firstPartTime !== undefined && firstPartTime > timing.created
    ? firstPartTime - timing.created
    : undefined
  const genTimeMs = generationDurationMs(timing, firstPartTime)
  const tps = genTimeMs !== undefined && genTimeMs > 0 && tokens > 0
    ? (tokens / genTimeMs) * 1000
    : undefined
  const tpot = genTimeMs !== undefined && genTimeMs >= 500 && tokens > 1
    ? genTimeMs / (tokens - 1)
    : undefined
  const contextTokens = validContextTokens(msg.contextTokens)
  return {
    schema: 1,
    producer: `opencode/${PLUGIN_VERSION}`,
    recordedAt: msToISOString(recordedAt),
    sessionId,
    rootSessionId,
    scope,
    messageKey: messageKeyFor(msg, sessionId),
    modelId: msg.modelID ?? "",
    providerId: msg.providerID ?? "",
    created: msToISOString(timing.created),
    completedAt: timing.completedAt !== undefined ? msToISOString(timing.completedAt) : undefined,
    durationMs: timing.durationMs,
    isComplete: timing.isComplete,
    input: t.input ?? 0,
    output,
    reasoning: t.reasoning ?? 0,
    cacheRead: t.cache?.read ?? 0,
    cacheWrite: t.cache?.write ?? 0,
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    cost: msg.cost ?? 0,
    hitPercent: perMessageHitPercent(msg),
    skippedForHit: skippedForMetrics,
    skippedForMetrics,
    ttftMs,
    ttftSource,
    tps,
    tpot,
    itlP50,
    itlP90,
    itlCount,
    finish: msg.finish,
    toolDurations,
  }
}
