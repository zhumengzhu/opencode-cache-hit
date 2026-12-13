import { describe, expect, test } from "bun:test"
import {
  computeTokenSpeed,
  computeAvgTokenSpeed,
  formatTokenSpeed,
  formatInstantSpeed,
  formatInstantTpot,
  computeTokenTpotMs,
  computeAvgTokenTpotMs,
  formatTokenTpot,
} from "../src/token-speed.ts"
import {
  measureStreamingNow,
  formatStreamingNowDisplay,
} from "../src/streaming-state.ts"
import {
  createInstantSpeedTracker,
  DEFAULT_CHARS_PER_TOKEN,
} from "../src/instant-speed.ts"

describe("computeTokenSpeed", () => {
  test("returns 0 for duration < 500ms", () => {
    expect(computeTokenSpeed(100, 50, 400)).toBe(0)
  })

  test("computes speed for duration >= 500ms", () => {
    expect(computeTokenSpeed(100, 50, 500)).toBe(300)
  })

  test("computes speed for valid duration", () => {
    expect(computeTokenSpeed(100, 0, 1000)).toBe(100)
  })

  test("includes reasoning tokens", () => {
    expect(computeTokenSpeed(100, 50, 1000)).toBe(150)
  })

  test("handles zero tokens", () => {
    expect(computeTokenSpeed(0, 0, 1000)).toBe(0)
  })
})

describe("computeAvgTokenSpeed", () => {
  test("returns 0 for empty messages", () => {
    expect(computeAvgTokenSpeed([])).toBe(0)
  })

  test("skips messages without time.completed", () => {
    const msgs = [{ tokens: { output: 100 }, time: { created: 0 } }]
    expect(computeAvgTokenSpeed(msgs)).toBe(0)
  })

  test("skips summary messages", () => {
    const msgs = [
      {
        summary: true,
        tokens: { output: 100 },
        time: { created: 0, completed: 1000 },
      },
    ]
    expect(computeAvgTokenSpeed(msgs)).toBe(0)
  })

  test("skips compaction messages", () => {
    const msgs = [{ agent: "compaction", tokens: { output: 100 }, time: { created: 0, completed: 1000 } }]
    expect(computeAvgTokenSpeed(msgs)).toBe(0)
  })

  test("skips messages with duration < 500ms", () => {
    const msgs = [
      {
        tokens: { output: 100 },
        time: { created: 0, completed: 400 },
      },
    ]
    expect(computeAvgTokenSpeed(msgs)).toBe(0)
  })

  test("skips messages with zero tokens", () => {
    const msgs = [
      {
        tokens: { output: 0, reasoning: 0 },
        time: { created: 0, completed: 1000 },
      },
    ]
    expect(computeAvgTokenSpeed(msgs)).toBe(0)
  })

  test("computes average for valid messages", () => {
    const msgs = [
      {
        tokens: { output: 100, reasoning: 0 },
        time: { created: 0, completed: 1000 },
      },
      {
        tokens: { output: 200, reasoning: 0 },
        time: { created: 0, completed: 1000 },
      },
    ]
    expect(computeAvgTokenSpeed(msgs)).toBe(150)
  })

  test("includes reasoning tokens", () => {
    const msgs = [
      {
        tokens: { output: 100, reasoning: 50 },
        time: { created: 0, completed: 1000 },
      },
    ]
    expect(computeAvgTokenSpeed(msgs)).toBe(150)
  })

  test("excludes TTFT when firstPartTime map is provided", () => {
    const msgs = [
      {
        id: "m1",
        tokens: { output: 100, reasoning: 0 },
        time: { created: 0, completed: 4000 },
      },
    ]
    const withTtft = computeAvgTokenSpeed(msgs)
    const withoutTtft = computeAvgTokenSpeed(msgs, new Map([["m1", 3000]]))
    expect(withoutTtft).toBeGreaterThan(withTtft)
    expect(withoutTtft).toBe(100)
    expect(withTtft).toBe(25)
  })
})

describe("computeTokenTpotMs", () => {
  test("returns undefined for generationMs < 500", () => {
    expect(computeTokenTpotMs(100, 50, 400)).toBeUndefined()
  })

  test("returns undefined when tokens <= 1", () => {
    expect(computeTokenTpotMs(1, 0, 1000)).toBeUndefined()
    expect(computeTokenTpotMs(0, 1, 1000)).toBeUndefined()
    expect(computeTokenTpotMs(0, 0, 1000)).toBeUndefined()
  })

  test("computes TPOT for valid input", () => {
    expect(computeTokenTpotMs(100, 50, 1500)).toBeCloseTo(10.067, 2)
  })

  test("includes reasoning tokens in numerator", () => {
    expect(computeTokenTpotMs(100, 100, 1000)).toBeCloseTo(5.025, 2)
  })

  test("handles output only (no reasoning)", () => {
    expect(computeTokenTpotMs(100, 0, 1000)).toBeCloseTo(10.101, 2)
  })
})

