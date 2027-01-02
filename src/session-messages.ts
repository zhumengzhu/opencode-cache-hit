import type { AssistantMessage, TuiApi } from "./types.ts"
import { validContextTokens } from "./context-tokens.ts"
import {
  hasMessageUsage,
  isCompletedTokenlessReplay,
  isInteractiveAssistantMessage,
  messageHasNonInputUsage,
  messageHasUsage as messageUsesUsage,
} from "./stats.ts"

export { hasMessageUsage } from "./stats.ts"

/** Requested history size; the API has no total-count field, so keep it well above the TUI mirror cap. */
export const SESSION_MESSAGE_LIMIT = 10_000

/** TUI state mirror caps at 100 most recent messages; at that size the history may be incomplete. */
export const TUI_MIRROR_LIMIT = 100

/** Hard cap on retained sticky messages per session and sessions per TuiApi. */
export const STICKY_MESSAGE_LIMIT = 500
export const STICKY_SESSION_LIMIT = 100

/**
 * `pending` rows were observed locally (live event or TUI mirror) and have not
 * yet been seen in a direct history response. ACP can omit or flatten those
 * rows when replaying history, so pending rows survive a snapshot that lacks
 * them. Once a direct response confirms an id, a later complete snapshot owns
 * membership and can remove it.
 */
export type StickyHistoryEntry = {
  message: AssistantMessage
  pending: boolean
}

export type StickySessionState = {
  entries: Map<string, StickyHistoryEntry>
  /** Removed message ids are tombstoned so an older in-flight response cannot revive them. */
  removed: Set<string>
}

export type StickyHistoryStore = Map<string, StickySessionState>

type StickyLimits = {
  maxSessions?: number
  maxMessages?: number
  /** Optional disk-rehydrated messages merged as confirmed (`pending: false`) without resurrecting deletions on complete snapshots. */
  backfill?: readonly AssistantMessage[]
}

function publishSession(
  store: StickyHistoryStore,
  sessionId: string,
  session: StickySessionState,
  maxSessions: number,
): void {
  store.delete(sessionId)
  if (session.entries.size > 0 || session.removed.size > 0) {
    store.set(sessionId, session)
  }
  while (store.size > maxSessions) {
    const oldest = store.keys().next().value
    if (oldest === undefined) return
    store.delete(oldest)
  }
}

function messageTimestamp(msg: AssistantMessage): number {
  return msg.time?.completed ?? msg.time?.created ?? -Infinity
}

/** Evidence tier: non-input usage > input-only usage > no usage. */
function messageUsageTier(msg: AssistantMessage): 0 | 1 | 2 {
  if (messageHasNonInputUsage(msg)) return 2
  return messageUsesUsage(msg) ? 1 : 0
}

function messageHasContextTokens(msg: AssistantMessage): boolean {
  return validContextTokens(msg.contextTokens) !== undefined
}

export function messageIsStickyWorthy(msg: AssistantMessage): boolean {
  return messageUsesUsage(msg) || messageHasContextTokens(msg)
}

/** Compare usage evidence tier first, then valid explicit `contextTokens`. */
function compareMessageEvidence(a: AssistantMessage, b: AssistantMessage): number {
  const tierDiff = messageUsageTier(a) - messageUsageTier(b)
  if (tierDiff !== 0) return tierDiff
  return Number(messageHasContextTokens(a)) - Number(messageHasContextTokens(b))
}

function messageIdentity(msg: AssistantMessage): string {
  const id = msg.id ?? msg.messageID
  if (id) return id
  return `${msg.time?.created ?? ""}|${msg.modelID ?? ""}|${msg.providerID ?? ""}`
}

function chooseLiveMessage(
  current: AssistantMessage,
  candidate: AssistantMessage,
): AssistantMessage {
  const evidenceDiff = compareMessageEvidence(candidate, current)
  if (evidenceDiff !== 0) return evidenceDiff > 0 ? candidate : current
  if (messageTimestamp(candidate) < messageTimestamp(current)) return current
  // Live events arrive in order; equal timestamps mean the latest event wins.
  return candidate
}

function chooseSnapshotMessage(
  loaded: AssistantMessage,
  cached: AssistantMessage,
): AssistantMessage {
  const evidenceDiff = compareMessageEvidence(cached, loaded)
  if (evidenceDiff !== 0) return evidenceDiff > 0 ? cached : loaded
  const loadedTime = messageTimestamp(loaded)
  const cachedTime = messageTimestamp(cached)
  if (loadedTime !== cachedTime) return loadedTime > cachedTime ? loaded : cached
  // A server snapshot wins ties against a cached row with equal facts.
  return loaded
}

