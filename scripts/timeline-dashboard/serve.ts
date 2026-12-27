import { statSync } from "node:fs"
import { homedir } from "node:os"
import { CONFIG_PATH, XDG_CONFIG_PATH, loadPluginConfig } from "../../src/load-config.ts"
import type { CostDisplayEmbed } from "../../src/format-cost.ts"
import type { PluginConfig } from "../../src/plugin-config.ts"
import { mergeRecordInto } from "../../src/timeline/dedupe.ts"
import type { LlmCallRecord } from "../../src/timeline/types.ts"
import type { ProviderInfo } from "../../src/types.ts"
import {
  genHTML,
  injectDynamicCosts,
  isValidRecord,
  loadCostContext,
  loadOpencodeProviders,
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
  return paths.map((p) => {
    try {
      const s = statSync(p)
      return { path: p, ino: Number(s.ino), size: s.size, mtimeMs: s.mtimeMs }
    } catch {
      return { path: p, ino: -1, size: -1, mtimeMs: -1 }
    }
  })
}

function formatStatSig(stats: FileStatInfo[]): string {
  return stats
    .map((s) => (s.size < 0 ? `${s.path}:missing` : `${s.path}:${s.ino}:${s.size}:${s.mtimeMs}`))
    .join("|")
}

function computeEtag(logSig: string, configSig: string): string {
  return `"${Bun.hash(`${logSig}||${configSig}`).toString(16)}"`
}

type RecordSet = {
  records: LlmCallRecord[]
  indexByKey: Map<string, number>
  merge: (record: LlmCallRecord) => "inserted" | "updated" | "ignored"
  resort: () => void
}

function createRecordSet(): RecordSet {
  const set: RecordSet = {
    records: [],
    indexByKey: new Map(),
    merge(record) {
      return mergeRecordInto(set.records, set.indexByKey, record)
    },
    resort() {
      set.records.sort((a, b) => sortKey(a) - sortKey(b))
      set.indexByKey = new Map()
      for (let i = 0; i < set.records.length; i++) {
        const key = typeof set.records[i].messageKey === "string" ? set.records[i].messageKey : ""
        if (key) set.indexByKey.set(key, i)
      }
    },
  }
  return set
}

function cloneRecordSet(source: RecordSet): RecordSet {
  const copy = createRecordSet()
  copy.records = source.records.slice()
  copy.indexByKey = new Map(source.indexByKey)
  return copy
}

type FileCacheEntry = {
  ino: number
  size: number
  mtimeMs: number
  parsedBytes: number
  data: RecordSet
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

type ConfigSnapshot = {
  configSig: string
  changed: boolean
  pluginConfig: PluginConfig
  providers: ProviderInfo[]
  cost: CostDisplayEmbed
}

export type RangeReadResult = {
  newRecords: LlmCallRecord[]
  parsedBytes: number
}

export type RangeReader = (path: string, startBytes: number, totalSize: number) => Promise<RangeReadResult>

export async function readIncrementalRange(
  path: string,
  startBytes: number,
  totalSize: number,
): Promise<RangeReadResult> {
  if (totalSize <= startBytes) return { newRecords: [], parsedBytes: startBytes }
  const buf = new Uint8Array(await Bun.file(path).slice(startBytes, totalSize).arrayBuffer())
  const lastNl = buf.lastIndexOf(0x0a)
  const local = createRecordSet()

  if (lastNl >= 0) {
    const completeText = Buffer.from(buf.subarray(0, lastNl + 1)).toString("utf8")
    parseRecordLines(completeText, local.records, local.indexByKey)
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
          local.merge(parsed)
          consumedBytes = buf.length
        }
      }
    } catch {
      // Incomplete trailing JSON/UTF-8 flush: defer until the rest of the line arrives.
    }
  }
  return { newRecords: local.records, parsedBytes: startBytes + consumedBytes }
}

function parseSinceCursor(since: string | null): { instanceId: string; gen: number; seq: number } | null {
  if (!since) return null
  const m = /^([^:]+):(\d+):(\d+)$/.exec(since)
  if (!m) return null
  return { instanceId: m[1], gen: Number(m[2]), seq: Number(m[3]) }
}

