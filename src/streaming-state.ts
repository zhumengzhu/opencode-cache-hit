import type { AssistantMessage } from "./types.ts"
import { formatInstantSpeed, formatInstantTpot } from "./token-speed.ts"
import type { InstantSpeedTracker } from "./instant-speed.ts"

export type StreamingPhase = "idle" | "warmup" | "active"

/** Shown in the **Now** row: what the trailing window measured, and how far to trust it. */
export type StreamingNow = {
  phase: StreamingPhase
  /** Tokens produced inside the trailing window (tok/s); 0 while nothing is generated. */
  speed: number
  /** A finished message calibrated chars→tokens, so the number is not a `~` estimate. */
  exact: boolean
}

/** Shown when the request is in flight but no token has arrived yet (TTFT wait). */
export const STREAMING_NO_DATA = "—"

export const initialStreamingNow = (): StreamingNow => ({
  phase: "idle",
  speed: 0,
  exact: false,
})

export type StreamingNowTone = "live" | "idle"

export function formatStreamingNowDisplay(
  phase: StreamingPhase,
  speed: number,
  idleLabel: string,
  useTps = false,
  exact = false,
): { value: string; tone: StreamingNowTone } {
  switch (phase) {
    case "idle":
      return { value: idleLabel, tone: "idle" }
    case "warmup":
      return { value: STREAMING_NO_DATA, tone: "live" }
    case "active": {
      const val = useTps ? formatInstantSpeed(speed) : formatInstantTpot(speed)
      // Only the chars→tokens conversion is estimated; a silent window (0) is exact.
      const prefix = !exact && speed > 0 && !val.startsWith("<") ? "~" : ""
      return { value: prefix + val, tone: "live" }
    }
  }
}

function inFlightAssistant(messages: AssistantMessage[]): AssistantMessage | undefined {
  if (!messages.length) return undefined
  const last = messages[messages.length - 1]
  if (last.role !== "assistant" || last.time?.completed) return undefined
  return last
}

/**
 * Measure the in-flight assistant message over the trailing window (see
 * `instant-speed.ts`), so **Now** is the speed of the last second only:
 *
 * - `warmup` — request running, no stream sample yet (TTFT wait) → `—`
 * - `active` — streaming; 0 whenever the last second brought no output → `0 tok/s`
 * - `idle`   — nothing in flight → the idle label
 *
 * There is deliberately no post-stream "hold": when the model stops generating, the
 * number stops with it.
 */
export function measureStreamingNow(input: {
  messages: AssistantMessage[]
  speed: InstantSpeedTracker
  now: number
}): StreamingNow {
  const exact = input.speed.isCalibrated()
  const inFlight = inFlightAssistant(input.messages)
  const messageID = inFlight?.id ?? inFlight?.messageID
  if (!inFlight || !messageID) return { phase: "idle", speed: 0, exact }
  if (!input.speed.hasSample(messageID)) return { phase: "warmup", speed: 0, exact }
  return { phase: "active", speed: input.speed.tokensInWindow(messageID, input.now), exact }
}
