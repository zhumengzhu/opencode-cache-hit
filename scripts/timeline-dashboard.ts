#!/usr/bin/env bun
/**
 * Timeline JSONL -> interactive HTML dashboard (Bun, no npm deps).
 *
 *   bun scripts/timeline-dashboard.ts                                     # auto-detect logs/
 *   bun scripts/timeline-dashboard.ts ~/logs/timeline-*.jsonl             # globs expanded by script
 *   bun scripts/timeline-dashboard.ts --open                              # open browser after write
 *   bun scripts/timeline-dashboard.ts -o /tmp/report.html                 # custom output
 *   bun scripts/timeline-dashboard.ts --serve                             # live HTTP server (127.0.0.1:8787)
 *   bun scripts/timeline-dashboard.ts --serve --port 9000 --open          # live server + open browser
 *
 * Default static output: /tmp/timeline-dashboard-YYYY-MM-DD-HHmmss.html
 * Browser is NOT opened unless you pass --open.
 */

import { spawnSync } from "child_process"
import { existsSync, readFileSync, readdirSync, statSync } from "fs"
import { homedir } from "os"
import { basename, dirname, resolve } from "path"
import { Glob } from "bun"
import {
  createCostFormatter,
  normalizeCostDisplay,
  normalizeCostDisplayEmbed,
  type CostDisplayEmbed,
} from "../src/format-cost.ts"
import { validContextTokens } from "../src/context-tokens.ts"
import { loadPluginConfig } from "../src/load-config.ts"
import { recomputeRecordCost } from "../src/dynamic-pricing/recompute.ts"
import type { DynamicPricingConfig } from "../src/dynamic-pricing/types.ts"
import type { PluginConfig } from "../src/plugin-config.ts"
import { mergeRecordInto } from "../src/timeline/dedupe.ts"
import type { LlmCallRecord } from "../src/timeline/types.ts"
import type { ProviderInfo } from "../src/types.ts"
import { parseJsonc } from "../src/jsonc.ts"
import { CLIENT_BUNDLE_JS } from "./timeline-dashboard/client-bundle.ts"
import { isValidDayStr } from "./timeline-dashboard/date-utils.ts"

export { isValidDayStr }

function parseProviderCost(c: Record<string, unknown>): ProviderInfo["models"][string]["cost"] {
  const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0)
  const nestCache = c.cache as { read?: unknown; write?: unknown } | undefined
  const over = c.context_over_200k as Record<string, unknown> | undefined
  const overCache = over?.cache as { read?: unknown; write?: unknown } | undefined
  return {
    input: num(c.input),
    output: num(c.output),
    cache: {
      read: num(c.cache_read ?? c.cacheRead ?? nestCache?.read),
      write: num(c.cache_write ?? c.cacheWrite ?? nestCache?.write),
    },
    context_over_200k: over
      ? {
          input: num(over.input),
          output: num(over.output),
          cache: {
            read: num(over.cache_read ?? over.cacheRead ?? overCache?.read),
            write: num(over.cache_write ?? over.cacheWrite ?? overCache?.write),
          },
        }
      : undefined,
  }
}

/**
 * Load static prices (incl. context_over_200k) from `opencode.json` or `opencode.jsonc`
 * (supports both V1 `provider` and V2 `providers`) for offline recompute.
 * Missing file → empty array; parse failure warns and returns an empty array.
 */
export function loadOpencodeProviders(configPath?: string): ProviderInfo[] {
  const candidates = configPath
    ? [configPath]
    : process.env.OPENCODE_CONFIG
      ? [process.env.OPENCODE_CONFIG]
      : [
          `${homedir()}/.config/opencode/opencode.json`,
          `${homedir()}/.config/opencode/opencode.jsonc`,
        ]
  const path = candidates.find((p) => existsSync(p))
  if (!path) return []
  try {
    const raw = parseJsonc<{
      provider?: Record<string, unknown>
      providers?: Record<string, unknown>
    }>(readFileSync(path, "utf8"))
    const out: ProviderInfo[] = []
    const section = raw.provider ?? raw.providers ?? {}
    for (const [pid, pv] of Object.entries(section)) {
      const po = pv as { models?: Record<string, unknown> } | undefined
      if (!po?.models) continue
      const models: ProviderInfo["models"] = {}
      for (const [mid, mv] of Object.entries(po.models)) {
        const mo = mv as { cost?: Record<string, unknown> } | undefined
        const c = mo?.cost
        if (!c || typeof c !== "object") continue
        models[mid] = { cost: parseProviderCost(c) }
      }
      if (Object.keys(models).length > 0) out.push({ id: pid, models })
    }
    return out
  } catch {
    console.error(`warning: failed to read or parse ${path}; offline dynamic pricing is disabled`)
    return []
  }
}

export function injectDynamicCosts(
  records: LlmCallRecord[],
  providers: ReadonlyArray<ProviderInfo>,
  rules: DynamicPricingConfig,
): number {
  let injected = 0
  for (const r of records) {
    const dc = recomputeRecordCost(r, providers, rules)
    if (dc !== null) {
      r.dynCost = dc
      injected++
    }
  }
  return injected
}

