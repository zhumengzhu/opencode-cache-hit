/** @jsxImportSource @opentui/solid */
import { createPluginRuntime } from "./plugin-runtime.ts"
import { CacheHitSidebarHost } from "./sidebar-host.tsx"
import { createV2Api } from "./v2/adapter.ts"
import { toThemeRecord } from "./v2/map.ts"
import { PLUGIN_ID } from "./v2/server.ts"
import type { V2Context } from "./v2/types.ts"
import { toTuiApi, type V1TuiApi } from "./v1-map.ts"

export { PLUGIN_ID }

/** OpenCode 1: TUI slot API. This path maps legacy events onto `TuiEvent`. */
export const tui = async (api: V1TuiApi) => {
  const tuiApi = toTuiApi(api)
  const runtime = createPluginRuntime(tuiApi)
  api.slots.register({
    order: 56,
    slots: {
      sidebar_content(ctx, props) {
        return (
          <CacheHitSidebarHost
            sessionId={props.session_id ?? ""}
            theme={ctx.theme.current}
            api={tuiApi}
            runtime={runtime}
          />
        )
      },
    },
  })
}

/**
 * OpenCode 2: `Plugin.define({ id, setup })`. Plain object (no
 * `@opencode/plugin` import) — V2 substitutes that specifier, V1 does not, so a
 * runtime import of it would break V1 loading.
 */
export const setup = (ctx: V2Context) => {
  const api = createV2Api(ctx)
  const runtime = createPluginRuntime(api)
  // Do not destructure `props` or pass `props.sessionID` through a helper:
  // OpenCode 2's Slot mounts `render` once with a reactive `mergeProps` proxy,
  // so reading `props.sessionID` directly in JSX keeps Solid reactivity alive.
  const unregister = ctx.ui.slot({
    append: "sidebar.content",
    render: (props) => (
      <CacheHitSidebarHost
        sessionId={props.sessionID ?? ""}
        theme={toThemeRecord(ctx.theme)}
        api={api}
        runtime={runtime}
      />
    ),
  })
  return () => {
    runtime.dispose()
    unregister?.()
    api.dispose()
  }
}

const plugin = { id: PLUGIN_ID, tui, setup }
export default plugin