function sortHistoryMessages(messages: AssistantMessage[]): AssistantMessage[] {
  return messages.sort((a, b) => {
    const byCreated = (a.time?.created ?? 0) - (b.time?.created ?? 0)
    if (byCreated !== 0) return byCreated
    return messageIdentity(a).localeCompare(messageIdentity(b))
  })
}

function isInputOnlyMessage(msg: AssistantMessage): boolean {
  const t = msg.tokens
  return (
    msg.role === "assistant" &&
    isInteractiveAssistantMessage(msg) &&
    (t?.input ?? 0) > 0 &&
    !messageHasNonInputUsage(msg)
  )
}

function enforceMessageLimit(session: StickySessionState, maxMessages: number): void {
  if (session.entries.size <= maxMessages) return
  const entries = [...session.entries.entries()]
  // Retain locally observed rows first; otherwise evict the oldest snapshot rows.
  entries.sort((a, b) => {
    if (a[1].pending !== b[1].pending) return a[1].pending ? 1 : -1
    return messageTimestamp(a[1].message) - messageTimestamp(b[1].message)
  })
  for (let i = 0; i < entries.length - maxMessages; i++) {
    session.entries.delete(entries[i][0])
  }
}

export function mergeHistoryMessage(
  messages: readonly AssistantMessage[],
  update: AssistantMessage,
): AssistantMessage[] {
  const key = messageIdentity(update)
  const next = [...messages]
  const index = next.findIndex((message) => messageIdentity(message) === key)
  if (index >= 0) {
    next[index] = chooseLiveMessage(next[index], update)
  } else {
    next.push(update)
  }
  return sortHistoryMessages(next)
}

/**
 * Local rows (live events and the TUI mirror) form the pending overlay. This
 * preview never prunes: only a direct history response owns membership.
 */
export function previewStickyHistory(
  store: StickyHistoryStore,
  sessionId: string,
  mirror: readonly AssistantMessage[],
  limits: StickyLimits = {},
): AssistantMessage[] {
  if (!sessionId) return sortHistoryMessages([...mirror])
  const existing = store.get(sessionId)
  const session: StickySessionState = {
    entries: new Map(existing?.entries ?? []),
    removed: new Set(existing?.removed ?? []),
  }
  const output = new Map<string, AssistantMessage>()
  for (const row of mirror) {
    const key = messageIdentity(row)
    if (!session.removed.has(key)) output.set(key, row)
  }

  for (const [key, entry] of session.entries) {
    const loaded = output.get(key)
    output.set(key, loaded ? chooseSnapshotMessage(loaded, entry.message) : entry.message)
  }

  for (const row of mirror) {
    if (row.role !== "assistant" || !isInteractiveAssistantMessage(row)) continue
    // Weak input-only/zero-usage rows stay in the preview, but only mature rows
    // (or rows carrying valid contextTokens) become sticky. A direct snapshot
    // decides whether weak server rows are real.
    if (!messageHasNonInputUsage(row) && !messageHasContextTokens(row)) continue
    const key = messageIdentity(row)
    if (session.removed.has(key)) continue
    const entry = session.entries.get(key)
    if (!entry) {
      session.entries.set(key, { message: row, pending: true })
    } else if (entry.pending) {
      session.entries.set(key, { message: chooseLiveMessage(entry.message, row), pending: true })
    }
  }

  enforceMessageLimit(session, limits.maxMessages ?? STICKY_MESSAGE_LIMIT)
  publishSession(store, sessionId, session, limits.maxSessions ?? STICKY_SESSION_LIMIT)
  return sortHistoryMessages([...output.values()])
}

/**
 * Merge one direct history response with locally observed rows.
 *
 * - A complete response removes confirmed rows it no longer contains.
 * - Pending rows survive absence, because ACP replay can omit a live turn.
 * - Matching ids keep the usage-bearing/newer row, and a snapshot confirms it.
 * - A server input-only row newer than a cached mature row is treated as a
 *   replay stub and does not enter the merged metric history. Tokenless rows
 *   are retained: they can be real failed calls, and metric selection already
 *   prevents them from shadowing the active lineage.
 */
