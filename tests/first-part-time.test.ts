import { describe, test, expect } from "bun:test"
import {
  createFirstPartTimeTracker,
  earliestPartStart,
} from "../src/first-part-time.ts"

describe("createFirstPartTimeTracker", () => {
  test("records first text part", () => {
    const t = createFirstPartTimeTracker()
    expect(t.handlePart("m1", "text", 1500, "sdk")).toBe(true)
    expect(t.get().get("m1")).toBe(1500)
    expect(t.getSource("m1")).toBe("sdk")
  })

  test("records reasoning parts", () => {
    const t = createFirstPartTimeTracker()
    expect(t.handlePart("m1", "reasoning", 1200, "tui")).toBe(true)
    expect(t.get().get("m1")).toBe(1200)
  })

  test("records tool parts", () => {
    const t = createFirstPartTimeTracker()
    expect(t.handlePart("m1", "tool", 1500, "tui")).toBe(true)
    expect(t.get().get("m1")).toBe(1500)
    expect(t.getSource("m1")).toBe("tui")
  })

  test("tool part does not override existing sdk timing", () => {
    const t = createFirstPartTimeTracker()
    t.handlePart("m1", "text", 1200, "sdk")
    expect(t.handlePart("m1", "tool", 1500, "tui")).toBe(false)
    expect(t.get().get("m1")).toBe(1200)
  })

  test("ignores non-stream part types", () => {
    const t = createFirstPartTimeTracker()
    expect(t.handlePart("m1", "file", 1500, "sdk")).toBe(false)
    expect(t.get().has("m1")).toBe(false)
  })

  test("prefers sdk timing over tui", () => {
    const t = createFirstPartTimeTracker()
    t.handlePart("m1", "text", 2000, "tui")
    expect(t.handlePart("m1", "text", 1500, "tui")).toBe(false)
    expect(t.handlePart("m1", "text", 1500, "sdk")).toBe(true)
    expect(t.get().get("m1")).toBe(1500)
    expect(t.getSource("m1")).toBe("sdk")
  })

  test("seed preserves unknown source as undefined and never clobbers live tui", () => {
    const t = createFirstPartTimeTracker()
    expect(t.seed("m_unknown", 1500)).toBe(true)
    expect(t.get().get("m_unknown")).toBe(1500)
    expect(t.getSource("m_unknown")).toBeUndefined()

    t.handlePart("m_live", "text", 2000, "tui")
    expect(t.seed("m_live", 1500)).toBe(false)
    expect(t.getSource("m_live")).toBe("tui")
    expect(t.get().get("m_live")).toBe(2000)

    expect(t.seed("m_live", 1500, "sdk")).toBe(true)
    expect(t.getSource("m_live")).toBe("sdk")
    expect(t.get().get("m_live")).toBe(1500)
  })

  test("dispose clears state, ignores subsequent parts, and omits reset", () => {
    const t = createFirstPartTimeTracker()
    expect("reset" in t).toBe(false)
    t.handlePart("m1", "text", 1500, "sdk")
    expect(t.get().size).toBe(1)
    t.dispose()
    expect(t.get().size).toBe(0)
    expect(t.get().has("m1")).toBe(false)
    expect(t.getSource("m1")).toBeUndefined()
    expect(t.handlePart("m2", "text", 1700, "sdk")).toBe(false)
    expect(t.get().size).toBe(0)
  })

  test("exposes a stable ReadonlyMap view synced with source on upgrade and eviction", () => {
    const t = createFirstPartTimeTracker({ maxEntries: 2 })
    const view = t.get()
    t.handlePart("m1", "text", 2000, "tui")
    t.handlePart("m2", "reasoning", 1800, "sdk")
    // Upgrading m1 from tui -> sdk updates time and source in place without breaking FIFO order
    expect(t.handlePart("m1", "text", 1500, "sdk")).toBe(true)
    expect(t.get()).toBe(view)
    expect(view.size).toBe(2)
    expect(view.get("m1")).toBe(1500)
    expect(t.getSource("m1")).toBe("sdk")
    expect(Array.from(view.entries())).toEqual([
      ["m1", 1500],
      ["m2", 1800],
    ])
    expect(Array.from(view.keys())).toEqual(["m1", "m2"])
    expect(Array.from(view.values())).toEqual([1500, 1800])

    const seen: Array<[string, number]> = []
    view.forEach((value, key) => seen.push([key, value]))
    expect(seen).toEqual([
      ["m1", 1500],
      ["m2", 1800],
    ])

    // Inserting m3 evicts m1 (oldest inserted) from both time view and source
    t.handlePart("m3", "text", 2100, "tui")
    expect(view.has("m1")).toBe(false)
    expect(t.getSource("m1")).toBeUndefined()
    expect(Array.from(view.entries())).toEqual([
      ["m2", 1800],
      ["m3", 2100],
    ])
  })

  test("evicts oldest entries when maxEntries is exceeded", () => {
    const t = createFirstPartTimeTracker({ maxEntries: 2 })
    t.handlePart("m1", "text", 1100, "sdk")
    t.handlePart("m2", "text", 1200, "sdk")
    t.handlePart("m3", "text", 1300, "sdk")
    expect(t.get().has("m1")).toBe(false)
    expect(t.getSource("m1")).toBeUndefined()
    expect(t.get().get("m2")).toBe(1200)
    expect(t.get().get("m3")).toBe(1300)
  })
})

describe("earliestPartStart", () => {
  test("returns earliest valid stream part start", () => {
    const start = earliestPartStart(
      [
        { type: "text", time: { start: 2000 } },
        { type: "reasoning", time: { start: 1500 } },
        { type: "tool", time: { start: 1000 } },
      ],
      1000,
    )
    expect(start).toBe(1500)
  })

  test("ignores starts at or before created", () => {
    const start = earliestPartStart(
      [{ type: "text", time: { start: 1000 } }],
      1000,
    )
    expect(start).toBeUndefined()
  })

  test("returns undefined when no parts", () => {
    expect(earliestPartStart(undefined, 1000)).toBeUndefined()
    expect(earliestPartStart([], 1000)).toBeUndefined()
  })
})
