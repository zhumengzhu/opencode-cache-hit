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
import type { LlmCallRecord } from "../src/timeline/types.ts"
import type { ProviderInfo } from "../src/types.ts"
import { parseJsonc } from "../src/jsonc.ts"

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

export function isValidRecord(v: unknown): v is LlmCallRecord {
  if (!v || typeof v !== "object") return false
  const r = v as Record<string, unknown>
  if (r.schema !== 1) return false
  if (typeof r.created !== "string") return false
  if (new Date(r.created).getFullYear() < 2024) return false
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

/** Merge one parsed record into `records`/`indexByKey` using the newest complete record per `messageKey`. */
export function mergeRecordInto(
  records: LlmCallRecord[],
  indexByKey: Map<string, number>,
  parsed: LlmCallRecord,
): "inserted" | "updated" | "ignored" {
  const key = typeof parsed.messageKey === "string" ? parsed.messageKey : ""
  if (key) {
    const prevIdx = indexByKey.get(key)
    if (prevIdx !== undefined) {
      // Same message logged repeatedly (mid-stream flushes with flushIncomplete): keep the
      // newest by recordedAt — parsed, since the strings carry local offsets and paths sort
      // oldest rotation backups last — but never let an incomplete one replace a complete one.
      const prev = records[prevIdx]
      if (prev.isComplete && !parsed.isComplete) return "ignored"
      const at = Date.parse(typeof parsed.recordedAt === "string" ? parsed.recordedAt : "") || 0
      const prevAt = Date.parse(typeof prev.recordedAt === "string" ? prev.recordedAt : "") || 0
      if (at < prevAt) return "ignored"
      records[prevIdx] = parsed
      return "updated"
    }
    indexByKey.set(key, records.length)
  }
  records.push(parsed)
  return "inserted"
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

  let template = `<!DOCTYPE html>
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
.filters{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-bottom:16px;background:#161b22;border:1px solid #30363d;border-radius:8px;padding:12px 16px}
.filters label{font-size:13px;color:#8b949e;margin-right:4px}
.filters input,.filters select{background:#0d1117;color:#e6edf3;border:1px solid #30363d;border-radius:6px;padding:6px 10px;font-size:13px}
.filters select{min-width:120px}
.filters button{background:#21262d;color:#e6edf3;border:1px solid #30363d;border-radius:6px;padding:6px 10px;font-size:13px;cursor:pointer}
.filters button:hover{background:#30363d}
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

<div class="model-mix">
  <div class="model-mix-head">
    <span class="model-mix-title">Model Mix <span class="tip-trigger" data-tip="Share of total tokens per model. Total tokens = input + output + cache read + cache write, matching the Total Tokens card." style="font-size:11px;color:#8b949e;cursor:help"><span style="display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;border:1px solid #8b949e;border-radius:50%;font-size:10px;font-weight:700;line-height:1;color:#8b949e;font-style:normal;margin-right:1px">!</span></span></span>
    <span class="model-mix-meta" id="modelMixMeta"></span>
  </div>
  <div class="mx-rows" id="modelMixRows"></div>
</div>

<div class="filters">
  <label>Time</label>
  <input type="date" id="filterDateFrom">
  <span class="muted">--</span>
  <input type="date" id="filterDateTo">

  <label style="margin-left:8px">Session</label>
  <select id="filterSession"><option value="all">All</option></select>

  <label style="margin-left:8px">Scope</label>
  <select id="filterScope"><option value="all">All</option><option value="main">main</option><option value="child">child</option></select>

  <label style="margin-left:8px">Producer</label>
  <select id="filterProducer"><option value="all">All</option></select>

  <label style="margin-left:8px">Model</label>
  <select id="filterModel"><option value="all">All</option></select>

  <label style="margin-left:8px">Search</label>
  <input type="text" id="filterSearch" placeholder="session / model / messageKey..." style="width:220px">
  <button type="button" id="filterReset" title="Restore the full date range and clear all filters">Reset</button>
</div>

<div class="chart-wrap">
  <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
    <span style="font-size:14px;font-weight:500">Token Volume <span class="tip-trigger" data-tip="Input=cache miss tokens | Cache Read=cache hit tokens | Output=generated tokens | Cache Write=tokens written to cache" style="font-size:11px;color:#8b949e;cursor:help"><span style="display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;border:1px solid #8b949e;border-radius:50%;font-size:10px;font-weight:700;line-height:1;color:#8b949e;font-style:normal;margin-right:1px">!</span></span></span>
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

<h2>Session Summary <span class="tip-trigger" data-tip="Aggregated stats grouped by rootSessionId (one row per unique session)" style="font-size:11px;color:#8b949e;cursor:help"><span style="display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;border:1px solid #8b949e;border-radius:50%;font-size:10px;font-weight:700;line-height:1;color:#8b949e;font-style:normal;margin-right:1px">!</span></span></h2>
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
<div class="filters" style="margin-bottom:4px">
  <label style="color:#8b949e">Rows</label>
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
var EXPAND_FIELDS = ["schema","producer","recordedAt","sessionId","rootSessionId","scope","messageKey","modelId","created","completedAt","durationMs","isComplete","input","output","reasoning","cacheRead","cacheWrite","contextTokens","cost","hitPercent","skippedForHit","skippedForMetrics","ttftMs","ttftSource","tps","tpot","itlP50","itlP90","itlCount","finish","toolDurations"]

function fmtTtft(ms) { if (ms == null) return "-"; return ms < 1000 ? ms + "ms" : (ms / 1000).toFixed(1) + "s" }
function fmtTps(v) { if (v == null) return "-"; return Math.round(v) + " tok/s" }
function fmtTpot(v) { if (v == null) return "-"; return v >= 1000 ? (v/1000).toFixed(1)+"s/tok" : Math.round(v)+" ms/tok" }
function fmtDur(ms) { if (ms == null) return "-"; return ms < 1000 ? ms + "ms" : (ms/1000).toFixed(1) + "s" }
function esc(s) { return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;") }
var SHORT_SESSION_CHARS = 12
function shortSession(id) { return id ? String(id).slice(-SHORT_SESSION_CHARS) : "-" }

function ensureCostDisplay(raw) {
  var d = { currency:"CNY", costUnit:"USD", rate:6.77, symbol:"¥", decimals:3, minDisplay:0.01, chartLabel:"Cost (¥)", costNote:"JSONL cost is USD; displayed as CNY @ 6.77" }
  if (!raw || typeof raw !== "object") return d
  var rate = Number(raw.rate)
  if (!isFinite(rate) || rate <= 0) rate = d.rate
  return {
    currency: raw.currency || d.currency,
    costUnit: raw.costUnit || d.costUnit,
    rate: rate,
    symbol: raw.symbol || d.symbol,
    decimals: typeof raw.decimals === "number" && raw.decimals >= 0 ? raw.decimals : d.decimals,
    minDisplay: typeof raw.minDisplay === "number" && raw.minDisplay > 0 ? raw.minDisplay : d.minDisplay,
    chartLabel: raw.chartLabel || d.chartLabel,
    costNote: typeof raw.costNote === "string" ? raw.costNote : d.costNote
  }
}
var COST_DISPLAY = ensureCostDisplay(TMPL_COST)

function convertCost(amount) {
  if (!isFinite(amount)) return 0
  return amount * COST_DISPLAY.rate
}

function fmtCost(amount) {
  if (!isFinite(amount)) return "-"
  if (amount === 0) return "~" + COST_DISPLAY.symbol + (0).toFixed(COST_DISPLAY.decimals)
  var sign = amount < 0 ? "-" : ""
  var v = convertCost(Math.abs(amount))
  if (!isFinite(v)) return "-"
  if (v < COST_DISPLAY.minDisplay) return sign + "<" + COST_DISPLAY.symbol + COST_DISPLAY.minDisplay
  return sign + "~" + COST_DISPLAY.symbol + v.toFixed(COST_DISPLAY.decimals)
}

/* Dynamic pricing: prefer recomputed dynCost when present. */
function costOf(r) {
  if (r && r.dynCost !== undefined && r.dynCost !== null) return r.dynCost
  return r ? r.cost : 0
}
function fmtCostOf(r) {
  if (!r) return "-"
  if (r.dynCost !== undefined && r.dynCost !== null && Math.abs(r.dynCost - r.cost) > 1e-12) {
    return "\u2248" + fmtCost(r.dynCost)
  }
  return fmtCost(r.cost)
}

function applyCostLabels() {
  var th = document.getElementById("thSessionCost")
  if (th) th.textContent = COST_DISPLAY.chartLabel
  var note = document.getElementById("costNote")
  if (!note) return
  if (COST_DISPLAY.costNote) {
    note.textContent = COST_DISPLAY.costNote
    note.style.display = "block"
  } else {
    note.textContent = ""
    note.style.display = "none"
  }
}

function hitValues(rows) {
  return rows.filter(function(r){ return !r.skippedForHit && r.hitPercent != null }).map(function(r){ return r.hitPercent })
}

/* Charts plot on a created-time x axis, so order points by created (records are globally
   sorted by completion time; concurrent child sessions can interleave the two). Parsed once
   in O(N) before sorting: the ISO strings carry a local offset. */
function byCreated(data) {
  var n = data.length
  if (n <= 1) return data.slice()
  var indexed = new Array(n)
  for (var i = 0; i < n; i++) {
    indexed[i] = { row: data[i], time: Date.parse(data[i].created) || 0, index: i }
  }
  indexed.sort(function(a, b){ return a.time - b.time || a.index - b.index })
  var out = new Array(n)
  for (var k = 0; k < n; k++) out[k] = indexed[k].row
  return out
}

var MAX_CHART_POINTS = 500

function buildChartSeries(data) {
  var sorted = byCreated(data)
  var n = sorted.length
  var bucketCount = n <= MAX_CHART_POINTS ? n : MAX_CHART_POINTS
  var labels = [], dIn = [], dOut = [], dCr = [], dCw = [], dHit = [], dCost = [], dDur = []
  for (var b = 0; b < bucketCount; b++) {
    var start = n <= MAX_CHART_POINTS ? b : Math.floor(b * n / bucketCount)
    var end = n <= MAX_CHART_POINTS ? b + 1 : Math.floor((b + 1) * n / bucketCount)
    if (end <= start) continue
    var count = end - start
    var sIn = 0, sOut = 0, sCr = 0, sCw = 0, sCost = 0, sDur = 0, sHit = 0, hitCnt = 0
    for (var k = start; k < end; k++) {
      var item = sorted[k]
      sIn += item.input
      sOut += item.output
      sCr += item.cacheRead
      sCw += item.cacheWrite
      sCost += convertCost(costOf(item))
      sDur += item.durationMs || 0
      if (item.hitPercent != null) {
        sHit += item.hitPercent
        hitCnt++
      }
    }
    var baseLabel = sorted[start].created.slice(0, 19).replace("T", " ")
    labels.push(count > 1 ? baseLabel + " (\u00d7" + count + ")" : baseLabel)
    dIn.push(sIn / count)
    dOut.push(sOut / count)
    dCr.push(sCr / count)
    dCw.push(sCw / count)
    dHit.push(hitCnt > 0 ? sHit / hitCnt : null)
    dCost.push(sCost / count)
    dDur.push(sDur / count)
  }
  return { labels: labels, dIn: dIn, dOut: dOut, dCr: dCr, dCw: dCw, dHit: dHit, dCost: dCost, dDur: dDur }
}

function sessionScopeLabel(rows) {
  var scopes = [...new Set(rows.map(function(r){ return r.scope }).filter(Boolean))]
  if (scopes.length === 0) return "(unknown)"
  if (scopes.length === 1) return scopes[0]
  return scopes.join("+")
}

function scopePillClass(scope) {
  if (scope === "main") return "pill-main"
  if (scope === "child") return "pill-child"
  return "pill-mixed"
}

function renderSummary(data) {
  var ti = 0, to = 0, tcr = 0, tcw = 0, tc = 0, tt = 0, dyn = 0
  data.forEach(function(r){ ti+=r.input; to+=r.output; tcr+=r.cacheRead; tcw+=r.cacheWrite; tt+=totalTokens(r); tc+=costOf(r); if (r.dynCost != null) dyn++ })
  var hits = hitValues(data)
  var avg = hits.length ? hits.reduce(function(s,h){return s+h},0)/hits.length : 0
  var sessions = [...new Set(data.map(function(r){return r.rootSessionId}).filter(Boolean))].length
  var cls = avg>90 ? "ok" : avg>70 ? "warn" : "err"
  var cards = [
    {l:"Records", v:data.length, s:sessions+" sessions"},
    {l:"Total Tokens", v:fmtTokensShort(tt), s:"In "+fmtTokensShort(ti)},
    {l:"Total Input", v:ti.toLocaleString(), s:"Out "+to.toLocaleString()},
    {l:"Cache Read", v:tcr.toLocaleString(), s:"Write "+tcw.toLocaleString()},
    {l:"Avg Hit Rate", v:hits.length?avg.toFixed(1)+"%":"-", s:hits.length+" plottable calls", c:hits.length?cls:""},
    {l:"Total Cost", v:(dyn>0?"\u2248":"")+fmtCost(tc), s:COST_DISPLAY.costUnit !== COST_DISPLAY.currency ? "raw "+COST_DISPLAY.costUnit+" in JSONL" : ""},
    {l:"Date Range", v:data.length?esc(data[0].created.slice(0,10)):"-", s:data.length?"~ "+esc(data[data.length-1].created.slice(0,10)):""}
  ]
  document.getElementById("summaryGrid").innerHTML = cards.map(function(c){
    return '<div class="card"><div class="lbl">'+c.l+'</div><div class="val'+(c.c?" "+c.c:"")+'">'+c.v+'</div>'+(c.s?'<div class="subval">'+c.s+'</div>':"")+'</div>'
  }).join("")
}

/* Model Mix: a ranked share-of-tokens list. Color is hashed from the model id, so a model
   keeps the same color as filters or live data change. */
var MODEL_COLORS = ["#58a6ff","#3fb950","#d29922","#a371f7","#f85149","#39c5cf","#db61a2","#e3b341","#7ee787","#ff7b72"]

function totalTokens(r) { return r.input + r.output + r.cacheRead + r.cacheWrite }

function fmtTokensShort(n) {
  if (n >= 1e9) return (n/1e9).toFixed(2)+"B"
  if (n >= 1e6) return (n/1e6).toFixed(2)+"M"
  if (n >= 1e3) return (n/1e3).toFixed(1)+"K"
  return String(n)
}

function fmtShare(pct) {
  if (pct > 0 && pct < 0.05) return "<0.1%"
  return pct.toFixed(1)+"%"
}

function modelColor(id) {
  var h = 0
  for (var i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0
  return MODEL_COLORS[Math.abs(h) % MODEL_COLORS.length]
}

function renderModelMix(data) {
  var agg = {}
  var total = 0
  data.forEach(function(r){
    var id = r.modelId || "(unknown)"
    var t = totalTokens(r)
    total += t
    if (!agg[id]) agg[id] = { tokens: 0, calls: 0 }
    agg[id].tokens += t
    agg[id].calls += 1
  })
  var models = Object.keys(agg).map(function(id){ return { id: id, tokens: agg[id].tokens, calls: agg[id].calls } })
  models.sort(function(a, b){ return b.tokens - a.tokens || a.id.localeCompare(b.id) })

  var meta = document.getElementById("modelMixMeta")
  var rows = document.getElementById("modelMixRows")
  if (models.length === 0) {
    meta.textContent = ""
    rows.innerHTML = '<div class="mx-empty">No model data for the current filters.</div>'
    return
  }
  meta.textContent = models.length + (models.length === 1 ? " model" : " models") + " \u00b7 " + fmtTokensShort(total) + " tokens"
  rows.innerHTML = models.map(function(m){
    var pct = total > 0 ? (m.tokens / total) * 100 : 0
    var color = modelColor(m.id)
    var barWidth = pct > 0 ? "max(2px," + pct.toFixed(1) + "%)" : "0"
    var title = m.id + " \u2014 " + m.tokens.toLocaleString() + " tokens across " + m.calls + (m.calls === 1 ? " call" : " calls") + " (" + fmtShare(pct) + ")"
    return '<div class="mx-row" title="'+esc(title)+'">'+
      '<span class="mx-dot" style="background:'+color+'" aria-hidden="true"></span>'+
      '<span class="mx-name">'+esc(m.id)+'</span>'+
      '<span class="mx-track" aria-hidden="true"><span class="mx-fill" style="width:'+barWidth+';background:'+color+'"></span></span>'+
      '<span class="mx-pct">'+fmtShare(pct)+'</span>'+
      '<span class="mx-tok">'+fmtTokensShort(m.tokens)+'</span>'+
    '</div>'
  }).join("")
}

function updateSubtitle(data) {
  if (RAW_DATA.length === 0 && LIVE_MODE) {
    document.getElementById("subtitle").textContent = "0 records — waiting for timeline logs..."
    return
  }
  var sessions = [...new Set(data.map(function(r){return r.rootSessionId}).filter(Boolean))]
  var models = [...new Set(data.map(function(r){return r.modelId}).filter(Boolean))]
  var producers = [...new Set(data.map(function(r){return r.producer || "unknown"}))]
  document.getElementById("subtitle").textContent = data.length + " records (filtered), " + sessions.length + " sessions" +
    (producers.length > 1 ? ", " + producers.join(" + ") : "") +
    (models.length?", "+models.join(", "):"")
}

var dateFromPinned = false
var dateToPinned = false
var autoMinDate = ""
var autoMaxDate = ""

function uniqueSortedDates() {
  var set = new Set()
  for (var i = 0; i < RAW_DATA.length; i++) {
    set.add(RAW_DATA[i].created.slice(0, 10))
  }
  return Array.from(set).sort()
}

function setFullDateRange() {
  if (RAW_DATA.length === 0) return
  var dates = uniqueSortedDates()
  autoMinDate = dates[0]
  autoMaxDate = dates[dates.length - 1]
  dateFromPinned = false
  dateToPinned = false
  document.getElementById("filterDateFrom").value = autoMinDate
  document.getElementById("filterDateTo").value = autoMaxDate
}

function selectOptionsMatch(sel, values) {
  if (!sel.options || sel.options.length !== values.length + 1) return false
  if (sel.options[0].value !== "all") return false
  for (var i = 0; i < values.length; i++) {
    if (sel.options[i + 1].value !== values[i]) return false
  }
  return true
}

function rebuildSelect(sel, values, labelFn, preserve) {
  var prev = preserve ? sel.value : "all"
  var target = (preserve && (prev === "all" || values.indexOf(prev) !== -1)) ? prev : "all"
  if (selectOptionsMatch(sel, values)) {
    if (sel.value !== target) sel.value = target
    return
  }
  sel.options.length = 0
  var allOpt = document.createElement("option")
  allOpt.value = "all"
  allOpt.textContent = "All"
  sel.appendChild(allOpt)
  values.forEach(function(v){
    var o = document.createElement("option")
    o.value = v
    o.textContent = labelFn ? labelFn(v) : v
    sel.appendChild(o)
  })
  sel.value = target
}

function populateFilters(preserve) {
  var sessionSet = new Set()
  var modelSet = new Set()
  var producerSet = new Set()
  var dateSet = new Set()
  for (var i = 0; i < RAW_DATA.length; i++) {
    var r = RAW_DATA[i]
    if (r.rootSessionId) sessionSet.add(r.rootSessionId)
    if (r.modelId) modelSet.add(r.modelId)
    producerSet.add(r.producer || "unknown")
    dateSet.add(r.created.slice(0, 10))
  }
  var sessions = Array.from(sessionSet).sort()
  var models = Array.from(modelSet).sort()
  var producers = Array.from(producerSet).sort()
  rebuildSelect(document.getElementById("filterSession"), sessions, shortSession, preserve)
  rebuildSelect(document.getElementById("filterModel"), models, null, preserve)
  rebuildSelect(document.getElementById("filterProducer"), producers, null, preserve)
  if (RAW_DATA.length > 0) {
    if (!preserve) {
      setFullDateRange()
    } else {
      var dates = Array.from(dateSet).sort()
      if (dates.length > 0) {
        var newMin = dates[0]
        var newMax = dates[dates.length - 1]
        var fromEl = document.getElementById("filterDateFrom")
        var toEl = document.getElementById("filterDateTo")
        if (fromEl.value && fromEl.value !== autoMinDate) dateFromPinned = true
        if (toEl.value && toEl.value !== autoMaxDate) dateToPinned = true
        if (!dateFromPinned || !fromEl.value) {
          fromEl.value = newMin
          autoMinDate = newMin
        }
        if (!dateToPinned || !toEl.value) {
          toEl.value = newMax
          autoMaxDate = newMax
        }
      }
    }
  } else {
    autoMinDate = ""
    autoMaxDate = ""
    if (!dateFromPinned) document.getElementById("filterDateFrom").value = ""
    if (!dateToPinned) document.getElementById("filterDateTo").value = ""
  }
}

function readFilters() {
  return {
    dateFrom: document.getElementById("filterDateFrom").value,
    dateTo: document.getElementById("filterDateTo").value,
    session: document.getElementById("filterSession").value,
    scope: document.getElementById("filterScope").value,
    producer: document.getElementById("filterProducer").value,
    model: document.getElementById("filterModel").value,
    query: document.getElementById("filterSearch").value.toLowerCase()
  }
}

function recordMatchesFilters(r, f) {
  var d = r.created.slice(0, 10)
  if (f.dateFrom && d < f.dateFrom) return false
  if (f.dateTo && d > f.dateTo) return false
  if (f.session !== "all" && r.rootSessionId !== f.session) return false
  if (f.scope !== "all" && r.scope !== f.scope) return false
  if (f.producer !== "all" && (r.producer || "unknown") !== f.producer) return false
  if (f.model !== "all" && r.modelId !== f.model) return false
  if (f.query) {
    var mk = (r.messageKey || "").toLowerCase()
    var rs = (r.rootSessionId || "").toLowerCase()
    var sid = (r.sessionId || "").toLowerCase()
    var mid = (r.modelId || "").toLowerCase()
    if (mk.indexOf(f.query) === -1 && rs.indexOf(f.query) === -1 && sid.indexOf(f.query) === -1 && mid.indexOf(f.query) === -1) return false
  }
  return true
}

function getFilteredData() {
  var f = readFilters()
  return RAW_DATA.filter(function(r){ return recordMatchesFilters(r, f) })
}

var chartTokens = null, chartHitCost = null, chartDuration = null

function chartAvailable() { return typeof Chart !== "undefined" }

function chartCtx(id) { try { return document.getElementById(id).getContext("2d") } catch(e){ return null } }

function buildTokenChart(series) {
  if (!chartAvailable()) return
  var ctx = chartCtx("chartTokens")
  if (!ctx) return
  var stacked = document.getElementById("toggleStack").checked
  var labels = series.labels
  var dIn = series.dIn
  var dOut = series.dOut
  var dCr = series.dCr
  var dCw = series.dCw
  if (chartTokens) {
    chartTokens.data.labels = labels
    chartTokens.data.datasets[0].data = dIn
    chartTokens.data.datasets[1].data = dOut
    chartTokens.data.datasets[2].data = dCr
    chartTokens.data.datasets[3].data = dCw
    chartTokens.options.scales.y.stacked = stacked
    chartTokens.update("none")
    return
  }
  chartTokens = new Chart(ctx, {
    type: "bar",
    data: {
      labels: labels,
      datasets: [
        { label:"Input", data:dIn, backgroundColor:"#58a6ff80", borderColor:"#58a6ff", borderWidth:1 },
        { label:"Output", data:dOut, backgroundColor:"#3fb95080", borderColor:"#3fb950", borderWidth:1 },
        { label:"Cache Read", data:dCr, backgroundColor:"#d2992280", borderColor:"#d29922", borderWidth:1 },
        { label:"Cache Write", data:dCw, backgroundColor:"#a371f780", borderColor:"#a371f7", borderWidth:1 }
      ]
    },
    options: {
      responsive:true, maintainAspectRatio:false, animation:false,
      scales: {
        x: { ticks:{color:"#8b949e",maxRotation:45,maxTicksLimit:20}, grid:{color:"#21262d"} },
        y: { stacked:stacked, beginAtZero:true, ticks:{color:"#8b949e"}, grid:{color:"#21262d"} }
      },
      plugins: { legend:{ labels:{color:"#e6edf3",boxWidth:12,padding:12} } }
    }
  })
}

function buildHitCostChart(series) {
  if (!chartAvailable()) return
  var ctx = chartCtx("chartHitCost")
  if (!ctx) return
  var labels = series.labels
  var dHit = series.dHit
  var dCost = series.dCost
  if (chartHitCost) {
    chartHitCost.data.labels = labels
    chartHitCost.data.datasets[0].data = dHit
    chartHitCost.data.datasets[1].data = dCost
    chartHitCost.data.datasets[1].label = COST_DISPLAY.chartLabel
    chartHitCost.options.scales.y1.title.text = COST_DISPLAY.chartLabel
    chartHitCost.update("none")
    return
  }
  chartHitCost = new Chart(ctx, {
    type: "line",
    data: {
      labels: labels,
      datasets: [
        { label:"Hit %", data:dHit, yAxisID:"y",
          borderColor:"#3fb950", backgroundColor:"#3fb95022", fill:true, tension:0.2,
          pointRadius:2, pointBackgroundColor:"#3fb950" },
        { label:COST_DISPLAY.chartLabel, data:dCost, yAxisID:"y1",
          borderColor:"#f85149", backgroundColor:"#f8514922", fill:true, tension:0.2,
          pointRadius:2, pointBackgroundColor:"#f85149" }
      ]
    },
    options: {
      responsive:true, maintainAspectRatio:false, animation:false,
      scales: {
        x: { ticks:{color:"#8b949e",maxRotation:45,maxTicksLimit:20}, grid:{color:"#21262d"} },
        y: { type:"linear", position:"left", min:0, max:100, ticks:{color:"#3fb950"}, grid:{color:"#21262d"}, title:{display:true, text:"Hit %", color:"#3fb950"} },
        y1: { type:"linear", position:"right", suggestedMin:0, ticks:{color:"#f85149"}, grid:{display:false}, title:{display:true, text:COST_DISPLAY.chartLabel, color:"#f85149"} }
      },
      plugins: { legend:{ labels:{color:"#e6edf3",boxWidth:12,padding:12} } }
    }
  })
}

function buildDurationChart(series) {
  if (!chartAvailable()) return
  var ctx = chartCtx("chartDuration")
  if (!ctx) return
  var labels = series.labels
  var dDur = series.dDur
  if (chartDuration) {
    chartDuration.data.labels = labels
    chartDuration.data.datasets[0].data = dDur
    chartDuration.update("none")
    return
  }
  chartDuration = new Chart(ctx, {
    type: "bar",
    data: {
      labels: labels,
      datasets: [
        { label:"Duration (ms)", data:dDur, backgroundColor:"#58a6ff80", borderColor:"#58a6ff", borderWidth:1 }
      ]
    },
    options: {
      responsive:true, maintainAspectRatio:false, animation:false,
      scales: {
        x: { ticks:{color:"#8b949e",maxRotation:45,maxTicksLimit:20}, grid:{color:"#21262d"} },
        y: { beginAtZero:true, ticks:{color:"#8b949e"}, grid:{color:"#21262d"} }
      },
      plugins: { legend:{ labels:{color:"#e6edf3",boxWidth:12,padding:12} } }
    }
  })
}

function renderSessionTable(data) {
  var map = {}
  data.forEach(function(r){
    var id = r.rootSessionId || "(unknown)"
    if (!map[id]) map[id] = []
    map[id].push(r)
  })
  var rows = []
  Object.keys(map).forEach(function(id){
    var rd = map[id]
    var hits = hitValues(rd)
    var models = [...new Set(rd.map(function(r){return r.modelId}).filter(Boolean))]
    var scope = sessionScopeLabel(rd)
    var avg = hits.length ? hits.reduce(function(s,h){return s+h},0)/hits.length : 0
    var totalT = rd.reduce(function(s,r){return s+r.input+r.output+r.cacheRead+r.cacheWrite},0)
    var ttfts = rd.filter(function(r){return r.ttftMs != null && r.ttftMs > 0}).map(function(r){return r.ttftMs})
    var ttps = rd.filter(function(r){return r.tps != null && r.tps > 0}).map(function(r){return r.tps})
    var tpots = rd.filter(function(r){return r.tpot != null && r.tpot > 0}).map(function(r){return r.tpot})
    rows.push({
      id:id, model:models.join(" | ")||"(unknown)", scope:scope,
      calls:rd.length, totalT:totalT,
      ti:rd.reduce(function(s,r){return s+r.input},0),
      to:rd.reduce(function(s,r){return s+r.output},0),
      tcr:rd.reduce(function(s,r){return s+r.cacheRead},0),
      avg:avg, cost:rd.reduce(function(s,r){return s+costOf(r)},0), dynUsed:rd.some(function(r){return r.dynCost != null}),
      avgTtft: ttfts.length ? ttfts.reduce(function(s,v){return s+v},0)/ttfts.length : null,
      avgTps: ttps.length ? ttps.reduce(function(s,v){return s+v},0)/ttps.length : null,
      avgTpot: tpots.length ? tpots.reduce(function(s,v){return s+v},0)/tpots.length : null,
      start:rd.map(function(r){return r.created}).sort()[0]||""
    })
  })
  rows.sort(function(a,b){return (Date.parse(a.start)||0) - (Date.parse(b.start)||0)})
  var cls = function(p){return p>90?"ok":p>70?"warn":"err"}
  document.getElementById("sessionBody").innerHTML = rows.map(function(r){
    return '<tr><td style="max-width:180px;overflow:hidden;text-overflow:ellipsis" title="'+esc(r.id)+'">'+esc(shortSession(r.id))+
      '</td><td><span class="pill pill-model">'+esc(r.model)+'</span></td><td><span class="pill '+scopePillClass(r.scope)+'">'+esc(r.scope)+
      '</span></td><td class="num">'+r.calls+'</td><td class="num">'+(r.totalT/1e6).toFixed(2)+'M</td><td class="num">'+r.ti.toLocaleString()+
      '</td><td class="num">'+r.to.toLocaleString()+'</td><td class="num">'+r.tcr.toLocaleString()+
      '</td><td class="num '+cls(r.avg)+'">'+r.avg.toFixed(1)+'%</td><td class="num">'+(r.dynUsed?"\u2248":"")+fmtCost(r.cost)+
      '</td><td class="num">'+fmtTtft(r.avgTtft)+'</td><td class="num">'+fmtTps(r.avgTps)+
      '</td><td class="num">'+fmtTpot(r.avgTpot)+
      '</td><td>'+esc(r.start.slice(0,19))+'</td></tr>'
  }).join("")
}

function expandDetailGrid(r) {
  return EXPAND_FIELDS.map(function(f){
    var v = r[f]
    if (v == null) v = "-"
    else if (f === "cost") {
      var rawCost = v
      v = String(rawCost) + " " + COST_DISPLAY.costUnit
      if (COST_DISPLAY.rate !== 1) v += " (" + fmtCost(rawCost) + ")"
      if (r.dynCost != null && Math.abs(r.dynCost - r.cost) > 1e-12) v += " | dyn " + fmtCost(r.dynCost)
    }
    else if (typeof v === "boolean") v = v ? "true" : "false"
    else if (Array.isArray(v)) {
      var json = JSON.stringify(v, null, 2)
      return '<div class="dg-item"><span class="dg-label">'+f+'</span><span class="dg-value"><pre>'+esc(json)+'</pre></span></div>'
    }
    else v = String(v)
    return '<div class="dg-item"><span class="dg-label">'+f+'</span><span class="dg-value" title="'+esc(v)+'">'+esc(v)+'</span></div>'
  }).join("")
}

/* Per-call sorting: a header click re-sorts, and the table shows the first N rows in that order. */
var DETAIL_SORT = { key: "created", dir: -1 }
var DETAIL_TEXT_KEYS = { scope:1, producer:1, session:1, model:1 }
var DETAIL_SORT_VALUE = {
  created: function(r){ return Date.parse(r.created) || 0 },
  scope: function(r){ return r.scope || "" },
  producer: function(r){ return r.producer || "" },
  session: function(r){ return r.rootSessionId || "" },
  model: function(r){ return r.modelId || "" },
  input: function(r){ return r.input },
  output: function(r){ return r.output },
  cacheRead: function(r){ return r.cacheRead },
  cacheWrite: function(r){ return r.cacheWrite },
  hit: function(r){ return r.hitPercent == null ? null : r.hitPercent },
  cost: function(r){ return costOf(r) },
  duration: function(r){ return r.durationMs == null ? null : r.durationMs },
  ttft: function(r){ return r.ttftMs == null ? null : r.ttftMs },
  tps: function(r){ return r.tps == null ? null : r.tps },
  tpot: function(r){ return r.tpot == null ? null : r.tpot }
}

function sortDetailRows(rows) {
  var get = DETAIL_SORT_VALUE[DETAIL_SORT.key]
  if (!get) return rows
  var dir = DETAIL_SORT.dir
  return rows.slice().sort(function(a, b){
    var va = get(a), vb = get(b)
    if (va == null && vb == null) return 0
    if (va == null) return 1   /* missing values last, in either direction */
    if (vb == null) return -1
    if (typeof va === "number" && typeof vb === "number") return (va - vb) * dir
    return String(va).localeCompare(String(vb)) * dir
  })
}

function applySortIndicators() {
  document.querySelectorAll("#detailTable th[data-sort]").forEach(function(th){
    if (th.dataset["label"] === undefined) th.dataset["label"] = th.textContent
    th.textContent = th.dataset["label"] + (th.dataset["sort"] === DETAIL_SORT.key ? (DETAIL_SORT.dir > 0 ? " \u25b2" : " \u25bc") : "")
  })
}

document.querySelectorAll("#detailTable th[data-sort]").forEach(function(th){
  th.addEventListener("click", function(){
    var key = th.dataset["sort"]
    if (DETAIL_SORT.key === key) DETAIL_SORT.dir = -DETAIL_SORT.dir
    else { DETAIL_SORT.key = key; DETAIL_SORT.dir = DETAIL_TEXT_KEYS[key] ? 1 : -1 }
    applySortIndicators()
    refresh()
  })
})

function renderDetailTable(data) {
  var ps = parseInt(document.getElementById("pageSize").value)
  var disp = sortDetailRows(data).slice(0, ps)
  var cls = function(p){return p!=null?(p>90?"ok":p>70?"warn":"err"):""}
  document.getElementById("detailBody").innerHTML = disp.map(function(r){
    var key = detailKey(r)
    var open = !!openDetailKeys[key]
    var shortId = shortSession(r.rootSessionId)
    var hitPct = r.hitPercent != null ? r.hitPercent.toFixed(1)+"%" : "-"
    return '<tr class="dp" data-key="'+esc(key)+'">'+
      '<td style="cursor:pointer;color:#8b949e;text-align:center;font-size:16px;user-select:none">'+(open?"&#9660;":"&#9654;")+'</td>'+
      '<td class="num">'+esc(r.created.slice(0,19).replace("T"," "))+'</td>'+
      '<td><span class="pill '+scopePillClass(r.scope)+'">'+esc(r.scope)+'</span></td>'+
      '<td><span class="pill pill-producer">'+esc(r.producer||"unknown")+'</span></td>'+
      '<td style="max-width:120px;overflow:hidden;text-overflow:ellipsis" title="'+esc(r.rootSessionId||"")+'">'+esc(shortId)+'</td>'+
      '<td><span class="pill pill-model">'+esc(r.modelId||"-")+'</span></td>'+
      '<td class="num">'+r.input.toLocaleString()+'</td>'+
      '<td class="num">'+r.output.toLocaleString()+'</td>'+
      '<td class="num">'+r.cacheRead.toLocaleString()+'</td>'+
      '<td class="num">'+r.cacheWrite.toLocaleString()+'</td>'+
      '<td class="num '+cls(r.hitPercent)+'">'+hitPct+'</td>'+
      '<td class="num">'+fmtCostOf(r)+'</td>'+
      '<td class="num">'+fmtDur(r.durationMs)+'</td>'+
      '<td class="num">'+fmtTtft(r.ttftMs)+'</td>'+
      '<td class="num">'+fmtTps(r.tps)+'</td>'+
      '<td class="num">'+fmtTpot(r.tpot)+'</td>'+
    '</tr>'+
    '<tr class="dr'+(open?" open":"")+'" data-key="'+esc(key)+'"><td colspan="16"><div class="detail-inner"><div class="detail-grid">'+expandDetailGrid(r)+'</div></div></td></tr>'
  }).join("")
}

/* Per-call rows are keyed by messageKey so an open row survives a refresh (filters, search, paging). */
var openDetailKeys = {}
function detailKey(r) { return r.messageKey || r.created + "|" + (r.modelId || "") }

document.getElementById("detailBody").addEventListener("click", function(e){
  var row = e.target.closest(".dp")
  if (!row) return
  var detail = row.nextElementSibling
  if (!detail || !detail.classList.contains("dr")) return
  var opened = detail.classList.toggle("open")
  var key = row.dataset["key"]
  if (key) openDetailKeys[key] = opened
  row.querySelector("td:first-child").innerHTML = opened ? "&#9660;" : "&#9654;"
})

function refresh() {
  var data = getFilteredData()
  renderSummary(data)
  renderModelMix(data)
  updateSubtitle(data)
  if (chartAvailable()) {
    var series = buildChartSeries(data)
    buildTokenChart(series)
    buildHitCostChart(series)
    buildDurationChart(series)
  }
  renderSessionTable(data)
  renderDetailTable(data)
}

var searchTimer = null
document.getElementById("toggleStack").addEventListener("change", refresh)
document.getElementById("filterDateFrom").addEventListener("change", function(){ dateFromPinned = true; refresh() })
document.getElementById("filterDateTo").addEventListener("change", function(){ dateToPinned = true; refresh() })
document.getElementById("filterSession").addEventListener("change", refresh)
document.getElementById("filterScope").addEventListener("change", refresh)
document.getElementById("filterProducer").addEventListener("change", refresh)
document.getElementById("filterModel").addEventListener("change", refresh)
document.getElementById("filterSearch").addEventListener("input", function(){
  clearTimeout(searchTimer)
  searchTimer = setTimeout(refresh, 200)
})
document.getElementById("pageSize").addEventListener("change", refresh)

var tipEl = document.createElement("div")
tipEl.className = "tip-box"
document.body.appendChild(tipEl)
function showTip(el, x, y) {
  tipEl.textContent = el.getAttribute("data-tip")
  tipEl.style.display = "block"
  tipEl.style.left = x + "px"
  tipEl.style.top = (y + 14) + "px"
}
function hideTip() { tipEl.style.display = "none" }
document.querySelectorAll(".tip-trigger").forEach(function(el){
  /* Focusable + labelled so the explanation is reachable by keyboard and tap, not hover only. */
  el.tabIndex = 0
  el.setAttribute("aria-label", el.getAttribute("data-tip") || "")
  el.addEventListener("mouseenter", function(e){ showTip(el, e.clientX, e.clientY) })
  el.addEventListener("mousemove", function(e){ showTip(el, e.clientX, e.clientY) })
  el.addEventListener("mouseleave", hideTip)
  el.addEventListener("focus", function(){ var r = el.getBoundingClientRect(); showTip(el, r.left, r.bottom) })
  el.addEventListener("blur", hideTip)
})

document.getElementById("filterReset").addEventListener("click", function(){
  document.getElementById("filterSession").value = "all"
  document.getElementById("filterScope").value = "all"
  document.getElementById("filterProducer").value = "all"
  document.getElementById("filterModel").value = "all"
  document.getElementById("filterSearch").value = ""
  setFullDateRange()
  refresh()
})

applyCostLabels()
populateFilters(false)
applySortIndicators()
refresh()

if (LIVE_MODE) {
  var lastEtag = INITIAL_ETAG
  var lastCursor = INITIAL_CURSOR
  var liveInFlight = false
  var autoTimer = null
  var btnRefresh = document.getElementById("btnRefresh")
  var selAuto = document.getElementById("autoRefresh")
  var liveStatus = document.getElementById("liveStatus")

  function fmtClock(iso) {
    var d = iso ? new Date(iso) : new Date()
    if (isNaN(d.getTime())) d = new Date()
    var pad = function(n){ return String(n).padStart(2, "0") }
    return pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds())
  }

  function setLastUpdated(iso) {
    if (liveStatus) liveStatus.textContent = "Last updated: " + fmtClock(iso)
  }

  setLastUpdated()

  var rawIndexByKey = null

  function clientSortKey(r) {
    return Date.parse(r.completedAt || r.created) || 0
  }

  function ensureRawIndex() {
    if (rawIndexByKey) return rawIndexByKey
    rawIndexByKey = new Map()
    for (var i = 0; i < RAW_DATA.length; i++) {
      var k = RAW_DATA[i].messageKey || ""
      if (k) rawIndexByKey.set(k, i)
    }
    return rawIndexByKey
  }

  function mergeDeltaRecords(delta) {
    if (!delta || delta.length === 0) return { changed: false, replaced: false, added: [] }
    var idxMap = ensureRawIndex()
    var needsSort = false
    var replaced = false
    var added = []
    for (var i = 0; i < delta.length; i++) {
      var r = delta[i]
      var k = r.messageKey || ""
      if (k && idxMap.has(k)) {
        RAW_DATA[idxMap.get(k)] = r
        replaced = true
        needsSort = true
      } else {
        var prevTail = RAW_DATA.length > 0 ? clientSortKey(RAW_DATA[RAW_DATA.length - 1]) : -Infinity
        if (clientSortKey(r) < prevTail) needsSort = true
        if (k) idxMap.set(k, RAW_DATA.length)
        RAW_DATA.push(r)
        added.push(r)
      }
    }
    if (needsSort) {
      RAW_DATA.sort(function(a, b){ return clientSortKey(a) - clientSortKey(b) })
      rawIndexByKey = null
    }
    return { changed: true, replaced: replaced, added: added }
  }

  function applyLiveData(payload) {
    var costChanged = false
    if (payload.cost) {
      var nextCost = ensureCostDisplay(payload.cost)
      if (JSON.stringify(nextCost) !== JSON.stringify(COST_DISPLAY)) {
        COST_DISPLAY = nextCost
        applyCostLabels()
        costChanged = true
      }
    }
    var incoming = Array.isArray(payload.records) ? payload.records : []
    if (payload.mode === "delta") {
      var merged = mergeDeltaRecords(incoming)
      if (!merged.changed && !costChanged) return
      populateFilters(true)
      if (costChanged || merged.replaced) {
        refresh()
        return
      }
      var f = readFilters()
      for (var i = 0; i < merged.added.length; i++) {
        if (recordMatchesFilters(merged.added[i], f)) {
          refresh()
          return
        }
      }
      updateSubtitle(getFilteredData())
      return
    }
    RAW_DATA = incoming
    rawIndexByKey = null
    populateFilters(true)
    refresh()
  }

  function fetchLiveData() {
    if (liveInFlight) return
    liveInFlight = true
    if (btnRefresh) btnRefresh.disabled = true
    if (liveStatus) liveStatus.textContent = "Refreshing..."
    var url = lastCursor ? "/api/data?since=" + encodeURIComponent(lastCursor) : "/api/data"
    var headers = lastEtag ? { "If-None-Match": lastEtag } : {}
    Promise.resolve(fetch(url, { headers: headers, cache: "no-store" }))
      .then(function(res){
        if (res.status === 304) {
          setLastUpdated()
          return null
        }
        if (!res.ok) throw new Error("HTTP " + res.status)
        var etag = res.headers && res.headers.get("etag")
        if (etag) lastEtag = etag
        return res.json().then(function(payload){
          if (payload.cursor) lastCursor = payload.cursor
          applyLiveData(payload)
          setLastUpdated(payload.updatedAt)
        })
      })
      .catch(function(){
        if (liveStatus) liveStatus.textContent = "Refresh failed"
      })
      .finally(function(){
        liveInFlight = false
        if (btnRefresh) btnRefresh.disabled = false
      })
  }

  if (btnRefresh) btnRefresh.addEventListener("click", fetchLiveData)
  if (selAuto) {
    selAuto.addEventListener("change", function(){
      if (autoTimer != null) { clearInterval(autoTimer); autoTimer = null }
      var ms = parseInt(selAuto.value, 10)
      if (ms > 0) autoTimer = setInterval(fetchLiveData, ms)
    })
  }
}
</script>
</body>
</html>`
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
  return rendered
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
