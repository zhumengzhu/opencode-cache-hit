import { isAbsolute, resolve } from "node:path"
import { createComponent, createComputed, createRoot, createSignal, mergeProps, type Component } from "solid-js"
import { testRender } from "@opentui/solid"
import type { V2Context, V2Event, V2Message, V2Session } from "../../src/v2/types.ts"

/**
 * Drives the REAL compiled V2 TUI entry (`setup(ctx)`) the way OpenCode 2's
 * `Slot` component does:
 *   `createComponent(claim.render, mergeProps(() => ({ sessionID: sid() })))`
 *
 * The sidebar stays mounted while `sessionID` changes `ses_a -> ses_b -> ses_a`
 * (matching OpenCode's unkeyed `<Show when={session()}>` in `Sidebar`), and
 * leaving `ses_a` evicts its messages from the reactive store (matching
 * OpenCode's session eviction).
 *
 * Usage: bun --conditions=browser tests/fixtures/session-switch-runner.ts <bundle path>
 */
const arg = process.argv[2]
if (!arg) throw new Error("usage: session-switch-runner.ts <bundle path> [--restart]")
const isRestart = process.argv.includes("--restart")
const bundlePath = isAbsolute(arg) ? arg : resolve(process.cwd(), arg)

const reactive = createRoot(() => {
  const [value, setValue] = createSignal(0)
  let runs = 0
  createComputed(() => {
    value()
    runs++
  })
  setValue(1)
  return runs > 1
})
if (!reactive) {
  throw new Error("no reactive Solid runtime in this process: run with --conditions=browser")
}

const mod = (await import(bundlePath)) as {
  default: { id: string; setup: (ctx: V2Context) => () => void }
}

const now = Date.now()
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

const sessions = new Map<string, V2Session>([
  [
    "ses_a",
    {
      id: "ses_a",
      model: { id: "alpha-model", providerID: "prov-a" },
      cost: 0.25,
      tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 900, write: 0 } },
    },
  ],
  [
    "ses_b",
    {
      id: "ses_b",
      model: { id: "beta-model", providerID: "prov-b" },
      cost: 0.75,
      tokens: { input: 500, output: 100, reasoning: 0, cache: { read: 500, write: 0 } },
    },
  ],
])

const dbMessages = new Map<string, V2Message[]>([
  ["ses_a", [msgA]],
  ["ses_b", [msgB]],
])

// Reactive store mirrors OpenCode's `data.session.message.list(id)`: starts with
// `ses_a` loaded; leaving a session evicts its store messages until synced again.
const [storeMessages, setStoreMessages] = createSignal<Record<string, V2Message[]>>({
  ses_a: [msgA],
})

const eventListeners = new Map<string, Set<(event: V2Event) => void>>()
const emitV2 = (event: V2Event) => {
  for (const fn of eventListeners.get(event.type) ?? []) fn(event)
}

type SlotRender = Component<{ sessionID: string }>
let slotRender: SlotRender | undefined

const ctx: V2Context = {
  location: { directory: process.cwd() },
  theme: {},
  data: {
    session: {
      list: () => [...sessions.values()],
      get: (id) => sessions.get(id),
      sync: async () => {},
      invalidate: () => {},
      message: {
        list: (id) => storeMessages()[id] ?? [],
        get: (id, msgId) => (storeMessages()[id] ?? []).find((m) => m.id === msgId),
        sync: async (id) => {
          setStoreMessages((prev) => ({ ...prev, [id]: dbMessages.get(id) ?? [] }))
        },
      },
    },
    location: {
      provider: { list: () => [], sync: async () => {}, invalidate: () => {} },
      model: { list: () => [], sync: async () => {}, invalidate: () => {} },
    },
    on: (type, handler) => {
      const set = eventListeners.get(type) ?? new Set()
      set.add(handler)
      eventListeners.set(type, set)
      return () => set.delete(handler)
    },
  },
  client: {
    message: {
      list: async ({ sessionID }) => ({
        data: (dbMessages.get(sessionID) ?? []).slice().reverse(),
        cursor: { next: null },
      }),
    },
  },
  ui: {
    slot: (claim) => {
      if (claim.append === "sidebar.content") {
        slotRender = claim.render as SlotRender
      }
      return () => {}
    },
  },
}

