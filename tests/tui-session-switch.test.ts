import { afterAll, describe, expect, test } from "bun:test"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildTui } from "../scripts/build-tui.ts"

/**
 * Regression guard for OpenCode 2 session switching:
 * OpenCode's `Slot` mounts `sidebar.content` once with a reactive `mergeProps`
 * `{ sessionID }` proxy and keeps `<Sidebar>` mounted across session switches.
 * Destructuring `{ sessionID }` in `setup()` freezes the sidebar on the first
 * session, causing metrics to go stale or blank when switching sessions.
 */
const root = join(import.meta.dir, "..")
const runner = join(import.meta.dir, "fixtures", "session-switch-runner.ts")
const builtEntry = join(root, "dist", "tui.js")

type SwitchResult = {
  pluginId: string
  frameA1: string
  frameB: string
  frameA2: string
  frameC1: string
  frameC2: string
}

const homeDir = mkdtempSync(join(tmpdir(), "cache-hit-switch-home-"))
const siteDir = mkdtempSync(join(tmpdir(), "cache-hit-switch-site-"))
afterAll(() => {
  rmSync(homeDir, { recursive: true, force: true })
  rmSync(siteDir, { recursive: true, force: true })
})

await buildTui()

const installedPkg = join(siteDir, "node_modules", "opencode-cache-hit")
mkdirSync(join(installedPkg, "dist"), { recursive: true })
copyFileSync(builtEntry, join(installedPkg, "dist", "tui.js"))
copyFileSync(join(root, "package.json"), join(installedPkg, "package.json"))
symlinkSync(join(root, "node_modules"), join(installedPkg, "node_modules"), "dir")
const installedEntry = join(installedPkg, "dist", "tui.js")

async function runSwitch(): Promise<SwitchResult> {
  const proc = Bun.spawn(["bun", "--conditions=browser", runner, installedEntry], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, HOME: homeDir },
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (exitCode !== 0) {
    throw new Error(`switch runner exited ${exitCode}\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`)
  }
  const json = stdout.trim().split("\n").at(-1) ?? ""
  return JSON.parse(json) as SwitchResult
}

describe("V2 sidebar session switching", () => {
  test("updates hit %, model, and cost when sessionID changes reactively without unmounting", async () => {
    const res = await runSwitch()
    expect(res.pluginId).toBe("opencode-cache-hit")

    // Initial session A: 900/(900+100) = 90.0%, alpha-model, TTFT 1.2s
    expect(res.frameA1).toContain("90.0%")
    expect(res.frameA1).toContain("alpha-model")
    expect(res.frameA1).toContain("1.2s")

    // Switch to session B: 500/(500+500) = 50.0%, beta-model
    expect(res.frameB).toContain("50.0%")
    expect(res.frameB).toContain("beta-model")
    expect(res.frameB).not.toContain("alpha-model")

    // Switch back to session A: restores 90.0%, alpha-model, and sticky TTFT 1.2s
    expect(res.frameA2).toContain("90.0%")
    expect(res.frameA2).toContain("alpha-model")
    expect(res.frameA2).toContain("1.2s")

    // ACP replay scenario: ses_c live turn (80.0%, gamma-acp, 900ms TTFT) stays
    // sticky after switching ses_c -> ses_b -> ses_c even when server replays
    // tokenless `msg_rep_a_*` rows and a stale `cache.read: 0, output: 0` session.
    expect(res.frameC1).toContain("80.0%")
    expect(res.frameC1).toContain("gamma-acp")
    expect(res.frameC1).toContain("900ms")
    expect(res.frameC1).toMatch(/Model:\s+gamma-acp/)
    expect(res.frameC1).not.toMatch(/Model:\s+gemini-4-neon-high/)

    expect(res.frameC2).toContain("80.0%")
    expect(res.frameC2).toContain("gamma-acp")
    expect(res.frameC2).toContain("900ms")
    expect(res.frameC2).toContain("800 tok")
    expect(res.frameC2).toContain("300 tok")
    expect(res.frameC2).toMatch(/Model:\s+gamma-acp/)
    expect(res.frameC2).not.toMatch(/Model:\s+gemini-4-neon-high/)
  }, 30_000)
})
