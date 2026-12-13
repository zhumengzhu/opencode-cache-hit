# Token Speed Sidebar — Design

Feature: display **token generation speed** in the sidebar panel as **TPOT** (ms per output token), alongside existing cache hit rate / token / cost metrics.

> **Event names**: this document uses the plugin's internal event contract (`TuiEvent` in `src/types.ts`): `part` / `message` / `delta` / `tick`. OpenCode 1 and OpenCode 2 source events are mapped onto it in `v1-map.ts` / `v2/adapter.ts`; see [design.md § Event mapping](./design.md#event-mapping).

## 1. Reference: MiMo-Code sidebar

MiMo-Code's TUI sidebar displays speed using two modes:
- **Streaming**: char-based heuristic (4 chars ≈ 1 token), polled periodically; displayed as ms/tok via `1000 / speed` conversion
- **Completed**: real token counts from `StepFinishPart.tokens`, displayed as TPOT (ms/token)

---

## 2. Features

### Completed-call speed (TPOT)

Display **TPOT** (Time Per Output Token, ms/token) for finished LLM calls using real token counts. TPOT follows the industry-standard formula:

```
TPOT = generationMs / (output_tokens + reasoning_tokens - 1)
```

The `-1` excludes the first token (captured separately by TTFT). When `firstPartTime` is tracked, `generationMs = completedAt - firstPartTime` (excludes TTFT); otherwise it falls back to full turn duration (`completed - created`).

**Edge cases:**
- `output + reasoning <= 1`: TPOT is undefined (industry standard — single token has no inter-token interval)
- `generationMs < 500ms`: TPOT is undefined (noise floor)

**Numerator includes reasoning tokens** — reasoning is model decode output, so it counts toward generation speed.

### Real-time streaming speed

**Now** measures the **trailing 1-second window only**. Every `delta` event contributes the
length of the chunk it carries (`src/instant-speed.ts`), and the window boundary is
interpolated between the two samples that bracket it — so the number is the speed of the
last second, not of the whole call. Nothing arrives inside the window → `0`.

Window characters are converted to tokens with a chars/token ratio **learned from this
session's finished messages** (their real token counts). Until the first one completes,
the 4 chars ≈ 1 token heuristic is used and the value carries a `~` prefix.

**Now** row states:

| State | Display | Color |
|-------|---------|-------|
| Idle (no stream) | `·` | muted |
| Warmup (in flight, no token yet — TTFT wait, or `api.state.part()` unavailable) | `—` | success |
| Active, silent last second (tool call, thinking gap) | `0 tok/s` (tps) / `—` (tpot) | success |
| Active | `N tok/s` / `N ms/tok`, `~N…` until calibrated | success |

Numbers are shown in **whole tokens, rounded down** (`Math.floor`): a second that produced
42.7 tok/s reads `42 tok/s`, and a call that averaged 42.7 tok/s reads the same in **Last**
and **Avg**. Below 1 tok/s the rows show `<1 tok/s`, which keeps `0 tok/s` meaning
"nothing arrived".

There is deliberately **no post-stream hold**: when the model stops generating, **Now**
stops with it. **Last** and **Avg** keep using real token counts of finished calls.

### Speed sparkline

Mini inline chart showing TPOT trend across last N calls. Rendered as block-char sparkline (e.g., `▁▃▅▇▆▄▂`).

### Per-sub-agent speed

Extend "Agents" section with per-child TPOT rows. Uses full turn duration only (child sessions do not run the main-session TTFT tracker).

### Related modules

| File | Role |
|------|------|
| `src/token-speed.ts` | Pure speed/TPOT calculations (`computeTokenTpotMs`, `computeAvgTokenTpotMs`, `formatTokenTpot`, `formatInstantSpeed`, …) |
| `src/instant-speed.ts` | Trailing-window sampler behind **Now** (`createInstantSpeedTracker`) |
| `src/streaming-state.ts` | Streaming phase + **Now** measurement (`measureStreamingNow`) |
| `src/sparkline.ts` | Sparkline rendering + `collectTpotValues` |
| `src/first-part-time.ts` | TTFT tracker (sidebar + timeline) |
| `src/itl-tracker.ts` | ITL chunk-interval tracker (sidebar events → JSONL) |
| `src/use-cache-hit-metrics.ts` | Last / Avg TPOT memos |
| `src/main-session-view.tsx` | Speed section UI |
| `src/sidebar-host.tsx` | Event-driven streaming wake-up, adaptive polling, sub-agent TPOT |
| `src/agents-view.tsx` | Per sub-agent TPOT row |
| `src/stats.ts` | `toSubAgentSummary()` tpot field |
| `src/types.ts` | `StreamPart`, `SubAgentSummary.speed`, `TuiEvent.delta.chars` |
| `src/v1-map.ts`, `src/v2/adapter.ts` | Map the source chunk payload onto `delta.chars` |
| `src/i18n.ts` | Speed strings incl. `streamingIdle` |
| `src/plugin-config.ts` | `display.showSpeed` |

---

## 3. Configuration

```json
{
  "display": {
    "showSpeed": true,
    "speedUnit": "tps"
  }
}
```

| Field | Default | Meaning |
|-------|---------|---------|
| `showSpeed` | `true` | Show/hide speed section |
| `speedUnit` | `"tps"` | `"tps"` (tok/s) or `"tpot"` (ms/tok) |

---

## 4. UI layout

Placement: between **Detail** and **Model** sections.