if (isRestart) {
  // Fresh process cold-start restart against timeline JSONL already on disk in HOME.
  const repC: V2Message = {
    id: "msg_rep_a_1",
    type: "assistant",
    agent: "Antigravity ACP Server",
    model: { id: "gemini-4-neon-high", providerID: "gemini-4-neon-high" },
    finish: "stop",
    time: { created: now, completed: now },
  }
  sessions.clear()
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
  dbMessages.clear()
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

  mod.default.setup(ctx)
  if (!slotRender) throw new Error("plugin did not register sidebar.content")
  const [sid, setSid] = createSignal("ses_c")
  setStoreMessages({ ses_c: [repC] })
  const view = (await testRender(
    () => createComponent(slotRender as SlotRender, mergeProps(() => ({ sessionID: sid() }))),
    { width: 40, height: 30 },
  )) as unknown as {
    renderOnce: () => Promise<unknown>
    captureCharFrame: () => string
  }
  const waitSettle = async () => {
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setTimeout(r, 15))
      await view.renderOnce()
    }
    return view.captureCharFrame()
  }

  const frameRestartC1 = await waitSettle()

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
  await waitSettle()
  setStoreMessages({ ses_b: [msgB] })
  setSid("ses_b")
  await waitSettle()
  setStoreMessages({ ses_c: dbMessages.get("ses_c") ?? [] })
  setSid("ses_c")
  const frameRestartC2 = await waitSettle()

  setStoreMessages({ ses_nocache: dbMessages.get("ses_nocache") ?? [] })
  setSid("ses_nocache")
  const frameNoCache = await waitSettle()

  console.log(JSON.stringify({ frameRestartC1, frameRestartC2, frameNoCache }))
  process.exit(0)
}

mod.default.setup(ctx)
if (!slotRender) throw new Error("plugin did not register sidebar.content")

const [sessionID, setSessionID] = createSignal("ses_a")
const [mounted, setMounted] = createSignal(true)

const setup = (await testRender(
  () =>
    (mounted()
      ? createComponent(slotRender as SlotRender, mergeProps(() => ({ sessionID: sessionID() })))
      : null) as never,
  { width: 40, height: 30 },
)) as unknown as {
  renderOnce: () => Promise<unknown>
  captureCharFrame: () => string
}

const settle = async () => {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 15))
    await setup.renderOnce()
  }
  return setup.captureCharFrame()
}

// Record a live TTFT part on ses_a (1.2s after msgA.time.created)
emitV2({
  type: "session.text.started",
  created: (msgA.time?.created ?? now) + 1200,
  data: { sessionID: "ses_a", assistantMessageID: "msg_a1" },
})

const frameA1 = await settle()

// Switch ses_a -> ses_b, evicting ses_a from the store (as OpenCode 2 does)
setStoreMessages({ ses_b: [msgB] })
setSessionID("ses_b")
const frameB = await settle()

// Switch back ses_b -> ses_a, evicting ses_b from the store
setStoreMessages({ ses_a: [msgA] })
setSessionID("ses_a")
const frameA2 = await settle()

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
await settle()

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
const frameC1 = await settle()

// Switch ses_c -> ses_b -> ses_c (ACP server replays tokenless msg_rep_a_1)
setStoreMessages({ ses_b: [msgB] })
setSessionID("ses_b")
await settle()
setStoreMessages({ ses_c: dbMessages.get("ses_c") ?? [] })
setSessionID("ses_c")
const frameC2 = await settle()

// Scenario 3 (Background turn while viewing another session):
// Sidebar is on ses_b while ses_bg_other runs and completes.
sessions.set("ses_bg_other", { id: "ses_bg_other" })
setStoreMessages({ ses_b: [msgB] })
setSessionID("ses_b")
await settle()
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
await settle()

// Scenario 4 (Background turn while sidebar is unmounted, e.g. Home screen):
sessions.set("ses_bg_home", { id: "ses_bg_home" })
setMounted(false)
await settle()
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
await settle()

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
const frameBgHome = await settle()

console.log(JSON.stringify({ pluginId: mod.default.id, frameA1, frameB, frameA2, frameC1, frameC2, frameBgHome }))
process.exit(0)