function timestampSuffix(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

export type ParsedArgs = {
  patterns: string[]
  output: string
  outputExplicit: boolean
  open: boolean
  serve: boolean
  host: string
  port: number
  help: boolean
}

const USAGE =
  "usage: bun scripts/timeline-dashboard.ts [files...] [-o path] [--open] [--serve] [--port N] [--host ADDR]\n" +
  "  -o, --output  write static HTML to a custom path (default: /tmp/timeline-dashboard-<ts>.html)\n" +
  "  --open        open the HTML file or server URL in the default browser (macOS/Linux/Windows)\n" +
  "  --serve       start a live HTTP server with manual/auto refresh (works over SSH tunnels)\n" +
  "  --port N      port for --serve (default: 8787; 0 for an ephemeral port)\n" +
  "  --host ADDR   bind address for --serve (default: 127.0.0.1)"

function splitFlagValue(arg: string): [string, string | undefined] {
  const eq = arg.indexOf("=")
  return eq === -1 ? [arg, undefined] : [arg.slice(0, eq), arg.slice(eq + 1)]
}

function validateHost(host: string): string {
  if (!host || /[\s/?#@]/.test(host)) {
    throw new Error(`--host invalid address: ${host || "(empty)"}`)
  }
  return host
}

export function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = []
  let output = `/tmp/timeline-dashboard-${timestampSuffix()}.html`
  let outputExplicit = false
  let open = false
  let serve = false
  let host = "127.0.0.1"
  let port = 8787
  let help = false

  for (const a of argv) {
    if (a === "--") break
    if (a === "-h" || a === "--help") {
      return { patterns: positional, output, outputExplicit, open, serve, host, port, help: true }
    }
  }

  let afterDash = false
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]
    if (afterDash) {
      positional.push(raw)
      continue
    }
    if (raw === "--") {
      afterDash = true
      continue
    }
    const [flag, inlineVal] = splitFlagValue(raw)
    const takeValue = (errMsg: string): string => {
      if (inlineVal !== undefined) {
        if (!inlineVal) throw new Error(errMsg)
        return inlineVal
      }
      const next = argv[++i]
      if (!next || next.startsWith("-")) throw new Error(errMsg)
      return next
    }
    if (flag === "-o" || flag === "--output") {
      output = takeValue("-o/--output requires a path")
      outputExplicit = true
    } else if (flag === "--open" && inlineVal === undefined) {
      open = true
    } else if (flag === "--serve" && inlineVal === undefined) {
      serve = true
    } else if (flag === "--port") {
      const next = inlineVal !== undefined ? inlineVal : argv[++i]
      if (!next || !/^\d+$/.test(next)) throw new Error("--port requires an integer between 0 and 65535")
      const n = Number(next)
      if (!Number.isInteger(n) || n < 0 || n > 65535) {
        throw new Error("--port requires an integer between 0 and 65535")
      }
      port = n
    } else if (flag === "--host") {
      host = validateHost(takeValue("--host requires an address"))
    } else if (raw.startsWith("-")) {
      throw new Error(`unknown option ${raw}`)
    } else {
      positional.push(raw)
    }
  }
  return { patterns: positional, output, outputExplicit, open, serve, host, port, help }
}

function expandUserPath(p: string): string {
  if (p.startsWith("~/")) return resolve(homedir(), p.slice(2))
  return p
}

function isTimelineLogFile(name: string): boolean {
  return name.startsWith("timeline-") && /\.jsonl(\.\d+)?$/.test(name)
}

/**
 * Does this path use glob syntax? Written with `includes` on purpose: a character class
 * such as `[?*[]` closes at the `[`, so `/[?*[]]/` silently also demands a literal `]`
 * and every real glob fell through to the literal-path branch.
 */
function hasGlobMeta(p: string): boolean {
  return p.includes("*") || p.includes("?") || p.includes("[")
}

export async function expandPattern(pattern: string): Promise<string[]> {
  const p = expandUserPath(pattern)
  if (!hasGlobMeta(p)) {
    const abs = resolve(p)
    // A directory passes `existsSync` but `Bun.file().text()` rejects with a raw stack trace.
    return existsSync(abs) && statSync(abs).isFile() ? [abs] : []
  }
  const dir = resolve(dirname(p))
  const base = basename(p)
  if (!existsSync(dir)) return []
  const glob = new Glob(base)
  const out: string[] = []
  for await (const file of glob.scan({ cwd: dir, onlyFiles: true, absolute: true })) {
    if (isTimelineLogFile(basename(file))) out.push(file)
  }
  return out.sort()
}

export async function resolveInputPaths(patterns: string[]): Promise<string[]> {
  if (patterns.length > 0) {
    const paths: string[] = []
    for (const pat of patterns) {
      paths.push(...(await expandPattern(pat)))
    }
    return [...new Set(paths)].sort()
  }
  const logDir = resolve(homedir(), ".local/share/opencode/logs/cache-hit")
  if (!existsSync(logDir)) return []
  return readdirSync(logDir)
    .filter(isTimelineLogFile)
    .sort()
    .map((f) => resolve(logDir, f))
}

function isValidCreatedDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}(?:$|T\d{2}:\d{2})/.test(value)) return false
  const y = Number(value.slice(0, 4))
  if (y < 2024) return false
  if (!isValidDayStr(value.slice(0, 10))) return false
  return Number.isFinite(Date.parse(value))
}

export function isValidRecord(v: unknown): v is LlmCallRecord {
  if (!v || typeof v !== "object") return false
  const r = v as Record<string, unknown>
  if (r.schema !== 1) return false
  if (typeof r.created !== "string" || !isValidCreatedDate(r.created)) return false
  if (typeof r.sessionId !== "string" || typeof r.rootSessionId !== "string") return false
  if (r.scope !== "main" && r.scope !== "child") return false
  for (const k of ["input", "output", "reasoning", "cacheRead", "cacheWrite", "cost"] as const) {
    if (typeof r[k] !== "number" || !Number.isFinite(r[k])) return false
  }
  if (r.hitPercent != null && (typeof r.hitPercent !== "number" || !Number.isFinite(r.hitPercent))) {
    return false
  }
  if (r.contextTokens !== undefined && validContextTokens(r.contextTokens) === undefined) {
    return false
  }
  return true
}