type StagedFileEntry = {
  entry: FileCacheEntry | null
  changedRecords: LlmCallRecord[]
}

export type DynamicCostInjector = (
  records: LlmCallRecord[],
  providers: ReadonlyArray<ProviderInfo>,
  rules: PluginConfig["dynamicPricing"],
) => number

type StoreState = {
  lastConfigSig: string
  cachedPluginConfig: PluginConfig | null
  cachedProviders: ProviderInfo[]
  cachedCost: CostDisplayEmbed | null
  fileCache: Map<string, FileCacheEntry>
  globalSet: RecordSet
  generation: number
  seq: number
  deltaLog: DeltaEntry[]
  snapshot: Snapshot | null
  lastStatSig: string
}

async function stageFileCacheEntry(
  path: string,
  stat: FileStatInfo | undefined,
  prev: FileCacheEntry | undefined,
  cfg: ConfigSnapshot,
  injectNewCosts: boolean,
  readRange: RangeReader,
  injectCosts: DynamicCostInjector,
): Promise<StagedFileEntry | null> {
  if (!stat || stat.size < 0) {
    return prev ? { entry: null, changedRecords: [] } : null
  }
  if (prev && prev.ino === stat.ino && prev.size === stat.size && prev.mtimeMs === stat.mtimeMs) {
    return null
  }
  if (!prev || prev.ino !== stat.ino || stat.size < prev.parsedBytes) {
    const { newRecords, parsedBytes } = await readRange(path, 0, stat.size)
    if (injectNewCosts) {
      injectCosts(newRecords, cfg.providers, cfg.pluginConfig.dynamicPricing)
    }
    const data = createRecordSet()
    for (const r of newRecords) data.merge(r)
    return {
      entry: { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, parsedBytes, data },
      changedRecords: data.records,
    }
  }
  if (stat.size > prev.parsedBytes) {
    const { newRecords, parsedBytes } = await readRange(path, prev.parsedBytes, stat.size)
    if (injectNewCosts) {
      injectCosts(newRecords, cfg.providers, cfg.pluginConfig.dynamicPricing)
    }
    const data = cloneRecordSet(prev.data)
    for (const r of newRecords) data.merge(r)
    return {
      entry: { ...prev, size: stat.size, mtimeMs: stat.mtimeMs, parsedBytes, data },
      changedRecords: newRecords,
    }
  }
  return {
    entry: { ...prev, size: stat.size, mtimeMs: stat.mtimeMs },
    changedRecords: [],
  }
}