```
┌─ Cache Hit ─────────────────────────────┐
│ ▼ Hit [████████░░] 82.5% ↑5.2          │
│ Total Hit: 82.2%                         │
│ TTL: 3m 12s                              │
│                                          │
│ ▼ Detail                                 │
│   Read:  125.0K tok                      │
│   Write: 8.2K tok                        │
│   ...                                    │
│                                          │
│ ▼ Speed                                  │
│   Now: 52 tok/s                           │  ← last 1s only (idle: ·, silent: 0 tok/s)
│   Last: 21 ms/tok                        │
│   Avg:  24 ms/tok                        │
│   Trend: ▁▃▅▇▆▄▂                        │
│   TTFT: 944ms                            │  ← last call with valid first-token timestamp (or "—")
│                                          │
│ ▼ Model                                  │
│   Cost: $0.20                            │
│   Model: claude-sonnet-4-20250514        │
│   ...                                    │
│                                          │
│ ▼ Agents (2) · sub-sessions              │
│   deepseek-v4-f… …cgy1  $0.092          │
│                      10 ms/tok           │
│   deepseek-v4-f… …auBU  $0.044          │
│                      11 ms/tok           │
└──────────────────────────────────────────┘
```

---

## 5. Risks & dependencies

| Risk | Impact | Mitigation |
|------|--------|------------|
| `api.state.part()` unavailable | **Now** cannot sample (stays `—` in warmup) | **Last** / **Avg** still use real tokens; see [TTFT troubleshooting](./ttft-troubleshooting.md) |
| Host without a delta payload (`chars`) | **Now** falls back to store read-backs | Counted deltas win per message, so the two sources never mix |
| Durable `text/reasoning.ended` rewrite | Would read the whole answer as one second of output | Messages that count delta payloads ignore store samples |
| Missing plugin SDK fields | Some metrics empty | Optional chaining; missing rows show `"—"` (not **Now** idle) |
| Very short completed turns | **Last** / **Avg** show `—` | `computeTokenTpotMs` returns undefined when `generationMs < 500` |
| Single-token output | TPOT undefined | Returns `undefined` → displays `—` |

> **Polling strategy:** **Now** counts `delta` payloads as they arrive (every streamed chunk), so the window is exact regardless of polling. The adaptive `setTimeout` (1s active / 3s idle) only redraws the row and, for hosts whose deltas carry no payload, adds a store-based sample. Idle ticks just move the row back to `·`.

**`—` usage (aligned with §2):** **Now** idle is `·`; `—` is for metrics without reliable data (e.g. TTFT, single-token TPOT), not streaming idle.

---

## 6. Streaming **Now** algorithm

### Shipped: trailing 1-second window

`createInstantSpeedTracker()` in `src/instant-speed.ts`, driven by `measureStreamingNow()`
in `src/streaming-state.ts`:

```
addChars(messageID, chunkLength, arrivalTime)        // on every delta, from the event payload
chars = head.chars − interpolatedChars(now − 1000)   // 0 when the last sample is older
speed ≈ chars / charsPerToken                        // tok/s over exactly 1s
```

- **Samples** count the chunk the `delta` event itself carries (`TuiEvent.delta.chars`,
  filled in by the V1 mapper and the V2 adapter), so the window resolution is the network
  chunk cadence, not the 1s UI poll. `part` events and `trackStreaming()` sample the
  accumulated length read back from `api.state.part()` instead — used only for messages
  whose deltas carried no payload (older hosts).
- **Store read-backs never mix with counted chunks.** `text/reasoning.ended` rewrites the
  parts store with the whole answer, and that rewrite lands while the message is still in
  flight; measuring it makes the entire call look like one second of output, i.e. hundreds
  of tok/s from a server that cannot produce them. A message that counts delta payloads
  ignores its store samples (`Stream.counted`).
- **Window boundary** is interpolated between the sample before and after `now − 1s`, so a
  chunk that straddles the boundary is counted proportionally instead of wholly.
- **Silence** is exact: the newest sample older than `now − 1s` means the window is empty,
  which renders `0 tok/s` while the call is still in flight and `·` once it is not.
- **chars → tokens**: ratio learned from finished calls of this session
  (`streamedChars / (output + reasoning)`, EWMA α=0.3, clamped to 1…12), so CJK/code-heavy
  answers are not read through the English-shaped 4 chars ≈ 1 token guess. Until the first
  finished call, that heuristic is used and the value is prefixed with `~`.
- **State is bounded**: per message a capped ring of samples, oldest messages evicted,
  buffers cleared on session switch (the learned ratio survives).

**Why a window and not the turn average:** the sidebar row is called **Now**. A cumulative
average keeps showing the speed of a fast stretch long after the stream stalled, and hides
bursts; the window tracks what the model is doing right now. **Last** and **Avg** already
cover the turn-level view.

### Previous: cumulative average since first token

```
start = firstPartTime (> created) ?? msg.time.created
speed ≈ (text.length / 4) / ((now - start) / 1000)   // tok/s
```

Simple and stable, but it is a turn average: pauses (tool calls, thinking gaps) pulled it
down slowly instead of dropping, bursts were diluted by history, and the 2s post-stream
"hold" kept the number on screen after generation had stopped. The TTFT-aware denominator
survives as the **warmup** phase: no sample yet → `—`.

### Comparison

| | Cumulative (previous) | Sliding window (shipped) |
|--|----------------------|--------------------------|
| Meaning | Average since first token | Speed of the last second |
| Stalls | Slow decay | `0` after one silent second |
| Bursts | Diluted | Visible |
| State | Minimal | Per-message sample ring |
| Tool / think gaps | Average keeps falling | `0` while still in flight |
