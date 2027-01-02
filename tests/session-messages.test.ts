import { describe, expect, test } from "bun:test"
import { assistantMessageToRecord, recordToAssistantMessage } from "../src/timeline/records.ts"
import {
  getStickyHistory,
  hasMessageUsage,
  invalidateStickyHistory,
  invalidateStickyMessage,
  isCompleteDirectHistory,
  loadSessionMessages,
  mergeHistoryMessage,
  previewStickyHistory,
  reconcileStickyHistory,
  recordLiveStickyMessage,
  SESSION_MESSAGE_LIMIT,
  type StickyHistoryStore,
} from "../src/session-messages.ts"
import { activeLineageKey } from "../src/lineage-stats.ts"
import { messageLineageKey } from "../src/stats.ts"
import type { AssistantMessage } from "../src/types.ts"

const fallback = [{ role: "assistant", id: "mirror", tokens: { input: 1 } }]

describe("loadSessionMessages", () => {
  test("requests by session id and limit, and maps completeness to the status", async () => {
    let request: unknown[] = []
    const result = await loadSessionMessages({
      client: {
        messages: async (sessionId, limit) => {
          request = [sessionId, limit]
          return { messages: [{ role: "assistant", id: "a1", modelID: "gpt-5.6" }], complete: true }
        },
      },
      sessionId: "s1",
      fallback,
    })
    expect(request).toEqual(["s1", SESSION_MESSAGE_LIMIT])
    expect(result).toEqual({
      messages: [{ role: "assistant", id: "a1", modelID: "gpt-5.6" }],
      status: "complete",
      source: "direct",
    })
    expect(isCompleteDirectHistory(result)).toBe(true)
  })

  test("an incomplete page is capped", async () => {
    const result = await loadSessionMessages({
      client: { messages: async () => ({ messages: [], complete: false }) },
      sessionId: "s1",
      fallback,
    })
    expect(result.status).toBe("capped")
    expect(result.source).toBe("direct")
  })

  test("falls back to the mirror when the request fails (below mirror cap → complete)", async () => {
    const result = await loadSessionMessages({
      client: {
        messages: async () => {
          throw new Error("network")
        },
      },
      sessionId: "s1",
      fallback,
    })
    expect(result.messages).toEqual(fallback)
    expect(result.status).toBe("complete")
    expect(result.source).toBe("mirror")
    expect(isCompleteDirectHistory(result)).toBe(false)
  })

  test("falls back when the direct client is unavailable (below mirror cap → complete)", async () => {
    const result = await loadSessionMessages({
      client: {},
      sessionId: "s1",
      fallback,
    })
    expect(result).toEqual({
      messages: fallback,
      status: "complete",
      source: "mirror",
    })
  })

  test("marks a full mirror as unavailable (may be truncated)", async () => {
    const fullMirror = Array.from({ length: 100 }, (_, i) => ({
      role: "assistant" as const,
      id: `m${i}`,
      tokens: { input: 1 },
    }))
    const result = await loadSessionMessages({
      client: {},
      sessionId: "s1",
      fallback: fullMirror,
    })
    expect(result.status).toBe("unavailable")
    expect(result.source).toBe("mirror")
    expect(result.reason).toBe("missing-client")
  })
})