export function reconcileStickyHistory(
  store: StickyHistoryStore,
  sessionId: string,
  loaded: readonly AssistantMessage[],
  complete: boolean,
  limits: StickyLimits = {},
): AssistantMessage[] {
  if (!sessionId) return sortHistoryMessages([...loaded])
  const existing = store.get(sessionId)
  const session: StickySessionState = {
    entries: new Map(existing?.entries ?? []),
    removed: new Set(existing?.removed ?? []),
  }
  const visibleLoaded = loaded.filter((row) => !session.removed.has(messageIdentity(row)))
  const backfillByKey = new Map<string, AssistantMessage>()
  for (const row of limits.backfill ?? []) {
    if (row.role !== "assistant" || !isInteractiveAssistantMessage(row) || !messageIsStickyWorthy(row)) {
      continue
    }
    const key = messageIdentity(row)
    if (session.removed.has(key)) continue
    const prev = backfillByKey.get(key)
    backfillByKey.set(key, prev ? chooseSnapshotMessage(prev, row) : row)
  }

  // Enrich loaded rows from timeline backfill first so tokenless server rows
  // gain disk usage before stub filtering and never outrank mature rows.
  const enrichedLoaded = visibleLoaded.map((row) => {
    const key = messageIdentity(row)
    const diskRow = backfillByKey.get(key)
    if (!diskRow) return row
    const existing = session.entries.get(key)
    // Prefer richer disk facts over tokenless server rows; if an in-memory row
    // already holds equal evidence, let step below preserve live ties.
    const merged = chooseSnapshotMessage(row, diskRow)
    return existing && compareMessageEvidence(existing.message, merged) >= 0 && messageTimestamp(existing.message) >= messageTimestamp(merged)
      ? row
      : merged
  })

  // When a complete snapshot still holds unmatched completed tokenless replay rows
  // or only unmatched input-only context stubs (e.g. ACP `msg_rep_a_*` synthetic IDs
  // that do not match persisted live `msg_*` timeline IDs or cached entries), retain
  // unmatched disk backfill rows. Normal complete snapshots still prune offline deletes.
  const resolvedRow = (row: AssistantMessage): AssistantMessage => {
    const entry = session.entries.get(messageIdentity(row))
    return entry ? chooseSnapshotMessage(row, entry.message) : row
  }
  const hasUnmatchedReplay =
    enrichedLoaded.some((row) => isCompletedTokenlessReplay(resolvedRow(row))) ||
    (enrichedLoaded.some((row) => isInputOnlyMessage(resolvedRow(row))) &&
      !enrichedLoaded.some((row) => messageHasNonInputUsage(resolvedRow(row))))
  const allowUnmatchedBackfill = !complete || hasUnmatchedReplay

  const rawLoadedByKey = new Map<string, AssistantMessage>()
  for (const row of enrichedLoaded) rawLoadedByKey.set(messageIdentity(row), row)
  let newestMatureTime = [...session.entries.entries()].reduce((latest, [key, entry]) => {
    if (!messageHasNonInputUsage(entry.message)) return latest
    if (!entry.pending && !rawLoadedByKey.has(key)) return latest
    return Math.max(latest, messageTimestamp(entry.message))
  }, -Infinity)
  for (const row of enrichedLoaded) {
    if (messageHasNonInputUsage(row)) {
      newestMatureTime = Math.max(newestMatureTime, messageTimestamp(row))
    }
  }
  if (allowUnmatchedBackfill) {
    for (const [key, diskRow] of backfillByKey) {
      if (!rawLoadedByKey.has(key) && messageHasNonInputUsage(diskRow)) {
        newestMatureTime = Math.max(newestMatureTime, messageTimestamp(diskRow))
      }
    }
  }

  const accepted = enrichedLoaded.filter((row) => {
    if (!isInputOnlyMessage(row) || newestMatureTime === -Infinity) return true
    if (messageTimestamp(row) <= newestMatureTime) return true
    // A known id is not a replay stub: let the normal same-id comparison keep
    // the richer cached row. Only unmatched input-only snapshots are suspect.
    return session.entries.has(messageIdentity(row))
  })
  const loadedByKey = new Map<string, AssistantMessage>()
  for (const row of accepted) loadedByKey.set(messageIdentity(row), row)

  const output = new Map<string, AssistantMessage>(loadedByKey)
  for (const [key, entry] of [...session.entries.entries()]) {
    const loadedRow = loadedByKey.get(key)
    if (loadedRow) {
      const chosen = chooseSnapshotMessage(loadedRow, entry.message)
      output.set(key, chosen)
      if (chosen.role === "assistant" && isInteractiveAssistantMessage(chosen) && messageIsStickyWorthy(chosen)) {
        session.entries.set(key, { message: chosen, pending: false })
      } else {
        session.entries.delete(key)
      }
    } else if (complete && !entry.pending) {
      session.entries.delete(key)
    } else {
      output.set(key, entry.message)
    }
  }

  for (const row of accepted) {
    if (row.role !== "assistant" || !isInteractiveAssistantMessage(row)) continue
    if (!messageIsStickyWorthy(row)) continue
    const key = messageIdentity(row)
    if (!session.entries.has(key)) session.entries.set(key, { message: row, pending: false })
  }

  if (allowUnmatchedBackfill) {
    // Incomplete snapshots (capped direct pages or mirror fallbacks) and complete
    // snapshots carrying unmatched tokenless/input-only replay rows retain disk-only
    // rows absent from `loaded`, confirmed as `pending: false` so a subsequent
    // non-replay complete snapshot can still prune offline deletions.
    for (const [key, diskRow] of backfillByKey) {
      if (loadedByKey.has(key)) continue
      const existing = session.entries.get(key)
      if (existing) {
        const chosen = chooseSnapshotMessage(existing.message, diskRow)
        output.set(key, chosen)
        session.entries.set(key, { message: chosen, pending: existing.pending })
      } else {
        output.set(key, diskRow)
        session.entries.set(key, { message: diskRow, pending: false })
      }
    }
  }

  enforceMessageLimit(session, limits.maxMessages ?? STICKY_MESSAGE_LIMIT)
  publishSession(store, sessionId, session, limits.maxSessions ?? STICKY_SESSION_LIMIT)
  return sortHistoryMessages([...output.values()])
}

