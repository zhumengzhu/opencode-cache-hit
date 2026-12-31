import { createSignal } from "solid-js"
import type { V2Message } from "../../src/v2/types.ts"
import { createV2Harness, mountSidebar, runHarness, waitForFrame } from "./v2-sidebar-harness.ts"

/**
 * Cold-start restart E2E runner against timeline JSONL already on disk in HOME.
 *
 * Usage: bun --conditions=browser tests/fixtures/session-restart-runner.ts <bundle path>
 */
const { now, sessions, dbMessages, setStoreMessages, emitV2, loadAndSetup } = createV2Harness(process.argv[2])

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
// Tokenless ACP replay assigns synthetic `msg_rep_a_*` IDs (distinct from live `msg_c_live`).
const repC: V2Message = {
  id: "msg_rep_a_1",
  type: "assistant",
  agent: "Antigravity ACP Server",
  model: { id: "gemini-4-neon-high", providerID: "gemini-4-neon-high" },
  finish: "stop",
  time: { created: now - 4_000, completed: now - 1_000 },
}
// Cold-start synthetic-ID input-only context stub on a session whose timeline holds real turn usage (`ses_bg_home`).
const inputOnlyStub: V2Message = {
  id: "msg_rep_bg_home",
  type: "assistant",
  agent: "Antigravity ACP Server",
  model: { id: "stub-model", providerID: "stub" },
  finish: "stop",
  time: { created: now + 2_000, completed: now + 2_500 },
  tokens: { input: 261_300, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
}

sessions.set("ses_b", {
  id: "ses_b",
  model: { id: "beta-model", providerID: "prov-b" },
  cost: 0.75,
  tokens: { input: 500, output: 100, reasoning: 0, cache: { read: 500, write: 0 } },
})
sessions.set("ses_c", {
  id: "ses_c",
  cost: 0,
  tokens: { input: 261_300, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
})
sessions.set("ses_nocache", {
  id: "ses_nocache",
  cost: 0,
  tokens: { input: 261_300, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
})
sessions.set("ses_bg_home", {
  id: "ses_bg_home",
  cost: 0,
  tokens: { input: 261_300, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
})

dbMessages.set("ses_b", [msgB])
dbMessages.set("ses_c", [repC])
dbMessages.set("ses_nocache", [
  {
    id: "msg_rep_nocache",
    type: "assistant",
    agent: "Antigravity ACP Server",
    model: { id: "gemini-4-neon-high", providerID: "gemini-4-neon-high" },
    finish: "stop",
    time: { created: now, completed: now },
  },
])
dbMessages.set("ses_bg_home", [inputOnlyStub])

await runHarness(async () => {
  const { slotRender } = await loadAndSetup()
  const [sid, setSid] = createSignal("ses_c")
  setStoreMessages({ ses_c: [repC] })
  const view = await mountSidebar(slotRender, sid)

const frameRestartC1 = await waitForFrame(
  view,
  (f) => f.includes("gamma-acp") && f.includes("800 tok") && f.includes("900ms"),
)

const postTurnMsg: V2Message = {
  id: "msg_c_post",
  type: "assistant",
  agent: "build",
  model: { id: "gamma-acp", providerID: "acp" },
  cost: 0.6,
  finish: "stop",
  time: { created: now + 1_000, completed: now + 3_000 },
  tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 900, write: 0 } },
}
dbMessages.set("ses_c", [repC, postTurnMsg])
emitV2({
  type: "session.step.started",
  created: now + 1_000,
  data: {
    sessionID: "ses_c",
    assistantMessageID: "msg_c_post",
    agent: "build",
    model: { id: "gamma-acp", providerID: "acp" },
    started: now + 1_000,
  },
})
emitV2({
  type: "session.step.ended",
  created: now + 3_000,
  data: {
    sessionID: "ses_c",
    assistantMessageID: "msg_c_post",
    cost: 0.6,
    finish: "stop",
    tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 900, write: 0 } },
  },
})
await waitForFrame(view, (f) => f.includes("1.7K tok"))

setStoreMessages({ ses_b: [msgB] })
setSid("ses_b")
await waitForFrame(view, (f) => f.includes("beta-model"))

setStoreMessages({ ses_c: dbMessages.get("ses_c") ?? [] })
setSid("ses_c")
const frameRestartC2 = await waitForFrame(
  view,
  (f) => f.includes("gamma-acp") && f.includes("1.7K tok") && f.includes("90.0%"),
)

setStoreMessages({ ses_nocache: dbMessages.get("ses_nocache") ?? [] })
setSid("ses_nocache")
const frameNoCache = await waitForFrame(
  view,
  (f) => !f.includes("gamma-acp") && !f.includes("261.3K"),
)

// Cold-start input-only replay stub (`ses_bg_home`) triggers rehydration and restores real 80.0% usage.
setStoreMessages({ ses_bg_home: [inputOnlyStub] })
setSid("ses_bg_home")
const frameInputStubRehydrated = await waitForFrame(
  view,
  (f) => f.includes("bg-home-model") && f.includes("80.0%") && !f.includes("261.3K"),
)

  return { frameRestartC1, frameRestartC2, frameNoCache, frameInputStubRehydrated }
})
