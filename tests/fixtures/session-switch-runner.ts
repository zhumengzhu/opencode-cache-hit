import { createSignal } from "solid-js"
import type { V2Message } from "../../src/v2/types.ts"
import { createV2Harness, mountSidebar, runHarness, settleFrames, waitForFrame } from "./v2-sidebar-harness.ts"

/**
 * Drives the REAL compiled V2 TUI entry (`setup(ctx)`) the way OpenCode 2's
 * `Slot` component does across session switches, ACP replay, and unmounted
 * background completions.
 *
 * Usage: bun --conditions=browser tests/fixtures/session-switch-runner.ts <bundle path>
 */
const { now, sessions, dbMessages, setStoreMessages, emitV2, loadAndSetup } = createV2Harness(process.argv[2])

const msgA: V2Message = {
  id: "msg_a1",
  type: "assistant",
  agent: "build",
  model: { id: "alpha-model", providerID: "prov-a" },
  cost: 0.25,
  finish: "stop",
  time: { created: now - 10_000, completed: now - 5_000 },
  tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 900, write: 0 } },
}
const msgB: V2Message = {
  id: "msg_b1",
  type: "assistant",
  agent: "build",
  model: { id: "beta-model", providerID: "prov-b" },
  cost: 0.75,
  finish: "stop",
  time: { created: now - 8_000, completed: now - 2_000 },
  tokens: { input: 500, output: 100, reasoning: 0, cache: { read: 500, write: 0 } },
}

sessions.set("ses_a", {
  id: "ses_a",
  model: { id: "alpha-model", providerID: "prov-a" },
  cost: 0.25,
  tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 900, write: 0 } },
})
sessions.set("ses_b", {
  id: "ses_b",
  model: { id: "beta-model", providerID: "prov-b" },
  cost: 0.75,
  tokens: { input: 500, output: 100, reasoning: 0, cache: { read: 500, write: 0 } },
})
dbMessages.set("ses_a", [msgA])
dbMessages.set("ses_b", [msgB])
setStoreMessages({ ses_a: [msgA] })