/** Record a live assistant event; any usage shape is retained while pending. */
export function recordLiveStickyMessage(
  store: StickyHistoryStore,
  sessionId: string,
  msg: AssistantMessage,
  limits: StickyLimits = {},
): void {
  if (!sessionId || msg.role !== "assistant" || !isInteractiveAssistantMessage(msg)) return
  const existing = store.get(sessionId)
  const session: StickySessionState = {
    entries: new Map(existing?.entries ?? []),
    removed: new Set(existing?.removed ?? []),
  }
  const key = messageIdentity(msg)
  if (session.removed.has(key)) return
  const entry = session.entries.get(key)
  const message = entry ? chooseLiveMessage(entry.message, msg) : msg
  session.entries.delete(key)
  session.entries.set(key, { message, pending: entry?.pending ?? true })
  enforceMessageLimit(session, limits.maxMessages ?? STICKY_MESSAGE_LIMIT)
  publishSession(store, sessionId, session, limits.maxSessions ?? STICKY_SESSION_LIMIT)
}

export function getStickyHistory(
  store: StickyHistoryStore,
  sessionId: string,
): AssistantMessage[] | undefined {
  const session = store.get(sessionId)
  return session && session.entries.size > 0
    ? sortHistoryMessages([...session.entries.values()].map((entry) => entry.message))
    : undefined
}

export function invalidateStickyHistory(store: StickyHistoryStore, sessionId: string): void {
  store.delete(sessionId)
}

export function invalidateStickyMessage(
  store: StickyHistoryStore,
  sessionId: string,
  messageID: string,
): void {
  const existing = store.get(sessionId)
  const session: StickySessionState = {
    entries: new Map(existing?.entries ?? []),
    removed: new Set(existing?.removed ?? []),
  }
  session.removed.add(messageID)
  for (const [key, entry] of session.entries) {
    if (
      key === messageID ||
      entry.message.id === messageID ||
      entry.message.messageID === messageID
    ) {
      session.removed.add(key)
      session.entries.delete(key)
    }
  }
  while (session.removed.size > STICKY_MESSAGE_LIMIT) {
    const oldest = session.removed.values().next().value
    if (oldest === undefined) break
    session.removed.delete(oldest)
  }
  publishSession(store, sessionId, session, STICKY_SESSION_LIMIT)
}

export type SessionMessageLoadStatus = "complete" | "capped" | "unavailable"

export type SessionMessageLoadResult = {
  messages: AssistantMessage[]
  status: SessionMessageLoadStatus
  source: "direct" | "mirror"
  reason?: "missing-client" | "request-failed"
}

/** Only a complete direct response may prune confirmed history rows. */
export function isCompleteDirectHistory(result: SessionMessageLoadResult): boolean {
  return result.source === "direct" && result.status === "complete"
}

/** A mirror below its cap covers the whole session; only a full mirror may be truncated. */
function fallbackResult(
  fallback: readonly AssistantMessage[],
  reason: "missing-client" | "request-failed",
): SessionMessageLoadResult {
  const messages = [...fallback]
  if (messages.length < TUI_MIRROR_LIMIT) {
    return { messages, status: "complete", source: "mirror" }
  }
  return { messages, status: "unavailable", source: "mirror", reason }
}

/**
 * Load full session history through the version-neutral client contract; the
 * response is already typed (`SessionMessagesPage`), so only failure and
 * mirror-cap fallbacks remain here.
 */
export async function loadSessionMessages(opts: {
  client: Pick<TuiApi["client"]["session"], "messages">
  sessionId: string
  fallback: readonly AssistantMessage[]
  limit?: number
}): Promise<SessionMessageLoadResult> {
  const request = opts.client.messages
  if (!request) {
    return fallbackResult(opts.fallback, "missing-client")
  }
  try {
    const page = await request(opts.sessionId, opts.limit ?? SESSION_MESSAGE_LIMIT)
    return { messages: page.messages, status: page.complete ? "complete" : "capped", source: "direct" }
  } catch {
    return fallbackResult(opts.fallback, "request-failed")
  }
}