describe("sticky history provenance and reconciliation", () => {
  const liveMsg = {
    id: "msg_live_1",
    role: "assistant",
    modelID: "gemini-4-neon",
    providerID: "acp",
    time: { created: 1000, completed: 5000 },
    tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 900, write: 0 } },
    cost: 0.25,
  }
  const tokenlessReplay = {
    id: "msg_rep_a_1",
    role: "assistant",
    modelID: "gemini-4-neon-high",
    providerID: "gemini-4-neon-high",
    time: { created: 9000, completed: 9000 },
  }

  const inputOnlyStub = {
    id: "msg_rep_input_only",
    role: "assistant",
    modelID: "stub-model",
    providerID: "stub-provider",
    time: { created: 9500, completed: 9500 },
    tokens: { input: 1, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  }

  const rich = {
    id: "msg_rich",
    role: "assistant",
    modelID: "m1",
    providerID: "p1",
    time: { created: 1000, completed: 2000 },
    tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 900, write: 0 } },
    cost: 0.25,
  }

  function newStore(): StickyHistoryStore {
    return new Map()
  }

  test("pending live rows survive a tokenless replay and keep the active lineage", () => {
    const store = newStore()
    expect(hasMessageUsage([tokenlessReplay])).toBe(false)
    expect(hasMessageUsage([liveMsg])).toBe(true)
    recordLiveStickyMessage(store, "s1", liveMsg)
    const merged = reconcileStickyHistory(store, "s1", [tokenlessReplay], true)
    expect(merged).toContainEqual(liveMsg)
    expect(merged).toContainEqual(tokenlessReplay)
    expect(activeLineageKey(merged)).toBe(messageLineageKey(liveMsg))
  })

  test("an input-only server replay newer than a pending mature live row is filtered", () => {
    const store = newStore()
    recordLiveStickyMessage(store, "s1", liveMsg)
    const merged = reconcileStickyHistory(store, "s1", [inputOnlyStub], true)
    expect(merged).toEqual([liveMsg])
    expect(getStickyHistory(store, "s1")).toEqual([liveMsg])

    const confirmedStore = newStore()
    reconcileStickyHistory(confirmedStore, "s1", [rich], true)
    const newerUnmatchedStub = { ...inputOnlyStub, id: "msg_other_stub", time: { created: 20_000, completed: 20_000 } }
    expect(reconcileStickyHistory(confirmedStore, "s1", [rich, newerUnmatchedStub], true)).toEqual([rich])
  })

  test("cold-start direct history filters an input-only stub newer than a mature row", () => {
    const store = newStore()
    const newerStub = { ...inputOnlyStub, time: { created: 20_000, completed: 20_000 } }
    expect(reconcileStickyHistory(store, "s1", [rich, newerStub], true)).toEqual([rich])
  })

  test("a same-id input-only replay never overwrites a confirmed rich row", () => {
    const store = newStore()
    reconcileStickyHistory(store, "s1", [rich], true)
    recordLiveStickyMessage(store, "s1", liveMsg)
    const partialSameId = {
      ...inputOnlyStub,
      id: rich.id,
      time: { created: 20_000, completed: 20_000 },
    }
    const merged = reconcileStickyHistory(store, "s1", [partialSameId], true)
    expect(merged.find((msg) => msg.id === rich.id)).toEqual(rich)
    expect(merged.find((msg) => msg.id === liveMsg.id)).toEqual(liveMsg)
  })

  test("a matching server row confirms a pending row, and a later complete snapshot can remove it", () => {
    const store = newStore()
    recordLiveStickyMessage(store, "s1", liveMsg)
    const replaySameId = { ...tokenlessReplay, id: liveMsg.id, time: { created: 9500, completed: 9500 } }
    expect(reconcileStickyHistory(store, "s1", [replaySameId], true)).toEqual([liveMsg])
    expect(reconcileStickyHistory(store, "s1", [], false)).toEqual([liveMsg])
    expect(reconcileStickyHistory(store, "s1", [], true)).toEqual([])
    expect(getStickyHistory(store, "s1")).toBeUndefined()
  })

  test("complete server membership removes confirmed rows while incomplete pages keep them", () => {
    const store = newStore()
    expect(reconcileStickyHistory(store, "s1", [rich], true)).toEqual([rich])
    expect(reconcileStickyHistory(store, "s1", [], false)).toEqual([rich])
    expect(reconcileStickyHistory(store, "s1", [], true)).toEqual([])
    expect(getStickyHistory(store, "s1")).toBeUndefined()
  })

  test("the mirror preview overlays pending rows but never prunes and does not cache weak rows", () => {
    const store = newStore()
    recordLiveStickyMessage(store, "s1", liveMsg)
    const preview = previewStickyHistory(store, "s1", [rich, tokenlessReplay, inputOnlyStub])
    expect(preview.map((msg) => msg.id)).toEqual([
      liveMsg.id,
      rich.id,
      tokenlessReplay.id,
      inputOnlyStub.id,
    ])
    expect(getStickyHistory(store, "s1")?.map((msg) => msg.id)).toEqual([liveMsg.id, rich.id])
  })

  test("message removal deletes only the targeted sticky row", () => {
    const store = newStore()
    recordLiveStickyMessage(store, "s1", liveMsg)
    recordLiveStickyMessage(store, "s1", rich)
    invalidateStickyMessage(store, "s1", liveMsg.id)
    expect(getStickyHistory(store, "s1")?.map((msg) => msg.id)).toEqual([rich.id])
    invalidateStickyMessage(store, "s1", rich.id)
    expect(getStickyHistory(store, "s1")).toBeUndefined()
  })

  test("a live update cannot make a confirmed row survive complete-snapshot removal", () => {
    const store = newStore()
    reconcileStickyHistory(store, "s1", [rich], true)
    recordLiveStickyMessage(store, "s1", { ...rich, time: { created: 1000, completed: 3000 } })
    expect(reconcileStickyHistory(store, "s1", [], true)).toEqual([])
    expect(getStickyHistory(store, "s1")).toBeUndefined()
  })

  test("a removal tombstone prevents an older in-flight response from reviving the row", () => {
    const store = newStore()
    invalidateStickyMessage(store, "s1", liveMsg.id)
    expect(reconcileStickyHistory(store, "s1", [liveMsg], true)).toEqual([])
    recordLiveStickyMessage(store, "s1", liveMsg)
    expect(getStickyHistory(store, "s1")).toBeUndefined()
    invalidateStickyHistory(store, "s1")
    expect(reconcileStickyHistory(store, "s1", [liveMsg], true)).toEqual([liveMsg])
  })
})