await runHarness(async () => {
  const { mod, slotRender } = await loadAndSetup()
  const [sessionID, setSessionID] = createSignal("ses_a")
  const [mounted, setMounted] = createSignal(true)
  const view = await mountSidebar(slotRender, sessionID, mounted)

// Record a live TTFT part on ses_a (1.2s after msgA.time.created)
emitV2({
  type: "session.text.started",
  created: (msgA.time?.created ?? now) + 1200,
  data: { sessionID: "ses_a", assistantMessageID: "msg_a1" },
})
const frameA1 = await waitForFrame(view, (f) => f.includes("alpha-model") && f.includes("1.2s"))

// Switch ses_a -> ses_b, evicting ses_a from the store (as OpenCode 2 does)
setStoreMessages({ ses_b: [msgB] })
setSessionID("ses_b")
const frameB = await waitForFrame(view, (f) => f.includes("beta-model") && !f.includes("alpha-model"))

// Switch back ses_b -> ses_a, evicting ses_b from the store
setStoreMessages({ ses_a: [msgA] })
setSessionID("ses_a")
const frameA2 = await waitForFrame(view, (f) => f.includes("alpha-model") && f.includes("1.2s"))

// Scenario 2 (ACP replay): ses_c receives a live step with real tokens, then
// switches away and back while the server replays tokenless `msg_rep_a_*` rows
// and a stale session aggregate (`input > 0, output: 0, cache.read: 0, cost: 0`).
sessions.set("ses_c", {
  id: "ses_c",
  cost: 0,
  tokens: { input: 182_577, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
})
dbMessages.set("ses_c", [
  {
    id: "msg_rep_a_1",
    type: "assistant",
    agent: "Antigravity ACP Server",
    model: { id: "gemini-4-neon-high", providerID: "gemini-4-neon-high" },
    finish: "stop",
    time: { created: now, completed: now },
  },
])
setStoreMessages({ ses_c: [] })
setSessionID("ses_c")
await settleFrames(view)

// Live turn lands on ses_c: 800/(800+200) = 80.0%, gamma-acp
emitV2({
  type: "session.step.started",
  created: now - 4_000,
  data: {
    sessionID: "ses_c",
    assistantMessageID: "msg_c_live",
    agent: "build",
    model: { id: "gamma-acp", providerID: "acp" },
    started: now - 4_000,
  },
})
emitV2({
  type: "session.text.started",
  created: now - 3_100,
  data: { sessionID: "ses_c", assistantMessageID: "msg_c_live" },
})
emitV2({
  type: "session.step.ended",
  created: now - 1_000,
  data: {
    sessionID: "ses_c",
    assistantMessageID: "msg_c_live",
    cost: 0.4,
    finish: "stop",
    tokens: { input: 200, output: 300, reasoning: 0, cache: { read: 800, write: 0 } },
  },
})
const frameC1 = await waitForFrame(view, (f) => f.includes("gamma-acp") && f.includes("900ms"))

// Switch ses_c -> ses_b -> ses_c (ACP server replays tokenless msg_rep_a_1)
setStoreMessages({ ses_b: [msgB] })
setSessionID("ses_b")
await waitForFrame(view, (f) => f.includes("beta-model"))
setStoreMessages({ ses_c: dbMessages.get("ses_c") ?? [] })
setSessionID("ses_c")
const frameC2 = await waitForFrame(view, (f) => f.includes("gamma-acp") && f.includes("800 tok"))

// Scenario 3 (Background turn while viewing another session):
sessions.set("ses_bg_other", { id: "ses_bg_other" })
setStoreMessages({ ses_b: [msgB] })
setSessionID("ses_b")
await waitForFrame(view, (f) => f.includes("beta-model"))
emitV2({
  type: "session.step.started",
  created: now - 3_000,
  data: {
    sessionID: "ses_bg_other",
    assistantMessageID: "msg_bg_other",
    agent: "build",
    model: { id: "bg-other-model", providerID: "acp" },
    started: now - 3_000,
  },
})
emitV2({
  type: "session.text.started",
  created: now - 2_400,
  data: { sessionID: "ses_bg_other", assistantMessageID: "msg_bg_other" },
})
emitV2({
  type: "session.tool.input.started",
  created: now - 2_000,
  data: { sessionID: "ses_bg_other", assistantMessageID: "msg_bg_other", id: "call_bg_1", name: "read" },
})
emitV2({
  type: "session.tool.success",
  created: now - 1_880,
  data: { sessionID: "ses_bg_other", assistantMessageID: "msg_bg_other", id: "call_bg_1" },
})
emitV2({
  type: "session.step.ended",
  created: now - 1_000,
  data: {
    sessionID: "ses_bg_other",
    assistantMessageID: "msg_bg_other",
    cost: 0.3,
    finish: "stop",
    tokens: { input: 150, output: 250, reasoning: 0, cache: { read: 850, write: 0 } },
  },
})
await settleFrames(view)

// Scenario 4 (Background turn while sidebar is unmounted, e.g. Home screen):
sessions.set("ses_bg_home", { id: "ses_bg_home" })
setMounted(false)
await settleFrames(view)
emitV2({
  type: "session.step.started",
  created: now - 2_000,
  data: {
    sessionID: "ses_bg_home",
    assistantMessageID: "msg_bg_home",
    agent: "build",
    model: { id: "bg-home-model", providerID: "acp" },
    started: now - 2_000,
  },
})
emitV2({
  type: "session.text.started",
  created: now - 1_600,
  data: { sessionID: "ses_bg_home", assistantMessageID: "msg_bg_home" },
})
emitV2({
  type: "session.step.ended",
  created: now - 500,
  data: {
    sessionID: "ses_bg_home",
    assistantMessageID: "msg_bg_home",
    cost: 0.2,
    finish: "stop",
    tokens: { input: 120, output: 180, reasoning: 0, cache: { read: 480, write: 0 } },
  },
})
await settleFrames(view)

// Remount sidebar on ses_bg_home with tokenless replay to verify sticky usage too
dbMessages.set("ses_bg_home", [
  {
    id: "msg_rep_a_home",
    type: "assistant",
    agent: "Antigravity ACP Server",
    model: { id: "bg-home-model", providerID: "bg-home-model" },
    finish: "stop",
    time: { created: now, completed: now },
  },
])
setStoreMessages({ ses_bg_home: [] })
setSessionID("ses_bg_home")
setMounted(true)
const frameBgHome = await waitForFrame(view, (f) => f.includes("bg-home-model") && f.includes("80.0%"))

  return { pluginId: mod.default.id, frameA1, frameB, frameA2, frameC1, frameC2, frameBgHome }
})
