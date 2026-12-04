/**
 * Instantaneous ("Now") generation speed.
 *
 * The turn averages in `token-speed.ts` divide a whole call's output by its whole
 * duration, so a stream that stalled several seconds ago keeps reporting the speed of
 * the fast part that came before. This tracker keeps a short buffer of
 * `(timestamp, characters arrived so far)` per in-flight message and reports only what
 * arrived inside the trailing window (1s): nothing arrives, nothing is reported.
 *
 * Two sources feed the buffer, and they never mix per message:
 *
 * - `addChars` — the length of the chunk carried by the `delta` event itself. Exact, and
 *   the preferred source: the parts store is rewritten by durable `text/reasoning.ended`
 *   values, and a rewrite read back as a longer string would look like a burst of tokens
 *   that never streamed.
 * - `sample` — the accumulated length read from `api.state.part()`, used only for
 *   messages whose deltas carried no payload (older hosts).
 *
 * Characters become tokens through a chars/token ratio learned from this session's
 * finished messages (`learn`); until the first one completes, the 4 chars ≈ 1 token
 * heuristic is used and the caller marks the number as an estimate.
 */

/** Trailing measurement window for the **Now** row. */
export const INSTANT_WINDOW_MS = 1000

/** Chars per token used until a finished message calibrates the real ratio. */
export const DEFAULT_CHARS_PER_TOKEN = 4

/** Tokenizers differ, but not by orders of magnitude — keep a bad sample harmless. */
const MIN_CHARS_PER_TOKEN = 1
const MAX_CHARS_PER_TOKEN = 12

/** Weight of the newest finished message in the learned ratio. */
const LEARN_ALPHA = 0.3

/** Samples older than `window × this` can never enter a window again. */
const SAMPLE_TTL_FACTOR = 4
const MAX_WINDOW_SAMPLES = 512

/** One buffer per in-flight message; older messages are evicted. */
const MAX_TRACKED_MESSAGES = 32

type Sample = { t: number; chars: number }

type Stream = {
  /** Measured from delta payloads; store read-backs are then ignored. */
  counted: boolean
  /** Characters arrived so far. */
  total: number
  samples: Sample[]
}

export type InstantSpeedTracker = {
  /** Add the size of the chunk that just arrived — call on every delta. */
  addChars: (messageID: string, chars: number, timestampMs?: number) => void
  /** Fallback: record the accumulated stream length from the parts store. */
  sample: (messageID: string, chars: number, timestampMs?: number) => void
  /** Whether the first chunk of a message has arrived (TTFT is over). */
  hasSample: (messageID: string) => boolean
  /** Characters measured for a message so far (0 when nothing was seen). */
  charsObserved: (messageID: string) => number
  /** Characters that arrived inside the trailing window; 0 while the stream is silent. */
  charsInWindow: (messageID: string, now: number, windowMs?: number) => number
  /** Tokens that arrived inside the trailing window; 0 while the stream is silent. */
  tokensInWindow: (messageID: string, now: number, windowMs?: number) => number
  /** Calibrate chars/token with a finished message (real token counts). */
  learn: (chars: number, tokens: number) => void
  /** False until the first finished message calibrated the ratio. */
  isCalibrated: () => boolean
  /** Chars per token currently used for the conversion. */
  charsPerToken: () => number
  /** Drop per-message buffers (session switch). The learned ratio survives. */
  reset: () => void
}

/** Linear estimate of the accumulated length at `t`, between two bracketing samples. */
function interpolate(prev: Sample, next: Sample, t: number): number {
  const span = next.t - prev.t
  if (span <= 0) return next.chars
  return prev.chars + (next.chars - prev.chars) * ((t - prev.t) / span)
}

export function createInstantSpeedTracker(): InstantSpeedTracker {
  const streams = new Map<string, Stream>()
  let ratio = DEFAULT_CHARS_PER_TOKEN
  let calibrated = false

  function stream(messageID: string): Stream {
    let entry = streams.get(messageID)
    if (!entry) {
      entry = { counted: false, total: 0, samples: [] }
      streams.set(messageID, entry)
      if (streams.size > MAX_TRACKED_MESSAGES) {
        const oldest = streams.keys().next()
        if (!oldest.done) streams.delete(oldest.value)
      }
    }
    return entry
  }

  /** Append one observation; accumulated length never goes backwards. */
  function push(entry: Stream, chars: number, at: number): void {
    const last = entry.samples[entry.samples.length - 1]
    const value = last ? Math.max(chars, last.chars) : chars
    entry.total = Math.max(entry.total, value)
    if (last && last.t === at) {
      entry.samples[entry.samples.length - 1] = { t: at, chars: value }
    } else {
      entry.samples.push({ t: at, chars: value })
      if (entry.samples.length > MAX_WINDOW_SAMPLES) {
        entry.samples.splice(0, entry.samples.length - MAX_WINDOW_SAMPLES)
      }
    }
    // Keep the newest sample at or before the window start as the base, drop the rest.
    const cutoff = at - INSTANT_WINDOW_MS * SAMPLE_TTL_FACTOR
    while (entry.samples.length > 2 && entry.samples[1].t < cutoff) entry.samples.shift()
  }

  function addChars(messageID: string, chars: number, timestampMs = Date.now()): void {
    if (!messageID || !(chars > 0)) return
    const entry = stream(messageID)
    entry.counted = true
    push(entry, entry.total + chars, timestampMs)
  }

  function sample(messageID: string, chars: number, timestampMs = Date.now()): void {
    // `chars === 0` means the parts store is still empty (TTFT wait) or unavailable:
    // not a sample, so the message stays in warmup instead of claiming a measured 0.
    if (!messageID || !(chars > 0)) return
    const entry = stream(messageID)
    // Payload counting is exact; a store rewrite is not, and would fake a burst.
    if (entry.counted) return
    push(entry, chars, timestampMs)
  }

  function hasSample(messageID: string): boolean {
    return (streams.get(messageID)?.samples.length ?? 0) > 0
  }

  function charsObserved(messageID: string): number {
    return streams.get(messageID)?.total ?? 0
  }

  function charsInWindow(messageID: string, now: number, windowMs = INSTANT_WINDOW_MS): number {
    const samples = streams.get(messageID)?.samples
    if (!samples?.length) return 0
    const head = samples[samples.length - 1]
    const from = now - windowMs
    // Silent for the whole window: the last sample is older than the window start.
    if (head.t <= from) return 0
    let base = 0
    for (let i = samples.length - 1; i >= 0; i--) {
      if (samples[i].t > from) continue
      const next = samples[i + 1]
      base = next ? interpolate(samples[i], next, from) : samples[i].chars
      break
    }
    return Math.max(0, head.chars - base)
  }

  function tokensInWindow(messageID: string, now: number, windowMs = INSTANT_WINDOW_MS): number {
    const chars = charsInWindow(messageID, now, windowMs)
    if (chars <= 0) return 0
    return chars / ratio
  }

  function learn(chars: number, tokens: number): void {
    if (!(chars > 0) || !(tokens > 0)) return
    const observed = Math.min(MAX_CHARS_PER_TOKEN, Math.max(MIN_CHARS_PER_TOKEN, chars / tokens))
    ratio = calibrated ? ratio * (1 - LEARN_ALPHA) + observed * LEARN_ALPHA : observed
    calibrated = true
  }

  function reset(): void {
    streams.clear()
  }

  return {
    addChars,
    sample,
    hasSample,
    charsObserved,
    charsInWindow,
    tokensInWindow,
    learn,
    isCalibrated: () => calibrated,
    charsPerToken: () => ratio,
    reset,
  }
}
