import { statSync } from "node:fs"
import { homedir } from "node:os"
import { CONFIG_PATH, XDG_CONFIG_PATH, loadPluginConfig } from "../../src/load-config.ts"
import type { CostDisplayEmbed } from "../../src/format-cost.ts"
import type { PluginConfig } from "../../src/plugin-config.ts"
import type { LlmCallRecord } from "../../src/timeline/types.ts"
import type { ProviderInfo } from "../../src/types.ts"
import {
  genHTML,
  injectDynamicCosts,
  isValidRecord,
  loadCostContext,
  loadOpencodeProviders,
  mergeRecordInto,
  parseRecordLines,
  resolveInputPaths,
  sortKey,
} from "../timeline-dashboard.ts"

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"])
const MAX_DELTA_LOG = 5000
const utf8Fatal = new TextDecoder("utf-8", { fatal: true })

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.replace(/^\[|\]$/g, "").toLowerCase())
}

function extractHostHeaderHostname(hostHeader: string): string {
  const trimmed = hostHeader.trim().toLowerCase()
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]")
    return end === -1 ? trimmed : trimmed.slice(1, end)
  }
  const colon = trimmed.indexOf(":")
  return colon === -1 ? trimmed : trimmed.slice(0, colon)
}

/**
 * Candidate config files whose changes invalidate dynamic pricing or cost display.
 * Always includes missing paths so creating/deleting a config file busts the ETag.
 */
export function configWatchPaths(): string[] {
  const opencodeConfig = process.env.OPENCODE_CONFIG
  return [
    XDG_CONFIG_PATH,
    CONFIG_PATH,
    ...(opencodeConfig
      ? [opencodeConfig]
      : [
          `${homedir()}/.config/opencode/opencode.json`,
          `${homedir()}/.config/opencode/opencode.jsonc`,
        ]),
  ]
}

type FileStatInfo = {
  path: string
  ino: number
  size: number
  mtimeMs: number
}

function statFiles(paths: string[]): FileStatInfo[] {
  const out: FileStatInfo[] = []
  for (const p of paths) {
    try {
      const s = statSync(p)
      out.push({ path: p, ino: Number(s.ino), size: s.size, mtimeMs: s.mtimeMs })
    } catch {
      out.push({ path: p, ino: -1, size: -1, mtimeMs: -1 })
    }
  }
  return out
}

function formatStatSig(stats: FileStatInfo[]): string {
  return stats
    .map((s) => (s.size < 0 ? `${s.path}:missing` : `${s.path}:${s.ino}:${s.size}:${s.mtimeMs}`))
    .join("|")
}

function computeEtag(logSig: string, configSig: string): string {
  return `"${Bun.hash(`${logSig}||${configSig}`).toString(16)}"`
}

type FileCacheEntry = {
  ino: number
  size: number
  mtimeMs: number
  parsedBytes: number
  records: LlmCallRecord[]
  indexByKey: Map<string, number>
}

type DeltaEntry = {
  seq: number
  record: LlmCallRecord
}

type Snapshot = {
  etag: string
  cursor: string
  records: LlmCallRecord[]
  cost: CostDisplayEmbed
  updatedAt: string
}

async function readIncrementalRange(
  path: string,
  startBytes: number,
  totalSize: number,
): Promise<{ newRecords: LlmCallRecord[]; parsedBytes: number }> {
  if (totalSize <= startBytes) return { newRecords: [], parsedBytes: startBytes }
  const buf = new Uint8Array(await Bun.file(path).slice(startBytes, totalSize).arrayBuffer())
  const lastNl = buf.lastIndexOf(0x0a)
  const newRecords: LlmCallRecord[] = []
  const localIndex = new Map<string, number>()

  if (lastNl >= 0) {
    const completeText = Buffer.from(buf.subarray(0, lastNl + 1)).toString("utf8")
    parseRecordLines(completeText, newRecords, localIndex)
  }

  let consumedBytes = lastNl >= 0 ? lastNl + 1 : 0
  const tail = buf.subarray(consumedBytes)
  if (tail.length > 0) {
    try {
      const tailText = utf8Fatal.decode(tail).trim()
      if (!tailText) {
        consumedBytes = buf.length
      } else {
        const parsed: unknown = JSON.parse(tailText)
        if (isValidRecord(parsed)) {
          mergeRecordInto(newRecords, localIndex, parsed)
          consumedBytes = buf.length
        }
      }
    } catch {
      // Incomplete trailing JSON/UTF-8 flush: defer until the rest of the line arrives.
    }
  }
  return { newRecords, parsedBytes: startBytes + consumedBytes }
}

