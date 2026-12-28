import { describe, expect, test } from "bun:test"
import { createItlTracker } from "../src/itl-tracker.ts"

describe("createItlTracker", () => {
  test("returns undefined when no chunks tracked", () => {
    const tracker = createItlTracker()
    expect(tracker.getQuantiles("m1")).toBeUndefined()
  })

  test("returns undefined when only one chunk tracked", () => {
    const tracker = createItlTracker()
    tracker.trackChunk("m1")
    expect(tracker.getQuantiles("m1")).toBeUndefined()
  })

  test("computes P50/P90 from inter-chunk intervals", () => {
    const tracker = createItlTracker()
    tracker.trackChunk("m1", 1000)
    tracker.trackChunk("m1", 1050)
    tracker.trackChunk("m1", 1080)
    tracker.trackChunk("m1", 1090)
    tracker.trackChunk("m1", 1150)
    const q = tracker.getQuantiles("m1")
    expect(q).toBeDefined()
    expect(q!.count).toBe(4)
    expect(q!.p50).toBe(30)
    expect(q!.p90).toBe(60)
  })

  test("tracks per-message independently", () => {
    const tracker = createItlTracker()
    tracker.trackChunk("m1", 1000)
    tracker.trackChunk("m1", 1100)
    tracker.trackChunk("m2", 2000)
    expect(tracker.getQuantiles("m1")).toBeDefined()
    expect(tracker.getQuantiles("m2")).toBeUndefined()
  })

  test("reset clears all state", () => {
    const tracker = createItlTracker()
    tracker.trackChunk("m1", 1000)
    tracker.trackChunk("m1", 1100)
    tracker.reset()
    expect(tracker.getQuantiles("m1")).toBeUndefined()
  })

  test("filters out zero deltas", () => {
    const tracker = createItlTracker()
    tracker.trackChunk("m1", 1000)
    tracker.trackChunk("m1", 1000)
    tracker.trackChunk("m1", 1100)
    const q = tracker.getQuantiles("m1")
    expect(q!.count).toBe(1)
    expect(q!.p50).toBe(100)
    expect(q!.p90).toBe(100)
  })

  test("evicts oldest messages FIFO beyond 200 tracked messages", () => {
    const tracker = createItlTracker()
    for (let i = 0; i <= 200; i++) {
      tracker.trackChunk(`m_${i}`, 1000)
      tracker.trackChunk(`m_${i}`, 1050)
    }
    expect(tracker.getQuantiles("m_0")).toBeUndefined()
    expect(tracker.getQuantiles("m_1")).toBeDefined()
    expect(tracker.getQuantiles("m_200")).toBeDefined()
  })

  test("preserves active slow message by evicting completed entries first and respects LRU + delete", () => {
    const tracker = createItlTracker()
    tracker.trackChunk("slow_active", 1000)
    tracker.trackChunk("slow_active", 1080)
    for (let i = 0; i < 250; i++) {
      tracker.trackChunk(`fast_${i}`, 2000)
      tracker.trackChunk(`fast_${i}`, 2040)
      tracker.markComplete?.(`fast_${i}`)
    }
    expect(tracker.getQuantiles("slow_active")?.p50).toBe(80)
    expect(tracker.getQuantiles("fast_0")).toBeUndefined()
    // Completed entry still retains quantiles until evicted so replay dedupe matches
    expect(tracker.getQuantiles("fast_249")?.p50).toBe(40)

    // Actively refreshed message stays ahead of LRU eviction among active messages
    for (let i = 0; i < 210; i++) {
      if (i % 50 === 0) tracker.trackChunk("slow_active", 3000 + i)
      tracker.trackChunk(`active_${i}`, 4000)
      tracker.trackChunk(`active_${i}`, 4010)
    }
    expect(tracker.getQuantiles("slow_active")).toBeDefined()

    tracker.delete?.("slow_active")
    expect(tracker.getQuantiles("slow_active")).toBeUndefined()
  })
})