describe("sticky message storage and live merge", () => {
  const rich = {
    id: "msg_rich",
    role: "assistant",
    modelID: "m1",
    providerID: "p1",
    time: { created: 1000, completed: 2000 },
    tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 900, write: 0 } },
    cost: 0.25,
  }

  test("mergeHistoryMessage accepts usage corrections that zero a field, but not a tokenless erase", () => {
    const merged = mergeHistoryMessage([rich], { ...rich, tokens: undefined, cost: 0 })
    expect(merged).toEqual([rich])
    const corrected = mergeHistoryMessage([rich], {
      ...rich,
      time: { created: 1000, completed: 3000 },
      cost: 0,
    })
    expect(corrected[0]?.cost).toBe(0)
    expect(corrected[0]?.tokens).toEqual(rich.tokens)
    const updated = mergeHistoryMessage([rich], {
      ...rich,
      time: { created: 1000, completed: 4000 },
      tokens: { input: 100, output: 250, reasoning: 0, cache: { read: 900, write: 0 } },
    })
    expect(updated[0]?.tokens?.output).toBe(250)
  })

  test("live rows stay bounded and sessions follow LRU order", () => {
    const store = new Map() as StickyHistoryStore
    recordLiveStickyMessage(store, "s1", rich, { maxSessions: 2 })
    recordLiveStickyMessage(store, "s2", rich, { maxSessions: 2 })
    recordLiveStickyMessage(store, "s1", { ...rich, time: { created: 3000, completed: 4000 } }, { maxSessions: 2 })
    recordLiveStickyMessage(store, "s3", rich, { maxSessions: 2 })
    expect([...store.keys()]).toEqual(["s1", "s3"])

    const oneSession = new Map() as StickyHistoryStore
    for (let i = 0; i < 4; i++) {
      recordLiveStickyMessage(
        oneSession,
        "s1",
        {
          ...rich,
          id: `msg_${i}`,
          time: { created: i * 1000, completed: i * 1000 + 500 },
        },
        { maxMessages: 2 },
      )
    }
    expect(getStickyHistory(oneSession, "s1")?.map((msg) => msg.id)).toEqual(["msg_2", "msg_3"])
  })

  test("session invalidation drops all rows", () => {
    const store = new Map() as StickyHistoryStore
    recordLiveStickyMessage(store, "s1", rich)
    invalidateStickyHistory(store, "s1")
    expect(getStickyHistory(store, "s1")).toBeUndefined()
  })

  test("preserves contextTokens on zero-billing interrupted ACP turns across live merge and sticky history", () => {
    const liveInterrupted: AssistantMessage = {
      id: "m_interrupted",
      role: "assistant",
      providerID: "acp",
      modelID: "gemini-4-neon",
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      cost: 0,
      contextTokens: 250_000,
      time: { created: 1000, completed: 2000 },
    }
    const loadedStripped: AssistantMessage = {
      id: "m_interrupted",
      role: "assistant",
      providerID: "acp",
      modelID: "gemini-4-neon",
      tokens: undefined,
      cost: 0,
      time: { created: 1000, completed: 2001 },
    }

    const store = new Map() as StickyHistoryStore
    recordLiveStickyMessage(store, "s1", liveInterrupted)
    const afterFirstReconcile = reconcileStickyHistory(store, "s1", [loadedStripped], true)
    expect(afterFirstReconcile).toEqual([liveInterrupted])

    // Second snapshot with no contextTokens must still preserve the confirmed row's contextTokens.
    const afterSecondReconcile = reconcileStickyHistory(store, "s1", [loadedStripped], true)
    expect(afterSecondReconcile).toEqual([liveInterrupted])

    // Live merge also prefers the row carrying valid contextTokens at equal usage tier.
    const merged = mergeHistoryMessage([liveInterrupted], loadedStripped)
    expect(merged).toEqual([liveInterrupted])

    // A newer loaded row with valid contextTokens still wins at equal usage tier.
    const loadedNewerCtx: AssistantMessage = {
      ...loadedStripped,
      contextTokens: 180_000,
      time: { created: 1000, completed: 2005 },
    }
    expect(reconcileStickyHistory(store, "s1", [loadedNewerCtx], true)).toEqual([loadedNewerCtx])

    // Complete snapshot omitting the confirmed row removes it normally.
    expect(reconcileStickyHistory(store, "s1", [], true)).toEqual([])
  })

  test("ignores zero/negative/non-finite contextTokens during sticky merge tie-breaking", () => {
    const validZeroBilling: AssistantMessage = {
      id: "m_ctx",
      role: "assistant",
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      cost: 0,
      contextTokens: 250_000,
      time: { created: 1000, completed: 2000 },
    }
    for (const badCtx of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const store = new Map() as StickyHistoryStore
      recordLiveStickyMessage(store, "s1", validZeroBilling)
      const badRow: AssistantMessage = {
        ...validZeroBilling,
        contextTokens: badCtx,
        time: { created: 1000, completed: 2005 },
      }
      expect(reconcileStickyHistory(store, "s1", [badRow], true)).toEqual([validZeroBilling])
    }
  })

  test("preserves cached usage when server mixes tokenless replay rows with newer live turns", () => {
    const store: StickyHistoryStore = new Map()
    recordLiveStickyMessage(store, "s1", rich)
    const tokenlessReplay: AssistantMessage = {
      id: rich.id,
      role: "assistant",
      modelID: "m1",
      providerID: "p1",
      time: { created: 1000, completed: 2000 },
    }
    const liveTurn2: AssistantMessage = {
      ...rich,
      id: "msg_live_2",
      time: { created: 10_000, completed: 12_000 },
      tokens: { input: 50, output: 80, reasoning: 0, cache: { read: 450, write: 0 } },
      cost: 0.1,
    }
    expect(reconcileStickyHistory(store, "s1", [tokenlessReplay, liveTurn2], true)).toEqual([
      rich,
      liveTurn2,
    ])

    const liveTurn2Updated = { ...liveTurn2, cost: 0.12 }
    expect(reconcileStickyHistory(store, "s1", [tokenlessReplay, liveTurn2Updated], true)).toEqual([
      rich,
      liveTurn2Updated,
    ])
  })

  test("backfill merges as confirmed rows: enriches matching server rows and never resurrects offline deletes on complete snapshots", () => {
    const store: StickyHistoryStore = new Map()
    const deleted: AssistantMessage = {
      ...rich,
      id: "msg_deleted",
      time: { created: 500, completed: 800 },
    }
    const keptDisk: AssistantMessage = {
      ...rich,
      id: "msg_kept",
      time: { created: 1000, completed: 2000 },
    }
    const keptTokenless: AssistantMessage = {
      id: "msg_kept",
      role: "assistant",
      modelID: "m1",
      providerID: "p1",
      time: { created: 1000, completed: 2000 },
    }

    // Complete server history has only msg_kept (msg_deleted was deleted offline):
    // msg_kept is enriched, msg_deleted is never resurrected across complete reconciles.
    expect(
      reconcileStickyHistory(store, "s1", [keptTokenless], true, { backfill: [deleted, keptDisk] }),
    ).toEqual([keptDisk])
    expect(reconcileStickyHistory(store, "s1", [keptTokenless], true)).toEqual([keptDisk])

    // Incomplete snapshot (e.g. capped history) retains missing backfill as confirmed
    // (`pending: false`), then a subsequent complete snapshot prunes it cleanly.
    const cappedStore: StickyHistoryStore = new Map()
    expect(
      reconcileStickyHistory(cappedStore, "s1", [keptTokenless], false, { backfill: [deleted, keptDisk] }),
    ).toEqual([deleted, keptDisk])
    expect(reconcileStickyHistory(cappedStore, "s1", [keptTokenless], true)).toEqual([keptDisk])
  })

  test("cold-start input-only server stub is filtered when backfill restores mature row", () => {
    const store: StickyHistoryStore = new Map()
    const diskRow: AssistantMessage = {
      ...rich,
      id: "msg_1",
      time: { created: 1000, completed: 2000 },
    }
    const serverStub: AssistantMessage = {
      id: "msg_1",
      role: "assistant",
      modelID: "stub-model",
      providerID: "stub",
      time: { created: 1000, completed: 2000 },
      tokens: { input: 261_300, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    }
    const unmatchedNewerStub: AssistantMessage = {
      id: "msg_stub_2",
      role: "assistant",
      modelID: "stub-model",
      providerID: "stub",
      time: { created: 9000, completed: 9000 },
      tokens: { input: 261_300, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    }
    expect(
      reconcileStickyHistory(store, "s1", [serverStub, unmatchedNewerStub], true, { backfill: [diskRow] }),
    ).toEqual([diskRow])
  })

  test("round-trips id-less message with agent through timeline record without double-counting", () => {
    const live: AssistantMessage = {
      role: "assistant",
      modelID: "gpt-4",
      providerID: "openai",
      agent: "build",
      time: { created: 1_700_000_000_123, completed: 1_700_000_002_123 },
      tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 800, write: 0 } },
      cost: 0.25,
    }
    const disk = recordToAssistantMessage(
      assistantMessageToRecord(live, "s1", "s1", "main", 1_700_000_002_200)!,
    )!
    const replay: AssistantMessage = {
      role: "assistant",
      modelID: "gpt-4",
      providerID: "openai",
      agent: "build",
      finish: "stop",
      time: { created: 1_700_000_000_123, completed: 1_700_000_002_123 },
    }
    const completeMerged = reconcileStickyHistory(new Map(), "s1", [replay], true, { backfill: [disk] })
    expect(completeMerged).toEqual([disk])
    const cappedMerged = reconcileStickyHistory(new Map(), "s1", [replay], false, { backfill: [disk] })
    expect(cappedMerged).toEqual([disk])
  })

  test("retains disk backfill on complete snapshots when ACP replays synthetic-ID tokenless or input-only rows", () => {
    const store = new Map()
    const diskLive: AssistantMessage = {
      id: "msg_c_live",
      role: "assistant",
      modelID: "gamma-acp",
      providerID: "acp",
      time: { created: 1000, completed: 2000 },
      tokens: { input: 200, output: 300, reasoning: 0, cache: { read: 800, write: 0 } },
      cost: 0.4,
    }
    const syntheticReplay: AssistantMessage = {
      id: "msg_rep_a_1",
      role: "assistant",
      modelID: "gemini-4-neon-high",
      providerID: "gemini-4-neon-high",
      finish: "stop",
      time: { created: 5000, completed: 5000 },
    }
    const restored = reconcileStickyHistory(store, "s1", [syntheticReplay], true, {
      backfill: [diskLive],
    })
    expect(restored.map((m) => m.id)).toEqual(["msg_c_live", "msg_rep_a_1"])
    expect(restored[0]?.tokens?.cache?.read).toBe(800)

    // Subsequent complete snapshot after a new live turn must keep diskLive alongside postTurn.
    const postTurn: AssistantMessage = {
      id: "msg_c_post",
      role: "assistant",
      modelID: "gamma-acp",
      providerID: "acp",
      time: { created: 6000, completed: 7000 },
      tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 900, write: 0 } },
      cost: 0.6,
    }
    const afterPost = reconcileStickyHistory(store, "s1", [syntheticReplay, postTurn], true, {
      backfill: [diskLive, postTurn],
    })
    expect(afterPost.map((m) => m.id)).toEqual(["msg_c_live", "msg_rep_a_1", "msg_c_post"])

    // Synthetic-ID input-only context stub newer than diskLive is filtered while diskLive is restored.
    const stubStore = new Map()
    const syntheticStub: AssistantMessage = {
      id: "msg_rep_bg_home",
      role: "assistant",
      modelID: "stub-model",
      providerID: "stub",
      finish: "stop",
      time: { created: 5000, completed: 5000 },
      tokens: { input: 261_300, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    }
    const stubRestored = reconcileStickyHistory(stubStore, "s2", [syntheticStub], true, {
      backfill: [diskLive],
    })
    expect(stubRestored.map((m) => m.id)).toEqual(["msg_c_live"])
    expect(stubRestored[0]?.tokens?.cache?.read).toBe(800)
  })
})
