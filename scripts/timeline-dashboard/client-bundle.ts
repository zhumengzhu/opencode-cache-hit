import { fileURLToPath } from "node:url"

const entryPath = fileURLToPath(new URL("./client.ts", import.meta.url))

const built = await Bun.build({
  entrypoints: [entryPath],
  target: "browser",
  format: "iife",
})

if (!built.success || built.outputs.length === 0) {
  const detail = built.logs.map((l) => l.message).join("; ")
  throw new Error(`Failed to bundle timeline-dashboard client: ${detail || "no output"}`)
}

const code = await built.outputs[0]!.text()
if (/<\/script|<!--/i.test(code)) {
  throw new Error("Bundled timeline-dashboard client unexpectedly contains a </script or <!-- sequence")
}

/** Browser-ready IIFE bundled once per process from strict TypeScript client modules. */
export const CLIENT_BUNDLE_JS: string = code