describe("computeAvgTokenTpotMs", () => {
  test("returns undefined for empty messages", () => {
    expect(computeAvgTokenTpotMs([])).toBeUndefined()
  })

  test("skips messages without time.completed", () => {
    const msgs = [{ tokens: { output: 100 }, time: { created: 0 } }]
    expect(computeAvgTokenTpotMs(msgs)).toBeUndefined()
  })

  test("skips summary messages", () => {
    const msgs = [
      { summary: true, tokens: { output: 100 }, time: { created: 0, completed: 1000 } },
    ]
    expect(computeAvgTokenTpotMs(msgs)).toBeUndefined()
  })

  test("skips compaction messages", () => {
    const msgs = [{ agent: "compaction", tokens: { output: 100 }, time: { created: 0, completed: 1000 } }]
    expect(computeAvgTokenTpotMs(msgs)).toBeUndefined()
  })

  test("skips messages with duration < 500ms", () => {
    const msgs = [{ tokens: { output: 100 }, time: { created: 0, completed: 400 } }]
    expect(computeAvgTokenTpotMs(msgs)).toBeUndefined()
  })

  test("skips messages with tokens <= 1", () => {
    const msgs = [{ tokens: { output: 1, reasoning: 0 }, time: { created: 0, completed: 1000 } }]
    expect(computeAvgTokenTpotMs(msgs)).toBeUndefined()
  })

  test("computes weighted average for valid messages", () => {
    const msgs = [
      { tokens: { output: 100, reasoning: 0 }, time: { created: 0, completed: 1000 } },
      { tokens: { output: 200, reasoning: 0 }, time: { created: 0, completed: 1000 } },
    ]
    expect(computeAvgTokenTpotMs(msgs)).toBeCloseTo(6.711, 2)
  })

  test("includes reasoning tokens", () => {
    const msgs = [
      { tokens: { output: 100, reasoning: 50 }, time: { created: 0, completed: 1000 } },
    ]
    expect(computeAvgTokenTpotMs(msgs)).toBeCloseTo(6.711, 2)
  })

  test("excludes TTFT when firstPartTime map is provided", () => {
    const msgs = [
      { id: "m1", tokens: { output: 100, reasoning: 0 }, time: { created: 0, completed: 4000 } },
    ]
    const withoutTtft = computeAvgTokenTpotMs(msgs)
    const withTtft = computeAvgTokenTpotMs(msgs, new Map([["m1", 3000]]))
    expect(withoutTtft!).toBeGreaterThan(withTtft!)
    expect(withoutTtft).toBeCloseTo(40.404, 2)
    expect(withTtft).toBeCloseTo(10.101, 2)
  })
})

describe("formatTokenTpot", () => {
  test("formats undefined as em-dash", () => {
    expect(formatTokenTpot(undefined)).toBe("—")
  })

  test("formats < 1 as '<1 ms/tok'", () => {
    expect(formatTokenTpot(0.5)).toBe("<1 ms/tok")
  })

  test("formats zero as '<1 ms/tok'", () => {
    expect(formatTokenTpot(0)).toBe("<1 ms/tok")
  })

  test("formats normal value rounded", () => {
    expect(formatTokenTpot(48.7)).toBe("49 ms/tok")
  })

  test("formats >= 1000 as seconds", () => {
    expect(formatTokenTpot(1500)).toBe("1.5s/tok")
  })
})

describe("formatTokenSpeed", () => {
  test("formats speed < 1 as '<1 tok/s'", () => {
    expect(formatTokenSpeed(0.5)).toBe("<1 tok/s")
  })

  test("formats speed >= 1 rounded down", () => {
    expect(formatTokenSpeed(42.7)).toBe("42 tok/s")
    expect(formatTokenSpeed(1.9)).toBe("1 tok/s")
  })

  test("formats zero as '<1 tok/s'", () => {
    expect(formatTokenSpeed(0)).toBe("<1 tok/s")
  })
})

describe("formatInstantSpeed", () => {
  test("a silent window is an exact zero, not '<1'", () => {
    expect(formatInstantSpeed(0)).toBe("0 tok/s")
  })

  test("whole tokens, always rounded down", () => {
    expect(formatInstantSpeed(0.3)).toBe("<1 tok/s")
    expect(formatInstantSpeed(1.9)).toBe("1 tok/s")
    expect(formatInstantSpeed(4.99)).toBe("4 tok/s")
    expect(formatInstantSpeed(42.7)).toBe("42 tok/s")
  })
})

