#!/usr/bin/env bun
/**
 * Generate synthetic timeline records and render the README dashboard screenshot.
 *
 *   bun scripts/render-dashboard-screenshot.ts
 *   bun scripts/render-dashboard-screenshot.ts -o docs/assets/cache-hit-dashboard.png --end-date 2026-12-02
 *   bun scripts/render-dashboard-screenshot.ts --html-only /tmp/demo-dashboard.html
 */

import { spawnSync } from "child_process"
import { copyFileSync, mkdtempSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join, resolve } from "path"
import { fileURLToPath } from "url"
import { normalizeCostDisplay, normalizeCostDisplayEmbed } from "../src/format-cost.ts"
import type { LlmCallRecord } from "../src/timeline/types.ts"
import { genHTML } from "./timeline-dashboard.ts"

const DEFAULT_OUTPUT = resolve(
  fileURLToPath(new URL("..", import.meta.url)),
  "docs/assets/cache-hit-dashboard.png",
)

type DemoModel = {
  providerId: string
  modelId: string
  producer: string
  weight: number
}

const DEMO_MODELS: readonly DemoModel[] = [
  { providerId: "anthropic", modelId: "claude-sonnet-4-5", producer: "opencode/1.18.0", weight: 48 },
  { providerId: "deepseek", modelId: "deepseek-v3.2", producer: "opencode/1.18.0", weight: 28 },
  { providerId: "openai", modelId: "gpt-5.2-codex", producer: "opencode/1.18.0", weight: 16 },
  { providerId: "acp", modelId: "gemini-2.5-pro", producer: "pi", weight: 8 },
]

const DEFAULT_WIDTH = 900

const USAGE =
  "usage: bun scripts/render-dashboard-screenshot.ts [-o path] [--end-date YYYY-MM-DD] [--width px] [--html-only path] [--browser cmd]\n" +
  "  -o, --output     PNG output path (default: docs/assets/cache-hit-dashboard.png)\n" +
  "  --end-date       anchor end date YYYY-MM-DD (default: today)\n" +
  "  --width          target PNG width in px via Lanczos resize; 0 keeps raw 2x capture (default: 900)\n" +
  "  --html-only      write only the demo HTML to path and skip headless browser capture\n" +
  "  --browser        browser binary (auto-detects google-chrome-stable, chromium, chromium-browser)"

export type ScreenshotArgs = {
  output: string
  endDate: string
  width: number
  htmlOnly?: string
  browser?: string
  help: boolean
}

function localToday(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

export function parseArgs(argv: string[]): ScreenshotArgs {
  let output = DEFAULT_OUTPUT
  let endDate = localToday()
  let width = DEFAULT_WIDTH
  let htmlOnly: string | undefined
  let browser: string | undefined
  let help = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "-o" || a === "--output") {
      const next = argv[++i]
      if (!next) throw new Error("-o/--output requires a path")
      output = resolve(next)
    } else if (a === "--end-date") {
      const next = argv[++i]
      if (!next || !/^\d{4}-\d{2}-\d{2}$/.test(next)) {
        throw new Error("--end-date requires YYYY-MM-DD")
      }
      const [y, m, d] = next.split("-").map(Number)
      const parsed = new Date(y, m - 1, d, 12, 0, 0)
      if (parsed.getFullYear() !== y || parsed.getMonth() + 1 !== m || parsed.getDate() !== d) {
        throw new Error(`--end-date is not a valid calendar date: ${next}`)
      }
      endDate = next
    } else if (a === "--width") {
      const next = argv[++i]
      if (!next || !/^\d+$/.test(next)) throw new Error("--width requires a non-negative integer")
      width = Number(next)
    } else if (a === "--html-only") {
      const next = argv[++i]
      if (!next) throw new Error("--html-only requires a path")
      htmlOnly = resolve(next)
    } else if (a === "--browser") {
      const next = argv[++i]
      if (!next) throw new Error("--browser requires a command name or path")
      browser = next
    } else if (a === "-h" || a === "--help") {
      help = true
    } else {
      throw new Error(`unknown option ${a}`)
    }
  }
  return { output, endDate, width, htmlOnly, browser, help }
}

