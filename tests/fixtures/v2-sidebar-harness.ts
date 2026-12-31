import { isAbsolute, resolve } from "node:path"
import { createComponent, createComputed, createRoot, createSignal, mergeProps, type Component } from "solid-js"
import { testRender } from "@opentui/solid"
import type { V2Context, V2Event, V2Message, V2Session } from "../../src/v2/types.ts"

export type SlotRender = Component<{ sessionID: string }>

export type RenderedSidebar = {
  renderOnce: () => Promise<unknown>
  captureCharFrame: () => string
}

export function createV2Harness(bundleArg: string | undefined) {
  if (!bundleArg) throw new Error("usage: <runner> <bundle path>")
  const bundlePath = isAbsolute(bundleArg) ? bundleArg : resolve(process.cwd(), bundleArg)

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

  const now = Number(process.env.HARNESS_NOW ?? Date.now())
  const sessions = new Map<string, V2Session>()
  const dbMessages = new Map<string, V2Message[]>()
  const [storeMessages, setStoreMessages] = createSignal<Record<string, V2Message[]>>({})
  const eventListeners = new Map<string, Set<(event: V2Event) => void>>()
  let slotRender: SlotRender | undefined

  const emitV2 = (event: V2Event) => {
    for (const fn of eventListeners.get(event.type) ?? []) fn(event)
  }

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

  const loadAndSetup = async () => {
    const mod = (await import(bundlePath)) as {
      default: { id: string; setup: (ctx: V2Context) => () => void }
    }
    mod.default.setup(ctx)
    if (!slotRender) throw new Error("plugin did not register sidebar.content")
    return { mod, slotRender }
  }

  return {
    now,
    sessions,
    dbMessages,
    setStoreMessages,
    emitV2,
    loadAndSetup,
  }
}

export async function mountSidebar(
  slotRender: SlotRender,
  sessionID: () => string,
  mounted: () => boolean = () => true,
): Promise<RenderedSidebar> {
  return (await testRender(
    () =>
      (mounted()
        ? createComponent(slotRender, mergeProps(() => ({ sessionID: sessionID() })))
        : null) as never,
    { width: 40, height: 30 },
  )) as unknown as RenderedSidebar
}

/**
 * Poll microtasks and short event-loop turns until `predicate(frame)` passes or
 * `timeoutMs` elapses, avoiding brittle fixed-duration sleeps.
 */
export async function waitForFrame(
  view: RenderedSidebar,
  predicate: (frame: string) => boolean,
  timeoutMs = 2_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let frame = ""
  while (Date.now() < deadline) {
    await Promise.resolve()
    await view.renderOnce()
    frame = view.captureCharFrame()
    if (predicate(frame)) return frame
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error(`waitForFrame timed out after ${timeoutMs}ms; last frame:\n${frame}`)
}

export async function settleFrames(view: RenderedSidebar): Promise<string> {
  await Promise.resolve()
  await new Promise((r) => setTimeout(r, 15))
  await view.renderOnce()
  await new Promise((r) => setTimeout(r, 15))
  await view.renderOnce()
  return view.captureCharFrame()
}

export async function runHarness(fn: () => Promise<unknown>): Promise<never> {
  try {
    const out = await fn()
    console.log(JSON.stringify(out))
    process.exit(0)
  } catch (err) {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err))
    process.exit(1)
  }
}