export function sortKey(r: LlmCallRecord): number {
  const ts = r.completedAt ?? r.created
  return new Date(ts).getTime() || 0
}

export function parseRecordLines(
  text: string,
  records: LlmCallRecord[],
  indexByKey: Map<string, number>,
): { skippedInvalid: number; skippedMalformed: number } {
  let skippedInvalid = 0
  let skippedMalformed = 0
  for (const line of text.split("\n")) {
    const s = line.trim()
    if (!s) continue
    try {
      const parsed: unknown = JSON.parse(s)
      if (!isValidRecord(parsed)) {
        skippedInvalid++
        continue
      }
      mergeRecordInto(records, indexByKey, parsed)
    } catch {
      skippedMalformed++
    }
  }
  return { skippedInvalid, skippedMalformed }
}

export async function loadRecords(paths: string[]): Promise<LlmCallRecord[]> {
  const records: LlmCallRecord[] = []
  const indexByKey = new Map<string, number>()
  let skippedInvalid = 0
  let skippedMalformed = 0
  for (const p of paths) {
    if (!existsSync(p)) continue
    const text = await Bun.file(p).text()
    const res = parseRecordLines(text, records, indexByKey)
    skippedInvalid += res.skippedInvalid
    skippedMalformed += res.skippedMalformed
  }
  if (skippedInvalid > 0 || skippedMalformed > 0) {
    console.error(
      `skipped ${skippedInvalid} invalid record(s) and ${skippedMalformed} unparseable line(s)`,
    )
  }
  records.sort((a, b) => sortKey(a) - sortKey(b))
  return records
}

function summarizeStats(data: LlmCallRecord[]) {
  const sessionIds = new Set(data.map((r) => r.rootSessionId || "(unknown)"))
  return {
    totalCalls: data.length,
    totalSessions: sessionIds.size,
    totalCost: data.reduce((s, r) => s + (r.dynCost ?? r.cost), 0),
  }
}

/** Safe JSON inside <script> (prevents </script> breakout). */
function embedJson(json: string): string {
  return json.replace(/</g, "\\u003c")
}

