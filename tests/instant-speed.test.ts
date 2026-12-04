import { describe, expect, test } from "bun:test"
import {
  createInstantSpeedTracker,
  DEFAULT_CHARS_PER_TOKEN,
  INSTANT_WINDOW_MS,
} from "../src/instant-speed.ts"

/** 40 chars every 100 ms, `steps` samples starting at t=0. */
function steady(tracker: ReturnType<typeof createInstantSpeedTracker>, steps = 30, id = "m1") {
  for (let i = 0; i <= steps; i++) tracker.sample(id, (i + 1) * 40, i * 100)
  return tracker
}

describe("createInstantSpeedTracker", () => {
  test("window is one second", () => {
    expect(INSTANT_WINDOW_MS).toBe(1000)
  })

  test("nothing sampled → silent", () => {
    const t = createInstantSpeedTracker()
    expect(t.charsInWindow("m1", 10_000)).toBe(0)
    expect(t.tokensInWindow("m1", 10_000)).toBe(0)
    expect(t.hasSample("m1")).toBe(false)
  })

  test("an empty parts store is not a sample (TTFT wait stays warmup)", () => {
    const t = createInstantSpeedTracker()
    t.sample("m1", 0, 1000)
    expect(t.hasSample("m1")).toBe(false)
    expect(t.charsInWindow("m1", 1500)).toBe(0)
  })

  test("counts only what arrived inside the window", () => {
    const t = steady(createInstantSpeedTracker())
    expect(t.charsInWindow("m1", 3000)).toBeCloseTo(400, 0)
    expect(t.tokensInWindow("m1", 3000)).toBeCloseTo(400 / DEFAULT_CHARS_PER_TOKEN, 1)
  })

  test("interpolates the window edge instead of taking a whole sample", () => {
    const t = createInstantSpeedTracker()
    t.sample("m1", 100, 0)
    t.sample("m1", 500, 1000)
    // Window [500, 1500): the 400-char chunk straddles the edge, half of it counts.
    expect(t.charsInWindow("m1", 1500)).toBeCloseTo(500 - 300, 0)
  })

  test("a silent second reads 0, and stays 0", () => {
    const t = steady(createInstantSpeedTracker(), 20) // last chunk at t=2000
    expect(t.charsInWindow("m1", 2500)).toBeCloseTo(200, 0)
    expect(t.charsInWindow("m1", 3001)).toBe(0)
    expect(t.charsInWindow("m1", 60_000)).toBe(0)
    expect(t.hasSample("m1")).toBe(true)
  })

  test("a shorter rewritten part cannot make the window negative", () => {
    const t = createInstantSpeedTracker()
    t.sample("m1", 100, 100)
    t.sample("m1", 500, 1000)
    t.sample("m1", 100, 1100)
    expect(t.charsInWindow("m1", 1100)).toBe(400)
    expect(t.charsInWindow("m1", 1200)).toBeGreaterThanOrEqual(0)
  })

  test("a durable part rewrite cannot fake a burst once deltas were counted", () => {
    const t = createInstantSpeedTracker()
    // 40 chars per 100 ms of real streaming.
    for (let i = 0; i <= 20; i++) t.addChars("m1", 40, i * 100)
    // The finished `text.ended` part rewrites the store with the whole answer.
    t.sample("m1", 20_000, 2000)
    expect(t.charsInWindow("m1", 2000)).toBeCloseTo(400, 0)
    expect(t.charsObserved("m1")).toBe(840)
  })

  test("deltas accumulate their own payload instead of reading the store back", () => {
    const t = createInstantSpeedTracker()
    t.addChars("m1", 100, 500)
    t.addChars("m1", 100, 900)
    t.addChars("m1", 100, 1300)
    // Window (400, 1400]: every chunk arrived inside it.
    expect(t.charsInWindow("m1", 1400)).toBeCloseTo(300, 0)
    // Window (800, 1800]: 175 of the 300 chars arrived before it started.
    expect(t.charsInWindow("m1", 1800)).toBeCloseTo(125, 0)
  })

  test("empty deltas are not a sample", () => {
    const t = createInstantSpeedTracker()
    t.addChars("m1", 0, 1000)
    expect(t.hasSample("m1")).toBe(false)
    expect(t.charsObserved("m1")).toBe(0)
  })

  test("samples are per message", () => {
    const t = createInstantSpeedTracker()
    t.sample("m1", 400, 1000)
    t.sample("m2", 80, 1000)
    expect(t.charsInWindow("m1", 1500)).toBe(400)
    expect(t.charsInWindow("m2", 1500)).toBe(80)
  })

  test("finished calls calibrate chars→tokens", () => {
    const t = createInstantSpeedTracker()
    expect(t.isCalibrated()).toBe(false)
    expect(t.charsPerToken()).toBe(DEFAULT_CHARS_PER_TOKEN)
    // CJK-heavy answer: 1 char per token instead of the 4 chars/token heuristic.
    t.learn(1000, 1000)
    expect(t.isCalibrated()).toBe(true)
    expect(t.charsPerToken()).toBeCloseTo(1, 5)
    for (let i = 0; i <= 10; i++) t.sample("m1", (i + 1) * 100, i * 100)
    expect(t.tokensInWindow("m1", 1000)).toBeGreaterThan(200)
  })

  test("calibration ignores empty samples and stays clamped", () => {
    const t = createInstantSpeedTracker()
    t.learn(0, 100)
    t.learn(100, 0)
    expect(t.isCalibrated()).toBe(false)
    t.learn(1_000_000, 1)
    expect(t.charsPerToken()).toBeLessThanOrEqual(12)
    t.learn(1, 1_000_000)
    expect(t.charsPerToken()).toBeGreaterThanOrEqual(1)
  })

  test("reset drops buffers but keeps the learned ratio", () => {
    const t = createInstantSpeedTracker()
    t.learn(400, 100)
    t.sample("m1", 40, 1000)
    t.reset()
    expect(t.hasSample("m1")).toBe(false)
    expect(t.charsInWindow("m1", 1500)).toBe(0)
    expect(t.isCalibrated()).toBe(true)
  })

  test("a long stream stays bounded and still measures one second", () => {
    const t = createInstantSpeedTracker()
    for (let i = 0; i < 5000; i++) t.sample("m1", i * 10, i * 10)
    expect(t.charsInWindow("m1", 49_990)).toBeCloseTo(1000, -2)
  })
})