function parseSinceCursor(since: string | null): { gen: number; seq: number } | null {
  if (!since) return null
  const m = /^(\d+):(\d+)$/.exec(since)
  if (!m) return null
  return { gen: Number(m[1]), seq: Number(m[2]) }
}

export function createDashboardFetch(options: {
  patterns: string[]
  host?: string
}): (req: Request) => Promise<Response> {
  const enforceLoopbackHost = isLoopbackHost(options.host ?? "127.0.0.1")

  let lastConfigSig = ""
  let cachedPluginConfig: PluginConfig | null = null
  let cachedProviders: ProviderInfo[] = []
  let cachedCost: CostDisplayEmbed | null = null

  const fileCache = new Map<string, FileCacheEntry>()
  let allRecords: LlmCallRecord[] = []
  let globalIndexByKey = new Map<string, number>()
  let generation = 1
  let seq = 0
  let deltaLog: DeltaEntry[] = []

  let cachedSnapshot: Snapshot | null = null
  let lastStatSig = ""
  let inFlight: Promise<Snapshot> | null = null

  function ensureConfigCache(): {
    configSig: string
    changed: boolean
    pluginConfig: PluginConfig
    providers: ProviderInfo[]
    cost: CostDisplayEmbed
  } {
    const configSig = formatStatSig(statFiles(configWatchPaths()))
    const changed = configSig !== lastConfigSig || !cachedPluginConfig || !cachedCost
    if (changed) {
      cachedPluginConfig = loadPluginConfig()
      cachedProviders = loadOpencodeProviders()
      cachedCost = loadCostContext(cachedPluginConfig).embed
      lastConfigSig = configSig
    }
    return {
      configSig,
      changed,
      pluginConfig: cachedPluginConfig!,
      providers: cachedProviders,
      cost: cachedCost!,
    }
  }

  function rebuildGlobalRecords(paths: string[], recomputeAllCosts: boolean, cfg: { providers: ProviderInfo[]; pluginConfig: PluginConfig }): void {
    allRecords = []
    globalIndexByKey = new Map()
    for (const p of paths) {
      const entry = fileCache.get(p)
      if (!entry) continue
      if (recomputeAllCosts) {
        for (const r of entry.records) {
          delete r.dynCost
        }
        injectDynamicCosts(entry.records, cfg.providers, cfg.pluginConfig.dynamicPricing)
      }
      for (const r of entry.records) {
        mergeRecordInto(allRecords, globalIndexByKey, r)
      }
    }
    allRecords.sort((a, b) => sortKey(a) - sortKey(b))
    globalIndexByKey = new Map()
    for (let i = 0; i < allRecords.length; i++) {
      const key = typeof allRecords[i].messageKey === "string" ? allRecords[i].messageKey : ""
      if (key) globalIndexByKey.set(key, i)
    }
  }

  function mergeIncrementalRecords(records: LlmCallRecord[]): void {
    let needsResort = false
    for (const r of records) {
      const prevTailKey = allRecords.length > 0 ? sortKey(allRecords[allRecords.length - 1]) : -Infinity
      const status = mergeRecordInto(allRecords, globalIndexByKey, r)
      if (status === "ignored") continue
      deltaLog.push({ seq: ++seq, record: r })
      if (status === "updated") {
        needsResort = true
      } else if (sortKey(r) < prevTailKey) {
        needsResort = true
      }
    }
    if (needsResort) {
      allRecords.sort((a, b) => sortKey(a) - sortKey(b))
      globalIndexByKey = new Map()
      for (let i = 0; i < allRecords.length; i++) {
        const key = typeof allRecords[i].messageKey === "string" ? allRecords[i].messageKey : ""
        if (key) globalIndexByKey.set(key, i)
      }
    }
    if (deltaLog.length > MAX_DELTA_LOG) {
      deltaLog.splice(0, deltaLog.length - MAX_DELTA_LOG)
    }
  }

  function parsedLogSig(paths: string[]): string {
    return paths
      .map((p) => {
        const e = fileCache.get(p)
        return e ? `${p}:${e.ino}:${e.parsedBytes}:${e.mtimeMs}` : `${p}:missing`
      })
      .join("|")
  }

  async function refreshSnapshot(paths: string[], preStats: FileStatInfo[], preStatSig: string): Promise<Snapshot> {
    const cfg = ensureConfigCache()
    const pathSet = new Set(paths)
    const statByPath = new Map(preStats.map((s) => [s.path, s]))

    let removed = false
    for (const tracked of fileCache.keys()) {
      if (!pathSet.has(tracked)) removed = true
    }

    let truncatedOrRotated = false
    for (const s of preStats) {
      if (s.size < 0) continue
      const prev = fileCache.get(s.path)
      if (prev && (prev.ino !== s.ino || s.size < prev.parsedBytes)) {
        truncatedOrRotated = true
        break
      }
    }

    const fullRebuild = !cachedSnapshot || cfg.changed || removed || truncatedOrRotated
    if (fullRebuild) {
      if (cachedSnapshot) {
        generation++
        seq = 0
        deltaLog = []
      }
      for (const tracked of [...fileCache.keys()]) {
        if (!pathSet.has(tracked)) fileCache.delete(tracked)
      }
      for (const p of paths) {
        const s = statByPath.get(p)
        if (!s || s.size < 0) {
          fileCache.delete(p)
          continue
        }
        const prev = fileCache.get(p)
        if (!prev || prev.ino !== s.ino || s.size < prev.parsedBytes) {
          const { newRecords, parsedBytes } = await readIncrementalRange(p, 0, s.size)
          if (!cfg.changed) {
            injectDynamicCosts(newRecords, cfg.providers, cfg.pluginConfig.dynamicPricing)
          }
          const entry: FileCacheEntry = {
            ino: s.ino,
            size: s.size,
            mtimeMs: s.mtimeMs,
            parsedBytes,
            records: [],
            indexByKey: new Map(),
          }
          for (const r of newRecords) mergeRecordInto(entry.records, entry.indexByKey, r)
          fileCache.set(p, entry)
        } else if (s.size > prev.parsedBytes) {
          const { newRecords, parsedBytes } = await readIncrementalRange(p, prev.parsedBytes, s.size)
          if (!cfg.changed) {
            injectDynamicCosts(newRecords, cfg.providers, cfg.pluginConfig.dynamicPricing)
          }
          for (const r of newRecords) mergeRecordInto(prev.records, prev.indexByKey, r)
          prev.size = s.size
          prev.mtimeMs = s.mtimeMs
          prev.parsedBytes = parsedBytes
        } else {
          prev.size = s.size
          prev.mtimeMs = s.mtimeMs
        }
      }
      rebuildGlobalRecords(paths, cfg.changed, cfg)
    } else {
      const appendedAcrossFiles: LlmCallRecord[] = []
      for (const p of paths) {
        const s = statByPath.get(p)
        if (!s || s.size < 0) continue
        const prev = fileCache.get(p)
        if (prev && prev.ino === s.ino && prev.size === s.size && prev.mtimeMs === s.mtimeMs) {
          continue
        }
        if (!prev) {
          const { newRecords, parsedBytes } = await readIncrementalRange(p, 0, s.size)
          injectDynamicCosts(newRecords, cfg.providers, cfg.pluginConfig.dynamicPricing)
          const entry: FileCacheEntry = {
            ino: s.ino,
            size: s.size,
            mtimeMs: s.mtimeMs,
            parsedBytes,
            records: [],
            indexByKey: new Map(),
          }
          for (const r of newRecords) mergeRecordInto(entry.records, entry.indexByKey, r)
          fileCache.set(p, entry)
          appendedAcrossFiles.push(...entry.records)
        } else if (s.size > prev.parsedBytes) {
          const { newRecords, parsedBytes } = await readIncrementalRange(p, prev.parsedBytes, s.size)
          injectDynamicCosts(newRecords, cfg.providers, cfg.pluginConfig.dynamicPricing)
          for (const r of newRecords) mergeRecordInto(prev.records, prev.indexByKey, r)
          prev.size = s.size
          prev.mtimeMs = s.mtimeMs
          prev.parsedBytes = parsedBytes
          appendedAcrossFiles.push(...newRecords)
        } else {
          prev.size = s.size
          prev.mtimeMs = s.mtimeMs
        }
      }
      if (appendedAcrossFiles.length > 0) {
        mergeIncrementalRecords(appendedAcrossFiles)
      }
    }

    const etag = computeEtag(parsedLogSig(paths), cfg.configSig)
    const snapshot: Snapshot = {
      etag,
      cursor: `${generation}:${seq}`,
      records: allRecords,
      cost: cfg.cost,
      updatedAt: new Date().toISOString(),
    }
    cachedSnapshot = snapshot
    lastStatSig = preStatSig
    return snapshot
  }

  async function getSnapshot(): Promise<Snapshot> {
    if (inFlight) return inFlight
    inFlight = (async () => {
      const paths = await resolveInputPaths(options.patterns)
      const preStats = statFiles(paths)
      const preConfigSig = formatStatSig(statFiles(configWatchPaths()))
      const preStatSig = `${formatStatSig(preStats)}||${preConfigSig}`
      if (cachedSnapshot && preStatSig === lastStatSig) {
        return cachedSnapshot
      }
      return refreshSnapshot(paths, preStats, preStatSig)
    })().finally(() => {
      inFlight = null
    })
    return inFlight
  }

  function deltaRecordsSince(sinceParam: string | null): { mode: "full" | "delta"; records: LlmCallRecord[] } {
    const parsed = parseSinceCursor(sinceParam)
    if (!parsed || parsed.gen !== generation) {
      return { mode: "full", records: allRecords }
    }
    if (parsed.seq === seq) {
      return { mode: "delta", records: [] }
    }
    const minAvailable = deltaLog.length > 0 ? deltaLog[0].seq - 1 : seq
    if (parsed.seq > seq || parsed.seq < minAvailable) {
      return { mode: "full", records: allRecords }
    }
    const deduped: LlmCallRecord[] = []
    const idxByKey = new Map<string, number>()
    for (const entry of deltaLog) {
      if (entry.seq <= parsed.seq) continue
      const key = typeof entry.record.messageKey === "string" ? entry.record.messageKey : ""
      if (key) {
        const prev = idxByKey.get(key)
        if (prev !== undefined) {
          deduped[prev] = entry.record
          continue
        }
        idxByKey.set(key, deduped.length)
      }
      deduped.push(entry.record)
    }
    return { mode: "delta", records: deduped }
  }

  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url)
    if (enforceLoopbackHost) {
      const hostHeader = req.headers.get("host")
      if (hostHeader && !isLoopbackHost(extractHostHeaderHostname(hostHeader))) {
        return new Response("Forbidden", { status: 403 })
      }
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405 })
    }
    if (url.pathname === "/favicon.ico") {
      return new Response(null, { status: 204 })
    }
    if (url.pathname === "/" || url.pathname === "/index.html") {
      const { etag, cursor, records, cost } = await getSnapshot()
      const html = genHTML(records, cost, { live: true, initialEtag: etag, initialCursor: cursor })
      return new Response(html, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          ETag: etag,
        },
      })
    }
    if (url.pathname === "/api/data") {
      const snapshot = await getSnapshot()
      if (req.headers.get("if-none-match") === snapshot.etag) {
        return new Response(null, {
          status: 304,
          headers: {
            ETag: snapshot.etag,
            "Cache-Control": "no-cache",
          },
        })
      }
      const { mode, records } = deltaRecordsSince(url.searchParams.get("since"))
      return new Response(
        JSON.stringify({
          mode,
          cursor: snapshot.cursor,
          records,
          cost: snapshot.cost,
          updatedAt: snapshot.updatedAt,
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            ETag: snapshot.etag,
            "Cache-Control": "no-cache",
          },
        },
      )
    }
    return new Response("Not Found", { status: 404 })
  }
}

export function startDashboardServer(options: { patterns: string[]; host: string; port: number }) {
  return Bun.serve({
    hostname: options.host,
    port: options.port,
    idleTimeout: 60,
    fetch: createDashboardFetch({ patterns: options.patterns, host: options.host }),
  })
}