export function genHTML(
  data: LlmCallRecord[],
  cost: CostDisplayEmbed,
  options?: { live?: boolean; initialEtag?: string; initialCursor?: string },
): string {
  const live = options?.live === true
  const jsonData = embedJson(JSON.stringify(data))
  const jsonCost = embedJson(JSON.stringify(cost))
  const jsonInitialEtag = embedJson(JSON.stringify(options?.initialEtag ?? null))
  const jsonInitialCursor = embedJson(JSON.stringify(options?.initialCursor ?? null))
  const liveBarHtml = live
    ? `<div class="live-bar" id="liveBar">
  <button type="button" id="btnRefresh">Refresh</button>
  <label for="autoRefresh">Auto</label>
  <select id="autoRefresh">
    <option value="0" selected>Off</option>
    <option value="5000">5s</option>
    <option value="15000">15s</option>
    <option value="30000">30s</option>
  </select>
  <span class="muted" id="liveStatus"></span>
</div>`
    : ""

  const template = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Timeline Dashboard</title>
<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.7"></script>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0d1117;color:#e6edf3;padding:20px;max-width:1400px;margin:auto}
h1{font-size:24px;margin-bottom:8px;color:#f0f6fc}
h2{font-size:16px;margin:24px 0 8px;color:#e6edf3;border-bottom:1px solid #30363d;padding-bottom:4px}
.sub{color:#8b949e;font-size:13px;margin-bottom:16px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:12px;margin-bottom:20px}
.card{background:#161b22;border:1px solid #30363d;border-radius:8px;padding:14px 16px}
.card .val{font-size:22px;font-weight:600;color:#f0f6fc;margin-top:4px}
.card .lbl{font-size:12px;color:#8b949e;text-transform:uppercase;letter-spacing:.05em}
.card .subval{font-size:13px;color:#8b949e;margin-top:2px}
.activity-heatmap{background:#161b22;border:1px solid #30363d;border-radius:8px;padding:14px 16px 12px;margin-bottom:16px}
.hm-head{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:10px}
.hm-title{font-size:14px;font-weight:500;color:#e6edf3}
.hm-metrics{display:inline-flex;align-items:center;gap:2px;background:#0d1117;border:1px solid #30363d;border-radius:6px;padding:2px}
.hm-metric{background:transparent;color:#8b949e;border:1px solid transparent;border-radius:4px;padding:3px 9px;font-size:12px;font-weight:500;cursor:pointer;line-height:1.2}
.hm-metric:hover{color:#e6edf3;background:#161b22}
.hm-metric.active{background:#1f6feb33;color:#58a6ff;border-color:#388bfd66}
.hm-metric:focus-visible,.hm-cell:focus-visible{outline:2px solid #58a6ff;outline-offset:1px}
.hm-scroll{overflow-x:auto;padding:4px;margin:-4px}
.hm-matrix{display:grid;grid-template-columns:28px repeat(53,minmax(11px,1fr));grid-template-rows:16px repeat(7,auto);gap:3px;min-width:740px;align-items:center}
.hm-month{font-size:11px;color:#8b949e;line-height:16px;white-space:nowrap;overflow:visible;user-select:none;align-self:end}
.hm-dow{font-size:11px;color:#8b949e;line-height:1;user-select:none;text-align:right;padding-right:4px}
.hm-cell{display:block;width:100%;aspect-ratio:1;padding:0;min-width:0;min-height:0;border-radius:3px;border:1px solid rgba(240,246,252,.06);background:#21262d;cursor:pointer;transition:transform .12s ease,opacity .15s ease,border-color .12s ease}
.hm-cell:hover{transform:scale(1.15);border-color:rgba(240,246,252,.35);z-index:2;position:relative}
.hm-cell:disabled{cursor:default}
.hm-cell:disabled:hover{transform:none;border-color:rgba(240,246,252,.06)}
.hm-cell[data-level="0"]{background:#21262d}
.hm-cell[data-level="1"]{background:#0e4429}
.hm-cell[data-level="2"]{background:#006d32}
.hm-cell[data-level="3"]{background:#26a641}
.hm-cell[data-level="4"]{background:#39d353}
.hm-cell[data-mode="hit"][data-level="1"]{background:#da3633}
.hm-cell[data-mode="hit"][data-level="2"]{background:#9e6a03}
.hm-cell[data-mode="hit"][data-level="3"]{background:#238636}
.hm-cell[data-mode="hit"][data-level="4"]{background:#39d353}
.hm-cell.hm-dim{opacity:.32}
.hm-cell.hm-dim:hover{opacity:.85}
.hm-cell.hm-selected{outline:1.5px solid #58a6ff;outline-offset:1px;border-color:#58a6ff;z-index:1;position:relative}
.hm-foot{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-top:10px;font-size:12px;color:#8b949e;font-variant-numeric:tabular-nums}
.hm-legend{display:inline-flex;align-items:center;gap:4px;font-size:11px;color:#8b949e}
.hm-swatch{display:inline-block;width:11px;height:11px;border-radius:2px;border:1px solid rgba(240,246,252,.06)}
.hm-swatch[data-level="0"]{background:#21262d}
.hm-swatch[data-level="1"]{background:#0e4429}
.hm-swatch[data-level="2"]{background:#006d32}
.hm-swatch[data-level="3"]{background:#26a641}
.hm-swatch[data-level="4"]{background:#39d353}
.hm-legend[data-mode="hit"] .hm-swatch[data-level="1"]{background:#da3633}
.hm-legend[data-mode="hit"] .hm-swatch[data-level="2"]{background:#9e6a03}
.hm-legend[data-mode="hit"] .hm-swatch[data-level="3"]{background:#238636}
.hm-legend[data-mode="hit"] .hm-swatch[data-level="4"]{background:#39d353}
@media (prefers-reduced-motion:reduce){.hm-cell{transition:none}.hm-cell:hover{transform:none}}
.model-mix{background:#161b22;border:1px solid #30363d;border-radius:8px;padding:14px 16px 10px;margin-bottom:16px}
.model-mix-head{display:flex;justify-content:space-between;align-items:baseline;gap:12px;margin-bottom:8px}
.model-mix-title{font-size:14px;font-weight:500;color:#e6edf3}
.model-mix-meta{font-size:12px;color:#8b949e}
.mx-rows{display:flex;flex-direction:column;gap:2px}
.mx-row{display:grid;grid-template-columns:10px minmax(140px,260px) minmax(80px,1fr) 58px 74px;align-items:center;gap:10px;padding:5px 0;font-size:13px}
.mx-dot{width:8px;height:8px;border-radius:50%;justify-self:center}
.mx-name{color:#e6edf3;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mx-track{height:8px;background:#21262d;border-radius:999px;overflow:hidden}
.mx-fill{display:block;height:100%;border-radius:999px;transition:width .25s ease}
.mx-pct{text-align:right;font-variant-numeric:tabular-nums;font-weight:600;color:#f0f6fc}
.mx-tok{text-align:right;font-variant-numeric:tabular-nums;color:#8b949e;font-size:12px}
.mx-empty{padding:4px 0 8px;font-size:13px;color:#8b949e}
@media (max-width:640px){
  .mx-row{grid-template-columns:10px 1fr 58px;grid-template-areas:"dot name pct" ". track tok";row-gap:5px;column-gap:8px}
  .mx-dot{grid-area:dot}
  .mx-name{grid-area:name}
  .mx-pct{grid-area:pct}
  .mx-track{grid-area:track}
  .mx-tok{grid-area:tok}
}
@media (prefers-reduced-motion:reduce){.mx-fill{transition:none}}
.filter-panel{background:#161b22;border:1px solid #30363d;border-radius:8px;padding:14px 16px;margin-bottom:16px;display:flex;flex-direction:column;gap:12px}
.filter-panel input,.filter-panel select{background:#0d1117;color:#e6edf3;border:1px solid #30363d;border-radius:6px;padding:6px 10px;font-size:13px;min-height:32px}
.filter-panel input[type="date"]{color-scheme:dark}
.filter-panel input:hover,.filter-panel select:hover{border-color:#484f58}
.filter-panel input:focus-visible,.filter-panel select:focus-visible,.filter-panel button:focus-visible{outline:2px solid #58a6ff;outline-offset:1px}
.fp-time-row{display:flex;flex-wrap:wrap;align-items:center;gap:10px;padding-bottom:12px;border-bottom:1px solid #21262d}
.fp-group-label{font-size:12px;color:#8b949e;font-weight:500}
.fp-presets{display:inline-flex;align-items:center;gap:2px;background:#0d1117;border:1px solid #30363d;border-radius:6px;padding:2px}
.fp-preset{background:transparent;color:#8b949e;border:1px solid transparent;border-radius:4px;padding:4px 10px;font-size:12px;font-weight:500;cursor:pointer;line-height:1.2}
.fp-preset:hover{color:#e6edf3;background:#161b22}
.fp-preset.active{background:#1f6feb33;color:#58a6ff;border-color:#388bfd66}
.fp-day-nav{display:inline-flex;align-items:center;gap:1px;background:#0d1117;border:1px solid #30363d;border-radius:6px;padding:2px}
.fp-day-step{padding:4px 8px;min-width:26px;text-align:center;font-size:14px;line-height:1.1}
.fp-day-nav .fp-day-today{border-left:1px solid #21262d;border-right:1px solid #21262d;border-radius:3px}
.fp-day-nav .fp-day-today.active{border-color:#388bfd66;border-radius:4px}
.fp-day-step:disabled{color:#484f58;cursor:not-allowed}
.fp-day-step:disabled:hover{color:#484f58;background:transparent}
.fp-last-n{display:inline-flex;align-items:center;gap:4px;border-radius:4px;padding-right:8px;border:1px solid transparent;cursor:pointer}
.fp-last-n:hover:not(.active){background:#161b22}
.fp-last-n:hover:not(.active) .fp-preset,.fp-last-n:hover:not(.active) .fp-unit{color:#e6edf3}
.fp-last-n .fp-preset:hover{background:transparent}
.fp-last-n.active{background:#1f6feb33;border-color:#388bfd66}
.fp-last-n.active .fp-preset{background:transparent;border-color:transparent;color:#58a6ff}
.fp-last-n.active .fp-unit{color:#58a6ff}
.fp-last-n .fp-preset{padding-right:4px}
.filter-panel .fp-last-input{width:44px;min-height:22px;padding:2px 4px;text-align:center;font-size:12px;font-variant-numeric:tabular-nums;border-radius:4px;-moz-appearance:textfield}
.filter-panel .fp-last-input::-webkit-inner-spin-button,.filter-panel .fp-last-input::-webkit-outer-spin-button{-webkit-appearance:none;margin:0}
.fp-unit{font-size:12px;color:#8b949e;user-select:none;cursor:pointer}
.fp-dates{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}
.fp-date-sep{color:#6e7681;font-size:12px}
.fp-reset{margin-left:auto;background:#21262d;color:#8b949e;border:1px solid #30363d;border-radius:6px;padding:5px 12px;font-size:12px;font-weight:500;cursor:pointer;min-height:30px}
.fp-reset:hover{background:#30363d;color:#e6edf3}
.fp-reset[data-active="true"]{color:#f0f6fc;border-color:#388bfd88;background:#1f6feb26}
.fp-reset[data-active="true"]:hover{background:#1f6feb40}
.fp-facets{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px}
.fp-field{display:flex;flex-direction:column;gap:4px;min-width:0}
.fp-field label{font-size:12px;color:#8b949e}
.fp-field select{width:100%;min-width:0}
.fp-search-row{display:flex;align-items:center}
.fp-search-wrap{position:relative;flex:1;display:flex;align-items:center}
.fp-search-icon{position:absolute;left:10px;color:#8b949e;pointer-events:none;display:inline-flex}
.filter-panel .fp-search-input{width:100%;padding:7px 32px 7px 32px}
.fp-search-clear{position:absolute;right:6px;background:transparent;border:none;color:#8b949e;cursor:pointer;width:22px;height:22px;border-radius:4px;font-size:15px;line-height:1;display:inline-flex;align-items:center;justify-content:center}
.fp-search-clear[hidden]{display:none}
.fp-search-clear:hover{background:#21262d;color:#e6edf3}
.table-controls{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-bottom:4px;background:#161b22;border:1px solid #30363d;border-radius:8px;padding:8px 14px}
.table-controls label{font-size:13px;color:#8b949e}
.table-controls select{background:#0d1117;color:#e6edf3;border:1px solid #30363d;border-radius:6px;padding:5px 8px;font-size:13px}
@media (max-width:960px){.fp-facets{grid-template-columns:repeat(auto-fit,minmax(150px,1fr))}}
@media (max-width:640px){.fp-reset{margin-left:0}.fp-dates{width:100%}}
.chart-wrap{background:#161b22;border:1px solid #30363d;border-radius:8px;padding:16px;margin-bottom:16px}
.chart-wrap canvas{width:100%!important;max-height:320px}
.table-wrap{overflow-x:auto;background:#161b22;border:1px solid #30363d;border-radius:8px;margin-bottom:16px}
table{width:100%;border-collapse:collapse;font-size:13px}
th{text-align:left;padding:10px 12px;background:#0d1117;color:#8b949e;font-weight:500;border-bottom:1px solid #30363d;white-space:nowrap}
th[data-sort]{cursor:pointer;user-select:none}
th[data-sort]:hover{color:#e6edf3}
td{padding:8px 12px;border-bottom:1px solid #21262d;white-space:nowrap;font-variant-numeric:tabular-nums}
tr:hover td{background:#1c2128}
.num{text-align:right;font-family:"SF Mono","Cascadia Code","Fira Code",monospace}
.ok{color:#3fb950}
.warn{color:#d29922}
.err{color:#f85149}
.muted{color:#8b949e}
.pill{display:inline-block;padding:1px 8px;border-radius:10px;font-size:11px;font-weight:500}
.pill-main{background:#1f6feb33;color:#58a6ff}
.pill-child{background:#3fb95033;color:#3fb950}
.pill-model{background:#8b949e22;color:#8b949e;max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pill-producer{background:#a371f733;color:#a371f7;max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pill-mixed{background:#d2992233;color:#d29922}
.dr{display:none}
.dr td{padding:0}
.dr.open{display:table-row}
.detail-inner{padding:12px 16px;background:#0d1117}
.dr .detail-grid{display:grid;grid-template-columns:1fr 1fr;gap:6px 16px}
.dg-item{display:flex;flex-direction:column;min-width:0}
.dg-label{font-size:11px;color:#8b949e;margin-bottom:2px}
.dg-value{font-size:13px;color:#e6edf3;font-family:"SF Mono",monospace;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dg-value pre{white-space:pre-wrap;word-break:break-all;margin:0}
.tip-box{position:fixed;max-width:360px;padding:8px 12px;background:#1c2128;border:1px solid #30363d;border-radius:6px;font-size:12px;line-height:1.5;color:#e6edf3;pointer-events:none;z-index:999;display:none;box-shadow:0 4px 12px rgba(0,0,0,.4)}
.header-row{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px;margin-bottom:8px}
.header-row h1{margin-bottom:0}
.live-bar{display:flex;align-items:center;gap:8px;font-size:13px}
.live-bar label{color:#8b949e}
.live-bar button,.live-bar select{background:#21262d;color:#e6edf3;border:1px solid #30363d;border-radius:6px;padding:5px 10px;font-size:13px;cursor:pointer}
.live-bar button:hover{background:#30363d}
.live-bar button:disabled{opacity:.6;cursor:default}
</style>
</head>
<body>

<div class="header-row">
  <h1>Timeline Dashboard</h1>
  TMPL_LIVE_BAR
</div>
<p class="sub" id="subtitle">Loading...</p>
<p class="sub" id="costNote" style="display:none;margin-top:-8px"></p>

<div class="grid" id="summaryGrid"></div>

<div class="filter-panel" role="region" aria-label="Filters">
  <div class="fp-time-row">
    <span class="fp-group-label">Time</span>
    <div class="fp-presets" role="group" aria-label="Date range presets">
      <button type="button" class="fp-preset active" id="presetAll" data-range="all" aria-pressed="true">All</button>
      <span class="fp-last-n" id="presetLastNWrap">
        <button type="button" class="fp-preset" id="presetLastN" data-range="lastN" aria-pressed="false">Last</button>
        <input type="number" class="fp-last-input" id="filterLastDays" min="1" max="3650" step="1" value="7" aria-label="Last N days">
        <label for="filterLastDays" class="fp-unit">days</label>
      </span>
    </div>
    <div class="fp-day-nav" role="group" aria-label="Single day navigation">
      <button type="button" class="fp-preset fp-day-step" id="dayPrev" aria-label="Previous day" title="Previous day">&#8249;</button>
      <button type="button" class="fp-preset fp-day-today" id="presetToday" data-range="today" aria-pressed="false">Today</button>
      <button type="button" class="fp-preset fp-day-step" id="dayNext" aria-label="Next day" title="Next day">&#8250;</button>
    </div>
    <div class="fp-dates">
      <input type="date" id="filterDateFrom" aria-label="From date">
      <span class="fp-date-sep" aria-hidden="true">-</span>
      <input type="date" id="filterDateTo" aria-label="To date">
    </div>
    <button type="button" class="fp-reset" id="filterReset" data-active="false" title="Restore the full date range and clear all filters">Reset</button>
  </div>

  <div class="fp-facets">
    <div class="fp-field">
      <label for="filterSession">Session</label>
      <select id="filterSession"><option value="all">All</option></select>
    </div>
    <div class="fp-field">
      <label for="filterScope">Scope</label>
      <select id="filterScope"><option value="all">All</option><option value="main">main</option><option value="child">child</option></select>
    </div>
    <div class="fp-field">
      <label for="filterProducer">Producer</label>
      <select id="filterProducer"><option value="all">All</option></select>
    </div>
    <div class="fp-field">
      <label for="filterProvider">Provider</label>
      <select id="filterProvider"><option value="all">All</option></select>
    </div>
    <div class="fp-field">
      <label for="filterModel">Model</label>
      <select id="filterModel"><option value="all">All</option></select>
    </div>
  </div>

  <div class="fp-search-row">
    <div class="fp-search-wrap">
      <span class="fp-search-icon" aria-hidden="true">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M10.68 11.74a6 6 0 0 1-7.922-8.982 6 6 0 0 1 8.982 7.922l3.04 3.04a.749.749 0 0 1-.326 1.275.749.749 0 0 1-.734-.215ZM11.5 7a4.499 4.499 0 1 0-8.997 0A4.499 4.499 0 0 0 11.5 7Z"></path></svg>
      </span>
      <input type="text" class="fp-search-input" id="filterSearch" aria-label="Search timeline records" placeholder="Search session, model, provider, or messageKey...">
      <button type="button" class="fp-search-clear" id="filterSearchClear" aria-label="Clear search" title="Clear search" hidden>&times;</button>
    </div>
  </div>
</div>

<div class="activity-heatmap" role="region" aria-label="Activity Heatmap">
  <div class="hm-head">
    <span class="hm-title">Activity Heatmap <span class="tip-trigger" data-tip="Daily activity over a 53-week calendar (follows facet and search filters). Click any day to filter to that day; click again to clear." style="font-size:11px;color:#8b949e;cursor:help"><span style="display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;border:1px solid #8b949e;border-radius:50%;font-size:10px;font-weight:700;line-height:1;color:#8b949e;font-style:normal;margin-right:1px">!</span></span></span>
    <div class="hm-metrics" role="group" aria-label="Heatmap metric">
      <button type="button" class="hm-metric active" id="hmMetricTokens" data-metric="tokens" aria-pressed="true">Tokens</button>
      <button type="button" class="hm-metric" id="hmMetricCalls" data-metric="calls" aria-pressed="false">Calls</button>
      <button type="button" class="hm-metric" id="hmMetricCost" data-metric="cost" aria-pressed="false">Cost</button>
      <button type="button" class="hm-metric" id="hmMetricHit" data-metric="hit" aria-pressed="false">Hit %</button>
    </div>
  </div>
  <div class="hm-scroll">
    <div class="hm-matrix" id="heatmapGrid"></div>
  </div>
  <div class="hm-foot">
    <span id="heatmapMeta"></span>
    <div class="hm-legend" id="heatmapLegend"></div>
  </div>
</div>

<div class="model-mix">
  <div class="model-mix-head">
    <span class="model-mix-title">Model Mix <span class="tip-trigger" data-tip="Share of total tokens per model. Total tokens = input + output + reasoning + cache read + cache write, matching the Total Tokens card." style="font-size:11px;color:#8b949e;cursor:help"><span style="display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;border:1px solid #8b949e;border-radius:50%;font-size:10px;font-weight:700;line-height:1;color:#8b949e;font-style:normal;margin-right:1px">!</span></span></span>
    <span class="model-mix-meta" id="modelMixMeta"></span>
  </div>
  <div class="mx-rows" id="modelMixRows"></div>
</div>

<div class="chart-wrap">
  <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
    <span style="font-size:14px;font-weight:500">Token Volume <span class="tip-trigger" data-tip="Input=cache miss tokens | Cache Read=cache hit tokens | Output=generated + reasoning tokens | Cache Write=tokens written to cache" style="font-size:11px;color:#8b949e;cursor:help"><span style="display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;border:1px solid #8b949e;border-radius:50%;font-size:10px;font-weight:700;line-height:1;color:#8b949e;font-style:normal;margin-right:1px">!</span></span></span>
    <label style="font-size:12px;color:#8b949e">
      <input type="checkbox" id="toggleStack" checked> Stacked
    </label>
  </div>
  <canvas id="chartTokens"></canvas>
</div>

<div class="chart-wrap">
  <span style="font-size:14px;font-weight:500;display:block;margin-bottom:8px">Cache Hit Rate &amp; Cost <span class="tip-trigger" data-tip="Per-call prompt cache hit rate (green) and message cost (red) | Hit % = cacheRead / (cacheRead + input) | Avg hit excludes skippedForHit rows (same as plot-hit-rate.ts)" style="font-size:11px;color:#8b949e;cursor:help"><span style="display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;border:1px solid #8b949e;border-radius:50%;font-size:10px;font-weight:700;line-height:1;color:#8b949e;font-style:normal;margin-right:1px">!</span></span></span>
  <canvas id="chartHitCost"></canvas>
</div>

<div class="chart-wrap">
  <span style="font-size:14px;font-weight:500;display:block;margin-bottom:8px">Duration <span class="tip-trigger" data-tip="Assistant response generation time in milliseconds" style="font-size:11px;color:#8b949e;cursor:help"><span style="display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;border:1px solid #8b949e;border-radius:50%;font-size:10px;font-weight:700;line-height:1;color:#8b949e;font-style:normal;margin-right:1px">!</span></span></span>
  <canvas id="chartDuration"></canvas>
</div>

<h2>Session Summary <span class="tip-trigger" data-tip="Aggregated stats grouped by rootSessionId (one row per unique session). Total Tokens and Output include reasoning tokens." style="font-size:11px;color:#8b949e;cursor:help"><span style="display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;border:1px solid #8b949e;border-radius:50%;font-size:10px;font-weight:700;line-height:1;color:#8b949e;font-style:normal;margin-right:1px">!</span></span></h2>
<div class="table-wrap">
  <table id="sessionTable">
    <thead><tr>
      <th>Session ID</th><th>Model</th><th>Scope</th><th class="num">Calls</th>
      <th class="num">Total Tokens</th><th class="num">Input</th><th class="num">Output</th>
      <th class="num">Cache Read</th><th class="num">Avg Hit</th><th class="num" id="thSessionCost">Cost</th>
      <th class="num">Avg TTFT</th><th class="num">Avg TPS</th><th class="num">Avg TPOT</th><th>Start</th>
    </tr></thead>
    <tbody id="sessionBody"></tbody>
  </table>
</div>

<h2>Per-Call Detail <span class="tip-trigger" data-tip="Each row is one assistant message. Click to expand all JSONL fields" style="font-size:11px;color:#8b949e;cursor:help"><span style="display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;border:1px solid #8b949e;border-radius:50%;font-size:10px;font-weight:700;line-height:1;color:#8b949e;font-style:normal;margin-right:1px">!</span></span></h2> <span style="font-size:12px;color:#8b949e">(click a row to expand, a header to sort; shows the first N rows in the current order)</span>
<div class="table-controls">
  <label for="pageSize">Rows</label>
  <select id="pageSize" style="width:70px">
    <option value="20">20</option><option value="50" selected>50</option>
    <option value="100">100</option><option value="500">500</option><option value="99999">All</option>
  </select>
</div>
<div class="table-wrap">
  <table id="detailTable">
    <thead><tr>
      <th style="width:0"></th><th class="num" data-sort="created">Time</th><th data-sort="scope">Scope</th><th data-sort="producer">Producer</th><th data-sort="session">Session</th><th data-sort="model">Model</th>
      <th class="num" data-sort="input">Input</th><th class="num" data-sort="output">Output</th><th class="num" data-sort="cacheRead">CacheR</th><th class="num" data-sort="cacheWrite">CacheW</th>
      <th class="num" data-sort="hit">Hit%</th><th class="num" data-sort="cost">Cost</th><th class="num" data-sort="duration">Dur</th>
      <th class="num" data-sort="ttft">TTFT</th><th class="num" data-sort="tps">TPS</th><th class="num" data-sort="tpot">TPOT</th>
    </tr></thead>
    <tbody id="detailBody"></tbody>
  </table>
</div>

<script>
var RAW_DATA = TMPL_DATA
var LIVE_MODE = TMPL_LIVE_MODE
var INITIAL_ETAG = TMPL_INITIAL_ETAG
var INITIAL_CURSOR = TMPL_INITIAL_CURSOR
var INITIAL_COST = TMPL_COST`

  const replacements = new Map<string, string>([
    ["TMPL_LIVE_BAR", liveBarHtml],
    ["TMPL_DATA", jsonData],
    ["TMPL_LIVE_MODE", live ? "true" : "false"],
    ["TMPL_INITIAL_ETAG", jsonInitialEtag],
    ["TMPL_INITIAL_CURSOR", jsonInitialCursor],
    ["TMPL_COST", jsonCost],
  ])
  const seen = new Set<string>()
  const rendered = template.replace(/TMPL_[A-Z_]+/g, (token) => {
    const value = replacements.get(token)
    if (value === undefined) throw new Error(`Unknown placeholder: ${token}`)
    if (seen.has(token)) throw new Error(`${token} placeholder count mismatch`)
    seen.add(token)
    return value
  })
  for (const token of replacements.keys()) {
    if (!seen.has(token)) throw new Error(`${token} placeholder count mismatch`)
  }
  return `${rendered}\n;${CLIENT_BUNDLE_JS}\n</script>\n</body>\n</html>`
}

export function loadCostContext(pluginConfig?: PluginConfig): {
  embed: CostDisplayEmbed
  format: (n: number) => string
} {
  try {
    const cost = normalizeCostDisplay((pluginConfig ?? loadPluginConfig()).cost)
    return {
      embed: normalizeCostDisplayEmbed(cost),
      format: createCostFormatter(cost),
    }
  } catch {
    const cost = normalizeCostDisplay(null)
    return { embed: normalizeCostDisplayEmbed(cost), format: createCostFormatter(cost) }
  }
}

function openInBrowser(filePath: string): void {
  // Pass the path as an argv element (never via a shell string) so shell
  // metacharacters in file names cannot be interpreted as commands.
  if (process.platform === "darwin") spawnSync("open", [filePath], { stdio: "ignore" })
  else if (process.platform === "win32") spawnSync("cmd", ["/c", "start", "", filePath], { stdio: "ignore" })
  else spawnSync("xdg-open", [filePath], { stdio: "ignore" })
}

/** CLI entry point. Everything above it is import-safe — see tests/timeline-dashboard-loader.test.ts. */
export async function main(argv: string[]): Promise<void> {
  let parsed: ParsedArgs
  try {
    parsed = parseArgs(argv)
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
  if (parsed.help) {
    console.error(USAGE)
    process.exit(0)
  }
  const { patterns, output, outputExplicit, open, serve, host, port } = parsed
  if (serve) {
    if (outputExplicit) {
      console.error("warning: -o/--output is ignored when --serve is active")
    }
    const { startDashboardServer } = await import("./timeline-dashboard/serve.ts")
    let server: ReturnType<typeof startDashboardServer>
    try {
      server = startDashboardServer({ patterns, host, port })
    } catch (err) {
      console.error(`error: ${err instanceof Error ? err.message : String(err)}`)
      process.exit(1)
    }
    const rawHost = server.hostname || host
    const bareHost = rawHost.replace(/^\[|\]$/g, "")
    const displayHost = bareHost.includes(":") ? `[${bareHost}]` : bareHost
    const bindUrl = `http://${displayHost}:${server.port}`
    const isWildcard = bareHost === "0.0.0.0" || bareHost === "::"
    const isLoopback = bareHost === "127.0.0.1" || bareHost === "localhost" || bareHost === "::1"
    const localUrl = `http://127.0.0.1:${server.port}`
    const openUrl = isWildcard ? localUrl : bindUrl
    console.error(`Serving timeline dashboard at ${bindUrl}`)
    if (isWildcard) {
      console.error(`  Local URL: ${localUrl}`)
    }
    if (!isLoopback) {
      console.error(`warning: listening on non-loopback address ${rawHost} without authentication`)
    } else {
      console.error(`  SSH tunnel: ssh -L ${server.port}:127.0.0.1:${server.port} <remote>`)
    }
    console.error("Press Ctrl+C to stop.")
    if (open) {
      openInBrowser(openUrl)
      console.error("Opened in browser")
    }
    const shutdown = () => {
      server.stop(true)
      process.exit(0)
    }
    process.on("SIGINT", shutdown)
    process.on("SIGTERM", shutdown)
    return
  }

  const paths = await resolveInputPaths(patterns)
  if (paths.length === 0) {
    console.error(
      "No timeline JSONL files found.\n" +
        "Pass paths/globs or ensure ~/.local/share/opencode/logs/cache-hit/ exists.",
    )
    process.exit(1)
  }

  console.error("Reading " + paths.length + " file(s):")
  for (const p of paths) {
    const stats = await Bun.file(p).stat()
    console.error("  " + p + " (" + (stats.size / 1024).toFixed(1) + " KB)")
  }

  const records = await loadRecords(paths)
  if (records.length === 0) {
    console.error("No valid records found.")
    process.exit(1)
  }

  // Offline dynamic-pricing recompute: inject dynCost per record (time + context tier + cache-hit.json rules); the UI prefers it when present.
  {
    const providers = loadOpencodeProviders()
    const rules = loadPluginConfig().dynamicPricing
    const injected = injectDynamicCosts(records, providers, rules)
    if (injected > 0) {
      console.error(`dynamic pricing: recomputed cost for ${injected}/${records.length} records`)
    }
  }

  const { embed: costEmbed, format: fmtCostCli } = loadCostContext()
  const stats = summarizeStats(records)
  console.error(
    records.length +
      " records, " +
      stats.totalSessions +
      " sessions, " +
      (fmtCostCli(stats.totalCost) || stats.totalCost.toFixed(6) + " " + costEmbed.costUnit) +
      " total cost",
  )
  if (costEmbed.costNote) console.error("  " + costEmbed.costNote)

  const html = genHTML(records, costEmbed)
  await Bun.write(output, html)
  console.error("Written: " + output + " (" + (Buffer.byteLength(html) / 1024).toFixed(0) + " KB)")

  if (open) {
    openInBrowser(resolve(output))
    console.error("Opened in browser")
  }
}

if (import.meta.main) {
  await main(process.argv.slice(2))
}