function createSnapshotStore(
  patterns: string[],
  readRange: RangeReader = readIncrementalRange,
  injectCosts: DynamicCostInjector = injectDynamicCosts,
) {
  const instanceId = crypto.randomUUID()
  let state: StoreState = {
    lastConfigSig: "",
    cachedPluginConfig: null,
    cachedProviders: [],
    cachedCost: null,
    fileCache: new Map(),
    globalSet: createRecordSet(),
    generation: 1,
    seq: 0,
    deltaLog: [],
    snapshot: null,
    lastStatSig: "",
  }
  let inFlight: Promise<Snapshot> | null = null

  function readConfigSnapshot(current: StoreState): ConfigSnapshot {
    const configSig = formatStatSig(statFiles(configWatchPaths()))
    const changed = configSig !== current.lastConfigSig || !current.cachedPluginConfig || !current.cachedCost
    if (!changed) {
      return {
        configSig,
        changed,
        pluginConfig: current.cachedPluginConfig!,
        providers: current.cachedProviders,
        cost: current.cachedCost!,
      }
    }
    const pluginConfig = loadPluginConfig()
    const providers = loadOpencodeProviders()
    const cost = loadCostContext(pluginConfig).embed
    return { configSig, changed, pluginConfig, providers, cost }
  }

  function rebuildGlobalRecords(
    next: StoreState,
    paths: string[],
    recomputeAllCosts: boolean,
    cfg: ConfigSnapshot,
  ): void {
    if (recomputeAllCosts) {
      // Clone records before clearing/recomputing dynCost so committed snapshots stay immutable.
      const recomputed = new Map(next.fileCache)
      for (const p of paths) {
        const entry = next.fileCache.get(p)
        if (!entry) continue
        const data = cloneRecordSet(entry.data)
        data.records = data.records.map((r) => {
          const copy = { ...r }
          delete copy.dynCost
          return copy
        })
        injectCosts(data.records, cfg.providers, cfg.pluginConfig.dynamicPricing)
        recomputed.set(p, { ...entry, data })
      }
      next.fileCache = recomputed
    }
    const rebuilt = createRecordSet()
    for (const p of paths) {
      const entry = next.fileCache.get(p)
      if (!entry) continue
      for (const r of entry.data.records) {
        rebuilt.merge(r)
      }
    }
    rebuilt.resort()
    next.globalSet = rebuilt
  }

  function mergeIncrementalRecords(next: StoreState, records: LlmCallRecord[]): void {
    let needsResort = false
    for (const r of records) {
      const prevTailKey =
        next.globalSet.records.length > 0
          ? sortKey(next.globalSet.records[next.globalSet.records.length - 1])
          : -Infinity
      const status = next.globalSet.merge(r)
      if (status === "ignored") continue
      next.deltaLog.push({ seq: ++next.seq, record: r })
      if (status === "updated" || sortKey(r) < prevTailKey) {
        needsResort = true
      }
    }
    if (needsResort) next.globalSet.resort()
    if (next.deltaLog.length > MAX_DELTA_LOG) {
      next.deltaLog.splice(0, next.deltaLog.length - MAX_DELTA_LOG)
    }
  }

  function parsedLogSig(fileCache: Map<string, FileCacheEntry>, paths: string[]): string {
    return paths
      .map((p) => {
        const e = fileCache.get(p)
        return e ? `${p}:${e.ino}:${e.parsedBytes}:${e.mtimeMs}` : `${p}:missing`
      })
      .join("|")
  }

  async function loadSnapshot(
    paths: string[],
    preStats: FileStatInfo[],
    preStatSig: string,
  ): Promise<{ nextState: StoreState; snapshot: Snapshot }> {
    const current = state
    const cfg = readConfigSnapshot(current)
    const pathSet = new Set(paths)
    const statByPath = new Map(preStats.map((s) => [s.path, s]))

    // Every refresh works exclusively on this copy; nothing below mutates committed state.
    const next: StoreState = {
      ...current,
      lastConfigSig: cfg.configSig,
      cachedPluginConfig: cfg.pluginConfig,
      cachedProviders: cfg.providers,
      cachedCost: cfg.cost,
      fileCache: new Map(current.fileCache),
      globalSet: cloneRecordSet(current.globalSet),
      deltaLog: current.deltaLog.slice(),
    }

    const staleTracked: string[] = []
    for (const tracked of current.fileCache.keys()) {
      if (!pathSet.has(tracked)) staleTracked.push(tracked)
    }
    for (const path of staleTracked) next.fileCache.delete(path)
    const missingTracked = preStats.some((s) => s.size < 0 && current.fileCache.has(s.path))
    const removed = staleTracked.length > 0 || missingTracked

    const truncatedOrRotated = preStats.some((s) => {
      if (s.size < 0) return false
      const prev = current.fileCache.get(s.path)
      return Boolean(prev && (prev.ino !== s.ino || s.size < prev.parsedBytes))
    })

    const fullRebuild = !current.snapshot || cfg.changed || removed || truncatedOrRotated
    const changedAcrossFiles: LlmCallRecord[] = []

    for (const p of paths) {
      const change = await stageFileCacheEntry(
        p,
        statByPath.get(p),
        next.fileCache.get(p),
        cfg,
        !cfg.changed,
        readRange,
        injectCosts,
      )
      if (!change) continue
      if (change.entry) next.fileCache.set(p, change.entry)
      else next.fileCache.delete(p)
      if (!fullRebuild) changedAcrossFiles.push(...change.changedRecords)
    }

    if (fullRebuild) {
      if (current.snapshot) {
        next.generation = current.generation + 1
        next.seq = 0
        next.deltaLog = []
      }
      rebuildGlobalRecords(next, paths, cfg.changed, cfg)
    } else if (changedAcrossFiles.length > 0) {
      mergeIncrementalRecords(next, changedAcrossFiles)
    }

    const snapshot: Snapshot = {
      etag: computeEtag(parsedLogSig(next.fileCache, paths), cfg.configSig),
      cursor: `${instanceId}:${next.generation}:${next.seq}`,
      records: next.globalSet.records,
      cost: cfg.cost,
      updatedAt: new Date().toISOString(),
    }
    next.snapshot = snapshot
    next.lastStatSig = preStatSig
    return { nextState: next, snapshot }
  }

  async function getSnapshot(): Promise<Snapshot> {
    if (inFlight) return inFlight
    inFlight = (async () => {
      const paths = await resolveInputPaths(patterns)
      const preStats = statFiles(paths)
      const preConfigSig = formatStatSig(statFiles(configWatchPaths()))
      const preStatSig = `${formatStatSig(preStats)}||${preConfigSig}`
      if (state.snapshot && preStatSig === state.lastStatSig) {
        return state.snapshot
      }
      const { nextState, snapshot } = await loadSnapshot(paths, preStats, preStatSig)
      // Single atomic commit of config, file cache, global records, delta log, and snapshot.
      state = nextState
      return snapshot
    })().finally(() => {
      inFlight = null
    })
    return inFlight
  }

  function deltaRecordsSince(sinceParam: string | null): { mode: "full" | "delta"; records: LlmCallRecord[] } {
    const parsed = parseSinceCursor(sinceParam)
    if (!parsed || parsed.instanceId !== instanceId || parsed.gen !== state.generation) {
      return { mode: "full", records: state.globalSet.records }
    }
    if (parsed.seq === state.seq) {
      return { mode: "delta", records: [] }
    }
    const minAvailable = state.deltaLog.length > 0 ? state.deltaLog[0].seq - 1 : state.seq
    if (parsed.seq > state.seq || parsed.seq < minAvailable) {
      return { mode: "full", records: state.globalSet.records }
    }
    const deduped = createRecordSet()
    for (const entry of state.deltaLog) {
      if (entry.seq <= parsed.seq) continue
      deduped.merge(entry.record)
    }
    return { mode: "delta", records: deduped.records }
  }

  return { getSnapshot, deltaRecordsSince }
}

