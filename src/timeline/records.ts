import { isFiniteNonNegative, validContextTokens } from "../context-tokens.ts"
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

const isOptionalString = (value: unknown): value is string | undefined =>
  value === undefined || typeof value === "string"

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value)

/**
 * Validate a parsed JSONL row against the `LlmCallRecord` wire contract before
 * merging or mapping so corrupt/partial lines cannot clobber valid rows or
 * inject non-string fields downstream.
 */
export function parseTimelineRecord(raw: unknown): LlmCallRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (r.schema !== 1) return null
  if (typeof r.sessionId !== "string" || r.sessionId.length === 0) return null
  if (typeof r.rootSessionId !== "string") return null
  if (r.scope !== "main" && r.scope !== "child") return null
  if (typeof r.created !== "string" || !Number.isFinite(Date.parse(r.created))) return null
  if (typeof r.messageKey !== "string") return null
  if (!isOptionalString(r.modelId) || !isOptionalString(r.providerId)) return null
  if (!isOptionalString(r.completedAt) || !isOptionalString(r.finish) || !isOptionalString(r.recordedAt)) {
    return null
  }
  if (r.ttftSource !== undefined && typeof r.ttftSource !== "string") return null
  for (const field of ["input", "output", "reasoning", "cacheRead", "cacheWrite", "cost"] as const) {
    if (!isFiniteNumber(r[field])) return null
  }
  if (r.durationMs !== undefined && !isFiniteNumber(r.durationMs)) return null
  if (r.ttftMs !== undefined && !isFiniteNumber(r.ttftMs)) return null
  if (r.contextTokens !== undefined && typeof r.contextTokens !== "number") return null
  return raw as LlmCallRecord
}

function messageIdFromRecord(record: LlmCallRecord, createdMs: number): string | undefined {
  if (typeof record.messageKey !== "string" || record.messageKey.length === 0) return undefined
  const prefix = `${record.sessionId}:`
  if (!record.messageKey.startsWith(prefix)) return undefined
  const modelId = typeof record.modelId === "string" ? record.modelId : ""
  // Fallback keys synthesized by `messageKeyFor` when no ID existed must stay ID-less
  // so `messageIdentity` matches server rows instead of double-counting.
  if (record.messageKey === `${record.sessionId}:${createdMs}:${modelId}`) return undefined
  return record.messageKey.slice(prefix.length) || undefined
}

const finiteNonNegativeOrZero = (value: unknown): number =>
  isFiniteNonNegative(value) ? value : 0

/** Map a persisted timeline JSONL row back into the plugin's internal `AssistantMessage` contract. */
export function recordToAssistantMessage(record: LlmCallRecord): AssistantMessage | null {
  if (typeof record.sessionId !== "string" || record.sessionId.length === 0) return null
  if (typeof record.created !== "string") return null
  const created = Date.parse(record.created)
  if (!Number.isFinite(created)) return null

  let completed: number | undefined
  if (typeof record.completedAt === "string") {
    const parsed = Date.parse(record.completedAt)
    if (Number.isFinite(parsed)) completed = parsed
  } else if (
    record.isComplete &&
    typeof record.durationMs === "number" &&
    Number.isFinite(record.durationMs) &&
    record.durationMs >= 0
  ) {
    completed = created + record.durationMs
  }

  const id = messageIdFromRecord(record, created)
  const modelId = typeof record.modelId === "string" && record.modelId.length > 0 ? record.modelId : undefined
  const providerId =
    typeof record.providerId === "string" && record.providerId.length > 0 ? record.providerId : undefined
  const finish = typeof record.finish === "string" && record.finish.length > 0 ? record.finish : undefined
  const isSummary = record.skippedForMetrics ?? record.skippedForHit
  const contextTokens = validContextTokens(record.contextTokens)

  return {
    ...(id ? { id, messageID: id } : {}),
    role: "assistant",
    sessionID: record.sessionId,
    ...(modelId ? { modelID: modelId } : {}),
    ...(providerId ? { providerID: providerId } : {}),
    ...(isSummary ? { summary: true } : {}),
    ...(finish ? { finish } : {}),
    cost: finiteNonNegativeOrZero(record.cost),
    time: completed !== undefined ? { created, completed } : { created },
    tokens: {
      input: finiteNonNegativeOrZero(record.input),
      output: finiteNonNegativeOrZero(record.output),
      reasoning: finiteNonNegativeOrZero(record.reasoning),
      cache: {
        read: finiteNonNegativeOrZero(record.cacheRead),
        write: finiteNonNegativeOrZero(record.cacheWrite),
      },
    },
    ...(contextTokens !== undefined ? { contextTokens } : {}),
  }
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
