import { afterAll, describe, expect, test } from "bun:test"
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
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
const switchRunner = join(import.meta.dir, "fixtures", "session-switch-runner.ts")
const restartRunner = join(import.meta.dir, "fixtures", "session-restart-runner.ts")
const builtEntry = join(root, "dist", "tui.js")

type SwitchResult = {
  pluginId: string
  frameA1: string
  frameB: string
  frameA2: string
  frameC1: string
  frameC2: string
  frameBgHome: string
}

type RestartResult = {
  frameRestartC1: string
  frameRestartC2: string
  frameNoCache: string
  frameInputStubRehydrated: string
}

const homeDir = mkdtempSync(join(tmpdir(), "cache-hit-switch-home-"))
const timelineDir = join(homeDir, "timeline")
mkdirSync(join(homeDir, ".config", "opencode"), { recursive: true })
writeFileSync(
  join(homeDir, ".config", "opencode", "cache-hit.json"),
  JSON.stringify({ timeline: { enabled: true, dir: timelineDir } }),
)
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

const harnessNow = String(Date.now())

async function runRunner<T>(scriptPath: string): Promise<T> {
  const proc = Bun.spawn(["bun", "--conditions=browser", scriptPath, installedEntry], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, HOME: homeDir, HARNESS_NOW: harnessNow },
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (exitCode !== 0) {
    throw new Error(`runner exited ${exitCode}\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`)
  }
  const json = stdout.trim().split("\n").at(-1) ?? ""
  return JSON.parse(json) as T
}

describe("V2 sidebar session switching", () => {
  test("updates hit %, model, and cost when sessionID changes reactively without unmounting", async () => {
    const res = await runRunner<SwitchResult>(switchRunner)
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

    // Background completions: both ses_bg_other (settled while viewing ses_b)
    // and ses_bg_home (settled while sidebar was unmounted on Home screen)
    // must be written to timeline JSONL and preserved in sticky live state.
    const files = readdirSync(timelineDir).filter((f) => f.endsWith(".jsonl"))
    expect(files.length).toBeGreaterThan(0)
    const records = files.flatMap((f) =>
      readFileSync(join(timelineDir, f), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    )
    const bgOther = records.find((r) => r.sessionId === "ses_bg_other")
    expect(bgOther).toBeDefined()
    expect(bgOther?.scope).toBe("main")
    expect(bgOther?.rootSessionId).toBe("ses_bg_other")
    expect(bgOther?.ttftMs).toBe(600)
    expect(bgOther?.toolDurations).toEqual([{ tool: "read", durationMs: 120 }])

    const bgHome = records.find((r) => r.sessionId === "ses_bg_home")
    expect(bgHome).toBeDefined()
    expect(bgHome?.scope).toBe("main")
    expect(bgHome?.rootSessionId).toBe("ses_bg_home")
    expect(bgHome?.ttftMs).toBe(400)
    expect(res.frameBgHome).toContain("80.0%")
    expect(res.frameBgHome).toContain("bg-home-model")

    // Cold-start restart (fresh process, empty stickyStore): rehydrates ses_c
    // from timeline JSONL despite tokenless replay and stale 261.3K input-only stub.
    const restart = await runRunner<RestartResult>(restartRunner)
    expect(restart.frameRestartC1).toContain("80.0%")
    expect(restart.frameRestartC1).toContain("gamma-acp")
    expect(restart.frameRestartC1).toContain("900ms")
    expect(restart.frameRestartC1).toContain("800 tok")
    expect(restart.frameRestartC1).toContain("300 tok")
    expect(restart.frameRestartC1).not.toContain("261.3K")

    // Post-restart live turn + session switch preserves both timeline-rehydrated
    // turns (800 read, 200 miss, 300 out) and new live turn (900 read, 100 miss, 200 out).
    expect(restart.frameRestartC2).toContain("90.0%")
    expect(restart.frameRestartC2).toContain("1.7K tok")
    expect(restart.frameRestartC2).toContain("500 tok")
    expect(restart.frameRestartC2).toContain("300 tok")

    // Uncached ACP session with tokenless replay and 261.3K input stub never displays 261.3K Miss.
    expect(restart.frameNoCache).not.toContain("261.3K")

    // Cold-start input-only replay stub (`ses_bg_home`) rehydrates from timeline and filters stub.
    expect(restart.frameInputStubRehydrated).toContain("80.0%")
    expect(restart.frameInputStubRehydrated).toContain("bg-home-model")
    expect(restart.frameInputStubRehydrated).not.toContain("261.3K")
  }, 30_000)
})