/** Deterministic synthetic records across ~11 months ending on `endDateStr`. */
export function buildDemoRecords(endDateStr: string): LlmCallRecord[] {
  let seed = 421337
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 4294967296
  }
  const pad = (n: number) => String(n).padStart(2, "0")
  const fmtDate = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`

  const [ey, em, ed] = endDateStr.split("-").map(Number)
  const end = new Date(Date.UTC(ey, em - 1, ed, 12, 0, 0))
  const start = new Date(end)
  start.setUTCDate(start.getUTCDate() - 331)

  const out: LlmCallRecord[] = []
  let seq = 1

  for (let cur = new Date(start); cur <= end; cur.setUTCDate(cur.getUTCDate() + 1)) {
    const dateStr = fmtDate(cur)
    const dow = cur.getUTCDay()
    const isWeekend = dow === 0 || dow === 6
    const monthsAgo = (end.getTime() - cur.getTime()) / (86_400_000 * 30)

    const activeProb =
      monthsAgo > 7 ? 0.35 : monthsAgo > 3 ? (isWeekend ? 0.45 : 0.78) : isWeekend ? 0.6 : 0.92
    if (rand() > activeProb && dateStr !== endDateStr) continue

    const intensity = rand()
    const numCalls =
      dateStr === endDateStr
        ? 12
        : intensity > 0.88
          ? Math.floor(5 + rand() * 5)
          : intensity > 0.55
            ? Math.floor(2 + rand() * 3)
            : Math.floor(1 + rand() * 2)

    const rootSes = `ses_demo_${dateStr.replace(/-/g, "")}_${Math.floor(rand() * 90 + 10)}`

    for (let i = 0; i < numCalls; i++) {
      const r = rand() * 100
      let acc = 0
      let model = DEMO_MODELS[0]
      for (const cand of DEMO_MODELS) {
        acc += cand.weight
        if (r <= acc) {
          model = cand
          break
        }
      }
      const isChild = i > 1 && rand() < 0.28
      const sesId = isChild ? `ses_sub_${seq}` : rootSes
      const hour = 9 + Math.floor((i / Math.max(1, numCalls)) * 11)
      const min = Math.floor(rand() * 58)
      const sec = Math.floor(rand() * 58)
      const created = `${dateStr}T${pad(hour)}:${pad(min)}:${pad(sec)}.000-08:00`
      const durMs = Math.round(1800 + rand() * 8200)
      const endSecTotal = hour * 3600 + min * 60 + sec + Math.floor(durMs / 1000)
      const endMs = durMs % 1000
      const endD = new Date(cur)
      endD.setUTCDate(endD.getUTCDate() + Math.floor(endSecTotal / 86_400))
      const remSec = endSecTotal % 86_400
      const endHour = Math.floor(remSec / 3600)
      const endMin = Math.floor((remSec % 3600) / 60)
      const endSec = remSec % 60
      const completedAt = `${fmtDate(endD)}T${pad(endHour)}:${pad(endMin)}:${pad(endSec)}.${String(endMs).padStart(3, "0")}-08:00`

      const scale = intensity > 0.82 ? 1.8 : intensity > 0.45 ? 1.0 : 0.45
      const cacheRead = Math.round((28_000 + i * 3_500 + rand() * 42_000) * scale)
      const input = Math.round((1_200 + rand() * 6_500) * scale)
      const output = Math.round((450 + rand() * 2_200) * scale)
      const cacheWrite = i === 0 || rand() < 0.15 ? Math.round((3_000 + rand() * 9_000) * scale) : 0
      const hitPercent = Number(((cacheRead / (cacheRead + input)) * 100).toFixed(1))
      const cost = Number(
        ((input * 3 + cacheRead * 0.3 + cacheWrite * 3.75 + output * 15) / 1_000_000).toFixed(5),
      )

      out.push({
        schema: 1,
        producer: model.producer,
        recordedAt: completedAt,
        sessionId: sesId,
        rootSessionId: rootSes,
        scope: isChild ? "child" : "main",
        messageKey: `${sesId}:msg_${seq++}`,
        providerId: model.providerId,
        modelId: model.modelId,
        created,
        completedAt,
        durationMs: durMs,
        isComplete: true,
        input,
        output,
        reasoning: 0,
        cacheRead,
        cacheWrite,
        cost,
        hitPercent,
        skippedForHit: false,
        skippedForMetrics: false,
        ttftMs: Math.round(320 + rand() * 950),
        tps: Number((45 + rand() * 65).toFixed(1)),
        tpot: Number((10 + rand() * 14).toFixed(1)),
      })
    }
  }

  return out
}

function findBrowser(preferred?: string): string | null {
  const candidates = preferred
    ? [preferred]
    : ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser"]
  for (const cmd of candidates) {
    const res = spawnSync("which", [cmd], { encoding: "utf8" })
    if (res.status === 0 && res.stdout.trim()) return res.stdout.trim()
  }
  return null
}

function downscalePng(src: string, dst: string, width: number): void {
  const magick = spawnSync("which", ["magick"], { encoding: "utf8" })
  if (magick.status === 0 && magick.stdout.trim()) {
    const res = spawnSync(magick.stdout.trim(), [src, "-filter", "Lanczos", "-resize", `${width}x`, dst], {
      stdio: "inherit",
    })
    if (res.status === 0) return
  }
  const py = spawnSync(
    "python3",
    [
      "-c",
      "import sys; from PIL import Image; im=Image.open(sys.argv[1]); w=int(sys.argv[3]); h=round(im.height*w/im.width); im.resize((w,h),Image.LANCZOS).save(sys.argv[2],optimize=True)",
      src,
      dst,
      String(width),
    ],
    { stdio: "inherit" },
  )
  if (py.status !== 0) {
    console.error("warning: neither ImageMagick nor Pillow could resize PNG; keeping raw capture")
    copyFileSync(src, dst)
  }
}

export async function main(argv: string[]): Promise<void> {
  let args: ScreenshotArgs
  try {
    args = parseArgs(argv)
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
  if (args.help) {
    console.error(USAGE)
    process.exit(0)
  }

  const records = buildDemoRecords(args.endDate)
  const cost = normalizeCostDisplayEmbed(normalizeCostDisplay(null))
  const html = genHTML(records, cost, { live: false })

  if (args.htmlOnly) {
    await Bun.write(args.htmlOnly, html)
    console.error(`Wrote demo HTML (${records.length} records) -> ${args.htmlOnly}`)
    return
  }

  const browser = findBrowser(args.browser)
  if (!browser) {
    console.error("No Chromium/Chrome binary found. Re-run with --html-only or --browser <cmd>.")
    process.exit(1)
  }

  const tmpDir = mkdtempSync(join(tmpdir(), "cache-hit-shot-"))
  const htmlPath = join(tmpDir, "dashboard.html")
  const rawPngPath = join(tmpDir, "raw.png")
  let exitCode = 0
  try {
    await Bun.write(htmlPath, html)
    const res = spawnSync(
      browser,
      [
        "--headless=new",
        "--disable-gpu",
        "--hide-scrollbars",
        "--lang=en-US",
        "--force-device-scale-factor=2",
        "--window-size=1460,1220",
        "--virtual-time-budget=4000",
        `--screenshot=${args.width > 0 ? rawPngPath : args.output}`,
        `file://${htmlPath}`,
      ],
      {
        stdio: "inherit",
        env: { ...process.env, TZ: "UTC", LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" },
      },
    )
    if (res.error) {
      console.error(`Failed to run ${browser}: ${res.error.message}`)
      exitCode = 1
    } else if (res.status !== 0) {
      exitCode = res.status ?? 1
    } else {
      if (args.width > 0) {
        downscalePng(rawPngPath, args.output, args.width)
      }
      console.error(`Captured ${records.length} demo records -> ${args.output}`)
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
  if (exitCode !== 0) process.exit(exitCode)
}

if (import.meta.main) {
  await main(process.argv.slice(2))
}
