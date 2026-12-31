import { describe, test, expect } from "bun:test"
import {
  assistantMessageToRecord,
  messageKeyFor,
  parseTimelineRecord,
  recordToAssistantMessage,
} from "../src/timeline/records.ts"
import { PLUGIN_VERSION } from "../src/version.ts"

describe("messageKeyFor", () => {
  test("prefers id", () => {
    expect(
      messageKeyFor({ role: "assistant", id: "m1", time: { created: 1 } }, "s"),
    ).toBe("s:m1")
  })

  test("falls back to created and model", () => {
    expect(
      messageKeyFor(
        { role: "assistant", modelID: "gpt", time: { created: 1000 } },
        "s",
      ),
    ).toBe("s:1000:gpt")
  })
})

describe("assistantMessageToRecord", () => {
  test("identifies the writer so shared log directories stay attributable", () => {
    const rec = assistantMessageToRecord(
      { role: "assistant", id: "m1", time: { created: 1000, completed: 2000 } },
      "s1",
      "s1",
      "main",
      3000,
    )
    expect(rec?.producer).toBe(`opencode/${PLUGIN_VERSION}`)
  })

  test("calculates TTFT when firstPartTime provided", () => {
    const msg = {
      role: "assistant",
      id: "m1",
      modelID: "gpt-4",
      time: { created: 1000, completed: 3000 },
      tokens: { input: 10, output: 20 },
    }
    const rec = assistantMessageToRecord(msg, "s1", "root", "main", 5000, 1500)
    expect(rec).not.toBeNull()
    expect(rec!.ttftMs).toBe(500) // 1500 - 1000
    expect(rec!.tps).toBeCloseTo(13.33, 2) // 20 / (3000 - 1500) * 1000
  })

  test("TTFT undefined when firstPartTime not provided", () => {
    const msg = {
      role: "assistant",
      id: "m1",
      modelID: "gpt-4",
      time: { created: 1000, completed: 3000 },
      tokens: { input: 10, output: 20 },
    }
    const rec = assistantMessageToRecord(msg, "s1", "root", "main", 5000)
    expect(rec).not.toBeNull()
    expect(rec!.ttftMs).toBeUndefined()
  })

  test("TPS falls back to durationMs when firstPartTime unavailable", () => {
    const msg = {
      role: "assistant",
      id: "m1",
      modelID: "gpt-4",
      time: { created: 1000, completed: 3000 },
      tokens: { input: 10, output: 20 },
    }
    const rec = assistantMessageToRecord(msg, "s1", "root", "main", 5000)
    expect(rec).not.toBeNull()
    expect(rec!.tps).toBe(10) // 20 / 2000 * 1000
  })

  test("TPS undefined when output is 0", () => {
    const msg = {
      role: "assistant",
      id: "m1",
      modelID: "gpt-4",
      time: { created: 1000, completed: 3000 },
      tokens: { input: 10, output: 0 },
    }
    const rec = assistantMessageToRecord(msg, "s1", "root", "main", 5000, 1500)
    expect(rec).not.toBeNull()
    expect(rec!.tps).toBeUndefined()
  })

  test("preserves finish reason", () => {
    const msg = {
      role: "assistant",
      id: "m1",
      modelID: "gpt-4",
      finish: "stop",
      time: { created: 1000, completed: 3000 },
      tokens: { input: 10, output: 20 },
    }
    const rec = assistantMessageToRecord(msg, "s1", "root", "main", 5000)
    expect(rec).not.toBeNull()
    expect(rec!.finish).toBe("stop")
  })

  test("preserves ttftSource when provided", () => {
    const msg = {
      role: "assistant",
      id: "m1",
      modelID: "gpt-4",
      time: { created: 1000, completed: 3000 },
      tokens: { input: 10, output: 20 },
    }
    const rec = assistantMessageToRecord(msg, "s1", "root", "main", 5000, 1500, "sdk")
    expect(rec).not.toBeNull()
    expect(rec!.ttftSource).toBe("sdk")
  })

  test("ttftSource undefined when not provided", () => {
    const msg = {
      role: "assistant",
      id: "m1",
      modelID: "gpt-4",
      time: { created: 1000, completed: 3000 },
      tokens: { input: 10, output: 20 },
    }
    const rec = assistantMessageToRecord(msg, "s1", "root", "main", 5000, 1500)
    expect(rec).not.toBeNull()
    expect(rec!.ttftSource).toBeUndefined()
  })

  test("TTFT undefined when firstPartTime is before created (clock skew)", () => {
    const msg = {
      role: "assistant",
      id: "m1",
      modelID: "gpt-4",
      time: { created: 1000, completed: 3000 },
      tokens: { input: 10, output: 20 },
    }
    const rec = assistantMessageToRecord(msg, "s1", "root", "main", 5000, 500)
    expect(rec).not.toBeNull()
    expect(rec!.ttftMs).toBeUndefined()
    expect(rec!.tps).toBe(10)
  })

  test("includes toolDurations when provided", () => {
    const msg = {
      role: "assistant",
      id: "m1",
      modelID: "gpt-4",
      time: { created: 1000, completed: 3000 },
      tokens: { input: 10, output: 20 },
    }
    const toolDurations = [
      { tool: "bash", summary: "list files", durationMs: 150 },
      { tool: "read", summary: "/home/user/app.ts", durationMs: 12 },
    ]
    const rec = assistantMessageToRecord(msg, "s1", "root", "main", 5000, undefined, undefined, toolDurations)
    expect(rec).not.toBeNull()
    expect(rec!.toolDurations).toEqual(toolDurations)
  })

  test("toolDurations undefined when not provided", () => {
    const msg = {
      role: "assistant",
      id: "m1",
      modelID: "gpt-4",
      time: { created: 1000, completed: 3000 },
      tokens: { input: 10, output: 20 },
    }
    const rec = assistantMessageToRecord(msg, "s1", "root", "main", 5000)
    expect(rec).not.toBeNull()
    expect(rec!.toolDurations).toBeUndefined()
  })

  test("TPOT calculated when tokens > 1 and genTime >= 500ms", () => {
    const msg = {
      role: "assistant",
      id: "m1",
      modelID: "gpt-4",
      time: { created: 1000, completed: 3000 },
      tokens: { input: 10, output: 20, reasoning: 30 },
    }
    const rec = assistantMessageToRecord(msg, "s1", "root", "main", 5000, 1500)
    expect(rec).not.toBeNull()
    expect(rec!.tpot).toBeCloseTo(30.612, 2)
  })

  test("TPOT includes reasoning in token count", () => {
    const msg = {
      role: "assistant",
      id: "m1",
      modelID: "gpt-4",
      time: { created: 1000, completed: 2000 },
      tokens: { input: 10, output: 10, reasoning: 10 },
    }
    const rec = assistantMessageToRecord(msg, "s1", "root", "main", 5000)
    expect(rec).not.toBeNull()
    expect(rec!.tpot).toBeCloseTo(52.632, 2)
  })

  test("TPOT undefined when tokens <= 1", () => {
    const msg = {
      role: "assistant",
      id: "m1",
      modelID: "gpt-4",
      time: { created: 1000, completed: 3000 },
      tokens: { input: 10, output: 1 },
    }
    const rec = assistantMessageToRecord(msg, "s1", "root", "main", 5000, 1500)
    expect(rec).not.toBeNull()
    expect(rec!.tpot).toBeUndefined()
  })

  test("TPOT undefined when genTime < 500ms", () => {
    const msg = {
      role: "assistant",
      id: "m1",
      modelID: "gpt-4",
      time: { created: 1000, completed: 1300 },
      tokens: { input: 10, output: 20 },
    }
    const rec = assistantMessageToRecord(msg, "s1", "root", "main", 5000)
    expect(rec).not.toBeNull()
    expect(rec!.tpot).toBeUndefined()
  })

  test("TPS includes reasoning tokens", () => {
    const msg = {
      role: "assistant",
      id: "m1",
      modelID: "gpt-4",
      time: { created: 1000, completed: 3000 },
      tokens: { input: 10, output: 20, reasoning: 30 },
    }
    const rec = assistantMessageToRecord(msg, "s1", "root", "main", 5000, 1500)
    expect(rec).not.toBeNull()
    expect(rec!.tps).toBeCloseTo(33.33, 1)
  })

  test("TPOT and TPS both undefined when output and reasoning are 0", () => {
    const msg = {
      role: "assistant",
      id: "m1",
      modelID: "gpt-4",
      time: { created: 1000, completed: 3000 },
      tokens: { input: 10, output: 0, reasoning: 0 },
    }
    const rec = assistantMessageToRecord(msg, "s1", "root", "main", 5000, 1500)
    expect(rec).not.toBeNull()
    expect(rec!.tpot).toBeUndefined()
    expect(rec!.tps).toBeUndefined()
  })

  test("round-trips id-less message without synthesizing a conflicting id and maps legacy skippedForHit", () => {
    const rec = assistantMessageToRecord(
      {
        role: "assistant",
        modelID: "gpt-4",
        providerID: "openai",
        time: { created: 1_700_000_000_123, completed: 1_700_000_002_123 },
        tokens: { input: 10, output: 20, cache: { read: 80, write: 0 } },
        cost: 0.05,
      },
      "s1",
      "s1",
      "main",
      1_700_000_002_200,
    )
    expect(rec).not.toBeNull()
    expect(rec!.messageKey).toBe("s1:1700000000123:gpt-4")

    const restored = recordToAssistantMessage(rec!)
    expect(restored).not.toBeNull()
    expect(restored!.id).toBeUndefined()
    expect(restored!.messageID).toBeUndefined()

    const legacySummary = recordToAssistantMessage({
      ...rec!,
      skippedForHit: true,
      skippedForMetrics: undefined as unknown as boolean,
    })
    expect(legacySummary?.summary).toBe(true)
  })

  test("parseTimelineRecord rejects corrupt schemas and non-string fields", () => {
    expect(parseTimelineRecord(null)).toBeNull()
    expect(parseTimelineRecord([])).toBeNull()
    expect(
      parseTimelineRecord({
        schema: 1,
        sessionId: "s1",
        rootSessionId: "s1",
        scope: "main",
        messageKey: "s1:m1",
        modelId: 123,
        created: "2026-12-12T10:00:00.000-08:00",
        isComplete: true,
        input: 1,
        output: 1,
        reasoning: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
      }),
    ).toBeNull()
    expect(
      parseTimelineRecord({
        schema: 1,
        sessionId: "s1",
        rootSessionId: "s1",
        scope: "main",
        messageKey: "s1:m1",
        created: 12345,
        isComplete: true,
        input: 1,
        output: 1,
        reasoning: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
      }),
    ).toBeNull()
  })
})