describe("formatInstantTpot", () => {
  test("a silent window has no inter-token time to show", () => {
    expect(formatInstantTpot(0)).toBe("—")
  })

  test("converts the window speed to ms/tok", () => {
    expect(formatInstantTpot(50)).toBe("20 ms/tok")
  })
})

describe("measureStreamingNow", () => {
  const inFlight = { role: "assistant", id: "m1", time: { created: 0 } }
  const completed = { role: "assistant", id: "m1", time: { created: 0, completed: 1000 } }

  /** 40 chars every 100 ms from t=0 to t=3000. */
  const steadyTracker = () => {
    const speed = createInstantSpeedTracker()
    for (let i = 0; i <= 30; i++) speed.sample("m1", (i + 1) * 40, i * 100)
    return speed
  }

  test("idle when no in-flight assistant message", () => {
    expect(
      measureStreamingNow({ messages: [completed], speed: createInstantSpeedTracker(), now: 5000 }),
    ).toEqual({ phase: "idle", speed: 0, exact: false })
  })

  test("warmup while the first token has not arrived", () => {
    const r = measureStreamingNow({
      messages: [inFlight],
      speed: createInstantSpeedTracker(),
      now: 10_000,
    })
    expect(r.phase).toBe("warmup")
    expect(r.speed).toBe(0)
  })

  test("active measures the trailing second, not the whole call", () => {
    const r = measureStreamingNow({ messages: [inFlight], speed: steadyTracker(), now: 3000 })
    expect(r.phase).toBe("active")
    expect(r.speed).toBeCloseTo(400 / DEFAULT_CHARS_PER_TOKEN, 1)
  })

  test("drops to 0 while the call is still in flight", () => {
    const r = measureStreamingNow({ messages: [inFlight], speed: steadyTracker(), now: 4100 })
    expect(r.phase).toBe("active")
    expect(r.speed).toBe(0)
  })

  test("exact follows chars/token calibration", () => {
    const speed = steadyTracker()
    expect(measureStreamingNow({ messages: [inFlight], speed, now: 3000 }).exact).toBe(false)
    speed.learn(3000, 3000)
    const r = measureStreamingNow({ messages: [inFlight], speed, now: 3000 })
    expect(r.exact).toBe(true)
    expect(r.speed).toBeCloseTo(400 / speed.charsPerToken(), 1)
  })
})

describe("formatStreamingNowDisplay", () => {
  test("idle shows stable dot label", () => {
    expect(formatStreamingNowDisplay("idle", 0, "·")).toEqual({ value: "·", tone: "idle" })
    expect(formatStreamingNowDisplay("idle", 0, "·", true)).toEqual({ value: "·", tone: "idle" })
  })

  test("warmup shows em-dash with live tone", () => {
    expect(formatStreamingNowDisplay("warmup", 0, "·")).toEqual({ value: "—", tone: "live" })
    expect(formatStreamingNowDisplay("warmup", 0, "·", true)).toEqual({ value: "—", tone: "live" })
  })

  test("a silent second is an exact 0, so no ~ estimate prefix", () => {
    expect(formatStreamingNowDisplay("active", 0, "·", true)).toEqual({ value: "0 tok/s", tone: "live" })
    expect(formatStreamingNowDisplay("active", 0, "·", true, true)).toEqual({ value: "0 tok/s", tone: "live" })
    expect(formatStreamingNowDisplay("active", 0, "·")).toEqual({ value: "—", tone: "live" })
  })

  test("uncalibrated values keep the ~ estimate prefix", () => {
    expect(formatStreamingNowDisplay("active", 20, "·")).toEqual({ value: "~50 ms/tok", tone: "live" })
    expect(formatStreamingNowDisplay("active", 20.9, "·", true)).toEqual({ value: "~20 tok/s", tone: "live" })
    expect(formatStreamingNowDisplay("active", 0.3, "·", true)).toEqual({ value: "<1 tok/s", tone: "live" })
  })

  test("calibrated values drop the ~ prefix", () => {
    expect(formatStreamingNowDisplay("active", 20, "·", true, true)).toEqual({ value: "20 tok/s", tone: "live" })
    expect(formatStreamingNowDisplay("active", 4.99, "·", true, true)).toEqual({ value: "4 tok/s", tone: "live" })
    expect(formatStreamingNowDisplay("active", 20, "·", false, true)).toEqual({ value: "50 ms/tok", tone: "live" })
  })
})