export function createDashboardFetch(options: {
  patterns: string[]
  host?: string
  readRange?: RangeReader
  injectCosts?: DynamicCostInjector
}): (req: Request) => Promise<Response> {
  const enforceLoopbackHost = isLoopbackHost(options.host ?? "127.0.0.1")
  const store = createSnapshotStore(
    options.patterns,
    options.readRange ?? readIncrementalRange,
    options.injectCosts ?? injectDynamicCosts,
  )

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
    const isHead = req.method === "HEAD"
    if (url.pathname === "/favicon.ico") {
      return new Response(null, { status: 204 })
    }
    if (url.pathname === "/" || url.pathname === "/index.html") {
      const { etag, cursor, records, cost } = await store.getSnapshot()
      const body = isHead ? null : genHTML(records, cost, { live: true, initialEtag: etag, initialCursor: cursor })
      return new Response(body, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          ETag: etag,
        },
      })
    }
    if (url.pathname === "/api/data") {
      const snapshot = await store.getSnapshot()
      if (req.headers.get("if-none-match") === snapshot.etag) {
        return new Response(null, {
          status: 304,
          headers: {
            ETag: snapshot.etag,
            "Cache-Control": "no-cache",
          },
        })
      }
      const body = isHead
        ? null
        : JSON.stringify({
            ...store.deltaRecordsSince(url.searchParams.get("since")),
            cursor: snapshot.cursor,
            cost: snapshot.cost,
            updatedAt: snapshot.updatedAt,
          })
      return new Response(body, {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          ETag: snapshot.etag,
          "Cache-Control": "no-cache",
        },
      })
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
