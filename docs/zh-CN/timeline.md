# 时间轴 / 按次日志 — 设计方案

面向开发者。侧栏聚合见 [design.md](./design.md)。用户指南见 [README.zh-CN.md](../../README.zh-CN.md)。

> **事件名**：本文使用插件内部事件契约（`src/types.ts` 的 `TuiEvent`）：`part` / `message` / `delta` / `tick`。OpenCode 1（`message.part.updated`、`message.updated` …）与 OpenCode 2（`session.text.started`、`session.step.ended` …）的源事件分别在 `v1-map.ts` / `v2/adapter.ts` 中映射到该契约，见 [design.md § 事件映射](./design.md#事件映射)。

**Phase 1（JSONL 落盘）已实现**，默认 `timeline.enabled: false`。Phase 2 侧栏 Timeline 段、Phase 3 指标切换仍未做。

## 目标与非目标

| 目标 | 非目标 |
|------|--------|
| 按时间查看每次 assistant 调用的 token / cache / cost / 命中率 | 替代 OpenCode 平台日志（`~/.local/share/opencode/log`） |
| 区分主 session 与子 session 的调用 | 在 TUI 里实时 `console.log` 刷屏 |
| 本地落盘，便于事后用 jq / 脚本分析 | 上传云端、团队共享 |
| 与现有 `stats.ts` 口径一致（含 summary 与 compaction 跳过规则） | 第一期就做 SQLite、图表、递归子 agent |

## 核心概念

**一条时间轴事件 = 一次 assistant 轮次**。summary 或 compaction 行通过 `skippedForMetrics` 标记。交互指标行与侧栏顶栏 **Hit** 行同源，不是 tool part、不是 user 消息。

```mermaid
flowchart LR
  MSG[AssistantMessage] --> REC[LlmCallRecord]
  REC --> MEM[内存 ring 最近 N 条]
  REC --> JSONL[JSONL 追加写]
  MEM --> UI[侧栏 Timeline 段 可选]
```

| 字段 | 来源 |
|------|------|
| 时间排序键 | `time.completed ?? time.created`（已有 `timingFromAssistantMessage`） |
| 是否计入 Hit 趋势 | `summary !== true`、`agent !== "compaction"` 且 `input + cache.read > 0` |
| 会话累计 | 使用带 interactive-message predicate 的 `aggregateSessionFromMessages` |

## 数据模型

```typescript
/** 单条记录；JSONL 一行一个 */
export type LlmCallRecord = {
  schema: 1
  /** 写入者标识（本插件为 "opencode/<version>"；pi / dsh 共用同一目录） */
  producer?: string
  /** 写入时间（ISO 8601，含时区），非 LLM 时间 */
  recordedAt: string
  /** 所属 session */
  sessionId: string
  /** 主 session id；子 session 时与 sessionId 不同 */
  rootSessionId: string
  scope: "main" | "child"
  /** OpenCode message id；SDK 若无则用稳定合成键，见下文 */
  messageKey: string
  modelId: string
  providerId?: string      // 记录时的 provider id（旧日志可能缺失）
  created: string
  completedAt?: string
  durationMs?: number
  isComplete: boolean
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  /** ACP 多步回合的正数单步上下文窗口占用（`input + cache.read + cache.write`，用于 >200k 分档定价） */
  contextTokens?: number
  cost: number
  /** 单轮 cache 命中率 0–100；无分母时为 null */
  hitPercent: number | null
  /** compaction / summary 消息 */
  skippedForHit: boolean
  /** compaction / summary 消息；原始行仍可保留 */
  skippedForMetrics: boolean
  ttftMs?: number          // 首 Token 延迟（firstPartTime - created）
  ttftSource?: "sdk" | "tui"  // TTFT 数据来源
  tps?: number             // 每秒 Token 数（(output + reasoning) / genTime * 1000）
  tpot?: number            // 每个输出 Token 耗时（毫秒）(genTime / (output + reasoning - 1))
  itlP50?: number          // 流式 chunk 间延迟 P50（毫秒）
  itlP90?: number          // 流式 chunk 间延迟 P90（毫秒）
  itlCount?: number        // 采样的 chunk 间隔数
  finish?: string          // 完成原因（如 "stop", "tool-calls", "error"）
  toolDurations?: ToolDurationRecord[]  // 来自 src/tool-timing.ts
}
```

**`toolDurations`（各工具执行耗时）**

可选数组，记录该 assistant 轮次内已完成的 tool 调用。每个 tool 调用归属于触发它的 assistant 消息（按 `messageID` 匹配）。单条 assistant 消息可能触发多个 tool 调用（并行或串行），均记录在同一 `toolDurations` 数组中。

来自 `part` 事件中 tool part 的 `running → completed` 或 `running → error` 转换。当 timeline 未开启、本轮无 tool、或 part 事件丢失时省略（与 TTFT 不同，**无** `api.state.part()` 回填）。`summary` 字段受 `timeline.toolSummary` 配置控制。

| 字段 | 说明 |
|------|------|
| `tool` | 工具名（如 `bash`、`read`、`grep`） |
| `summary?` | 隐私安全的摘要提示（见下表） |
| `durationMs` | part `state.time.start` 到 `state.time.end` 的墙钟耗时（优先 SDK 时间戳） |

**`summary` 提取规则**（已截断保护隐私；完整数据在 OpenCode sessions DB 中）：

| 工具 | 来源 | 示例 |
|------|------|------|
| `bash` | `command`（最长 60 字符） | `git add scripts/... && git commit --ame...` |
| `read`/`write`/`edit` | `filePath` 仅文件名 | `timeline-dashboard.ts` |
| `grep`/`glob` | `pattern`（最长 60 字符） | `TODO.*fix` |
| `webfetch` | hostname + pathname（去掉 query，最长 80 字符） | `example.com/api/data` |
| `task` | `description`（最长 60 字符） | `Find auth implementations` |
| `websearch` | `query`（最长 60 字符） | `OpenCode plugin API` |
| `lsp_*` | `filePath` 仅文件名（`lsp_diagnostics`、`lsp_symbols` 等） | `main.ts` |
| `question` | 首项 `header`，否则 `question`（最长 60 字符） | `Choose color` |

其他工具：仅写 `tool` 名；无 `summary`。

**隐私提示**：`bash` 命令可能包含凭据、令牌或敏感文件路径。summary 仅截断到 60 字符，不做脱敏处理。使用 `toolSummary.bash: false` 可在保留其他工具摘要的同时排除 bash 命令内容。

仅包含已到 `completed` 或 `error` 的工具；仍在 `running` 的不写入。若漏收 `running` 事件，会用终态事件上的 `state.time.start` 作为起点。若无法确定有效起点，该工具不会写入 `toolDurations`（避免错误时长）。

**内存 tracker（`toolTiming` 与 `firstPartTime`）**

`src/tool-timing.ts` 与 `src/itl-tracker.ts` 由 `PluginRuntime`（`src/plugin-runtime.ts`）在插件生命周期内持有，各自跨已访问 session 共享 200 条上限。assistant 消息完成（`msg.time.completed`）时，`PluginRuntime` 会统一调用两者的 `markComplete()`（无论 timeline 是否写入）：`itlTracker` 释放原始采样数组、仅保留预计算分位数以保证重放去重一致，两个 tracker 都在淘汰时优先回收已完成条目而非活跃/进行中的慢消息（全活跃时回退 LRU）。收到 `message-removed` 时通过 `delete()` 立即清理对应条目。

`firstPartTime`（`src/first-part-time.ts`）同样在整个插件生命周期内保留，对所有访问过的 session 共享全局 500 条 FIFO 上限。条目被淘汰后，`generationDurationMs`（`src/message-timing.ts`）会静默回退为 `completed - created`（将 TTFT 计入速度分母），侧边栏 TTFT 显示 `—`。

**`ttftMs` null 处理**

某条消息未捕获到首 part 时间时，`ttftMs` 可能缺失。侧边栏 **首Token** 使用同一 tracker，**不依赖** `timeline.enabled`；JSONL 仅在开启 timeline 落盘时写入 `ttftMs`。

捕获顺序（见 [ttft-hybrid.md](./ttft-hybrid.md)）：

1. `part` 事件 — `text` / `reasoning` 的 `part.time.start`（SDK）
2. `delta` 事件 — 首个 `text` / `reasoning` 增量上的 `Date.now()`（TUI）
3. `message` 事件 — 仍缺失时扫描 `api.state.part()` 取最早有效 `time.start`
4. 仅 V2：在 `message` 之前，把 store 行里带时间的 part 重放成 `part` 事件——这是插件热重载打断流式时的兜底（语义同来源 1，只是晚到；text part 在 store 里不带时间）

全部失败时（如本地模型无 parts）省略 `ttftMs` — 部分 provider 下的预期行为。

**`ttftSource`（TTFT 数据来源）**

| 来源 | 描述 | 可靠性 |
|------|------|--------|
| `"sdk"` | `part.time.start` — SDK 收到首个流式 chunk 时的 `Date.now()`（来自 `part` 事件或 `api.state.part()` 扫描） | ✅ 最精确（不含本地 IPC/事件循环延迟） |
| `"tui"` | 首个 `delta` 事件的 `Date.now()` | ✅ 宿主正常投递流式增量时可用 |

**优先级逻辑**：优先 SDK 端；一旦已有 SDK 端记录则不被 TUI 端覆盖。无效时间戳（`start <= created`）会被丢弃。

**`messageKey`（去重键）**

1. 优先：`message.id` / `messageID`。
2. 回退：`${sessionId}:${created}:${modelID ?? ""}`。

**流式与落盘**

- **内存**：每次被接受的 `handleMessage` 追加到 `collector.memoryRecords()`（受 `maxMemoryRows` 限制）。
- **落盘**：默认仅 `isComplete === true` 时 append；`flushIncomplete: true` 时也写未完成行。

## 从消息构建记录

事件驱动路径（`plugin-runtime.ts` → `timeline/collector.ts`）：

> **生命周期：** `PluginRuntime` 在 `plugin.tsx` 中按 `TuiApi` 创建一次，因此切换 session 或侧边栏卸载期间（如回到 Home 新会话界面）事件采集仍持续运行。后台 session 通过 `api.state.session.get(sid)` 解析父链：已确认为根 session（无 `parentID` 或为空字符串）记为 `scope: "main"`，父链可确认到达根节点的子 session 记为 `scope: "child"`，无法确认的 session（缓存缺失、中间祖先缺失、环/自环或超过 8 跳）会跳过，不会写入错误的 `rootSessionId`。（缓存缺失时的有界异步补查队列作为后续 follow-up。）

1. `message` 事件携带一条 assistant `Message`。
2. `handleMessage(sessionID, msg)` 判定 scope（`sessionID === root` 为 `main`，在 `childIds` 内为 `child`，否则经由 `getParentId` 三态父链查询）。
3. `src/timeline/records.ts` 的 `assistantMessageToRecord()` 生成一条 `LlmCallRecord`（TTFT 来自 `firstPartTime`，工具耗时来自 `toolTiming`）。
4. `timeline.enabled` 且满足 flush 规则 → append 一行 JSONL。

记录规则（`assistantMessageToRecord`）：

- 只处理 `role === assistant`。
- `skippedForHit = !isInteractiveAssistantMessage(msg)`。
- `skippedForMetrics = msg.summary === true || msg.agent === "compaction"`。
- `hitPercent` 与 `computePerCallHitTrend` 单条算法一致。
- 子 session：对 `childIds` 中的 `sessionID` 同样走 `handleMessage`（v1 不做批量合并排序）。

时间轴收集与侧栏过滤相互独立。`logSummaryMessages: true` 时，summary 和 compaction 行仍写入 JSONL，并标记 `skippedForMetrics: true`。这些行不会改变命中率、token、速度、费用、节省或 TTL 指标。

## 存储

**默认路径（可配置）**

```
~/.local/share/opencode/logs/cache-hit/
  timeline-2026-05-31.jsonl       # 按本地日历日一个活跃文件
  timeline-2026-05-31.jsonl.1     # 当日超过 rotateMaxBytes 时链式备份
```

所有主/子 session 的调用写入**同一天**的同一文件；用行内 `rootSessionId` / `sessionId` / `scope` 筛某场对话。跨日自动切到新文件名。

`dir` 非空时可改到例如 `~/my-logs/`，支持 `~/` 展开为 home 目录。

推荐 **JSONL** 第一期：实现简单、`tail -f` / `jq` 友好；SQLite 留给第二期索引查询。

**与旧版**：曾用 `<rootSessionId>.jsonl` 按主会话分文件；现改为按天。旧文件不会被自动迁移，可手动删除或保留。

**配置**（并入 `cache-hit.config.json` 的 `timeline` 段）：

```json
{
  "timeline": {
    "enabled": false,
    "dir": "",
    "flushIncomplete": false,
    "logSummaryMessages": true,
    "maxMemoryRows": 50,
    "maxLinesPerFile": 100000,
    "rotateMaxBytes": 16777216,
    "retainRotated": 5,
    "maxAgeDays": 30,
    "maxLogFiles": 20,
    "toolSummary": {
      "allTools": true,
      "bash": false
    }
  }
}
```

上表为 **example 推荐值**；代码默认见下表（`enabled: false`，轮转项为 `0`）。

| 字段 | 代码默认 | 说明 |
|------|----------|------|
| `enabled` | `false` | 关闭时零 IO，不影响侧栏 |
| `dir` | `""` | 空则用 `~/.local/share/opencode/logs/cache-hit` |
| `flushIncomplete` | `false` | 是否在未完成时写 JSONL |
| `logSummaryMessages` | `true` | 是否记录 summary 行 |
| `maxMemoryRows` | `50` | TUI 内存中保留条数（全量仍可从文件读） |
| `maxLinesPerFile` | `0` | 活跃文件只保留最后 N 行（`0` = 不限） |
| `rotateMaxBytes` | `0` | 活跃文件 ≥ 该字节数时滚到 `.jsonl.1`（`0` = 关闭） |
| `retainRotated` | `5` | 同日大小轮转保留的**备份**个数（不含正在写的活跃文件） |
| `maxAgeDays` | `0` | collector **启动时**删除超 N 天的 `timeline-*.jsonl*` |
| `maxLogFiles` | `0` | 日志目录内 `timeline-*.jsonl*` 总数上限（每个 `.1` 单独计数） |
| `toolSummary` | `{ allTools: true, bash: false }` | 控制各工具摘要记录（见下方说明） |

**`toolSummary`** 控制 `toolDurations[].summary` 是否填充。工具耗时（`tool` + `durationMs`）始终记录；仅隐私敏感的 `summary` 字段受此开关控制。

| 值 | 行为 |
|----|------|
| `true` | 所有工具记录摘要 |
| `false` | 不记录摘要；仅写 `tool` + `durationMs` |
| `{ allTools, bash?, read?, ... }` | 按工具控制 |

**按工具对象键**：`allTools`（未列出工具的默认值）、`bash`、`read`、`write`、`edit`、`grep`、`glob`、`webfetch`、`websearch`、`task`、`question`。布尔值覆盖对应工具的 `allTools` 设置。

**推荐**：设置 `bash: false` 以防止可能包含凭据或令牌的命令内容被记录：

```json
{ "toolSummary": { "allTools": true, "bash": false } }
```

**写入流程**（`src/timeline/writer.ts` + `rotation.ts`）

1. 可选 `rotateMaxBytes`：写**前**若当日活跃文件 ≥ 阈值 → 链式 rename（见 § 轮转与清理）。
2. `appendFile` 一行 JSON。
3. 可选 `maxLinesPerFile`：写**后**读回活跃文件，只保留最后 N 行（**删行**，不生成 `.1`）。
4. 事件驱动：`message` 事件 → `handleMessage()` → fire-and-forget `appendFile`。无轮询；单进程内 `handleMessage()` 用有界 FIFO Map（上限 4,096 条，`dispose()` 时清空，`resetForRootChange()` 保留）按已完成 `messageKey` 记录最近一次写入的内容指纹（不含 `recordedAt`）：写入成功后的内容完全相同的重复完成事件会被跳过，而前一次写入尚未完成时的并发重复事件、携带新字段的完成更新（例如后到的 `ttftMs` 或修正后的 `tokens` / `cost` / `finish`）以及 `flushIncomplete: true` 的流式 flush 仍可能追加写入。**读取端**（`timeline-dashboard.ts`、`plot-hit-rate.ts` 与 `src/timeline/reader.ts`，共用 `src/timeline/dedupe.ts` 的 `mergeRecordInto`）按 `messageKey` 折叠重复行，保留最新 `recordedAt` 的记录且不允许未完成行覆盖已完成行。

## 轮转与清理

### 同日大小轮转（`rotateMaxBytes` + `retainRotated`）

仅作用于**当天**活跃文件 `timeline-YYYY-MM-DD.jsonl`。写下一条记录**之前**检查大小。

```
活跃 (将满)  →  rename →  .1
原 .1        →  rename →  .2
原 .N        →  删除（当备份数已达 retainRotated 且再次轮转时）
然后新建空的 活跃 文件，继续 append
```

| `retainRotated` | 当日最多占用（约） |
|-----------------|-------------------|
| `5`（默认 / example） | 活跃 + `.1`…`.5` ≈ 6× `rotateMaxBytes` |
| `1` | 活跃 + `.1` ≈ 2× `rotateMaxBytes` |
| `0` | 满则**删掉**活跃文件，不保留备份 |

再满时最老备份**整文件删除**，更早的调用不可恢复。同时注意 `maxLogFiles`（每个备份各占 1 个文件槽）；繁忙日 + `retainRotated: 5` 时更易触达目录文件数上限。

### 行数截断（`maxLinesPerFile`）

写**后**对**当日活跃文件**原地重写，只留最后 N 行；**不会**把删掉的行挪到 `.1`。

与 `rotateMaxBytes` 同时开启时，通常**先碰到字节上限**（当前记录约 500B/行，16MB ≈ 3.4 万行，远小于 example 的 10 万行）。

### 目录清理（collector 启动时一次）

1. `maxAgeDays`：删除 mtime 超过 N 天的所有 `timeline-*.jsonl*`。
2. `maxLogFiles`：若仍多于 N 个文件，按**日志时间先后**删到剩 N 个：先删文件名里**最早日期**的；同一天先删 `.5`、`.4`…再删活跃文件（与 mtime 无关，避免 `touch` 误留旧日文件）。

**不匹配**旧版 `<rootSessionId>.jsonl`，不会自动删；可手动清理。

### 跨日

午夜后自动写入新文件名；昨日文件保留，直至上述清理策略删除。

### 收集

- `message` 事件携带完整 `Message` 对象。collector 直接订阅事件——无轮询，单进程内通过有界 FIFO Map 对内容完全相同的已完成 `messageKey` 快照去重（更新后的完成快照、`flushIncomplete: true` 流式写入或多进程并发的重复 `messageKey` 行在读取端折叠，见 § 写入流程）。
- 切换主 session：`PluginRuntime` 通过 `bindSession()` 绑定当前挂载的 sidebar（owner-checked unbind 避免重挂交叠时互相覆盖），不再在切换 root 时调用 `resetForRootChange()`（该方法仅保留在 `TimelineCollector` 接口上供测试/手动清理）。`toolTiming`、`itlTracker` 与 `firstPartTime` 在插件生命周期内跨 session 保留（`toolTiming`/`itlTracker` 各自 200 条 completed-first LRU 上限，`firstPartTime` 500 条 FIFO 上限——`firstPartTime` 条目被淘汰后 `generationDurationMs` 回退为 `completed - created`，侧边栏 TTFT 显示 `—`）；新 session 的事件自然到达。**`timeline` 配置**（含 `enabled`、`toolSummary`、`dir`）在切换主 session 时从 `cache-hit.json` 重读，与 `display` / `cacheTTL` / `dynamicPricing` / `cost` 相同；同 session 内改配置且不切换 session 时需重载插件才生效。
- 重启安全：启动前的消息已在上次 session 中写入 JSONL。当 `timeline.enabled` 为 `true` 且会话加载返回的历史缺少非输入用量（例如无 token 的 ACP 历史回放、纯输入回放 stub，或无 token 历史回放与新轮次混合）时，`PluginRuntime.reconcileSessionHistory()` 会通过 `timeline/reader.ts`（按 `(filePath, mtimeMs, size)` 缓存已解析文件，并跳过新建空会话以及仅含中断/报错轮次的常规会话）读取 `timeline-*.jsonl*`，直接并入 `reconcileStickyHistory()`（不伪造 `pending` 标记，确保离线删除在完整快照下不会复活）并恢复缺失的 TTFT；其余正常会话不扫描。

## 运行时接入

```mermaid
sequenceDiagram
  participant E as message event
  participant R as plugin-runtime
  participant C as timeline/collector
  participant W as timeline/writer

  E->>R: { info: AssistantMessage }
  R->>C: handleMessage(info.sessionID, info)
  alt assistant and complete
    C->>W: append JSONL（fire-and-forget）
  end
```

- **与 `child-session-sync` 分工**：子 id 列表仍由 `session.list` 负责；时间轴同时记录当前活跃 main/child session 以及经 `getParentId` 确认归属的后台 session。
- 无 debounce，无轮询。**作用域**：当前 TUI root session + 其子 session，以及 `state.session.get` 可确认父链的后台 session。

## UI（分阶段）

### Phase 1 — 仅落盘（推荐先做）

- 无侧栏改动；用户 `tail -f` / `jq` 分析。
- 文档示例：

```bash
LOG=~/.local/share/opencode/logs/cache-hit/timeline-$(date +%Y-%m-%d).jsonl
tail -f $LOG
# 时间字段为 ISO 8601 含本地时区（如 "2024-05-30T08:00:00.000+08:00"）
jq -r 'select(.rootSessionId=="YOUR_ROOT") | [.created,.scope,.hitPercent,.cost]|@tsv' $LOG
```

**画图 / 分析（可选脚本）** — 见 [scripts/README.md](../../scripts/README.md)：

```bash
python3 -c "import json,sys; r=[json.loads(x) for x in open(sys.argv[1]) if x.strip()]; h=[x['hitPercent'] for x in r if x.get('hitPercent') is not None]; print(f\"{len(r)} calls, avg hit {sum(h)/len(h):.1f}%\")" $LOG

bun scripts/plot-hit-rate.ts $LOG -o /tmp/hit.svg
bun scripts/plot-hit-rate.ts $LOG --by-root -o /tmp/hit-multi.svg

# 交互式 HTML 仪表盘（筛选、Chart.js）；加 --open 才会打开浏览器
# 读取 ~/.config/opencode/opencode.json / opencode.jsonc（若存在）及 cache-hit.json 中的
# dynamicPricing 规则重算成本——注入为 `dynCost`，与原值不同时以 ≈ 展示并计入图表/合计
bun scripts/timeline-dashboard.ts --open

# 实时 HTTP 服务模式（支持手动/定时刷新，可直接走 SSH 端口转发；默认 127.0.0.1:8787）
bun scripts/timeline-dashboard.ts --serve
```

当 OpenCode 上报 `msg.cost: 0`（如未定价的 ACP 后端）且 `dynamicPricing` 对该模型显式配置了单价时，collector 也会在写入 JSONL 时直接按 USD 计算并填充 `cost`。

默认日志目录与插件 `timeline.dir` 一致（`~/.local/share/opencode/logs/cache-hit/`）。

仪表盘的 Per-Call 表格新增 **Producer** 列与筛选器：`opencode/<version>`、`pi`、`dsh` 写入同一目录时仍可区分（没有该字段的旧记录显示为 `unknown`）。筛选面板还提供 **All / Last N days** 范围预设、配合自定义日期使用的 **`< Today >`** 单日切换器、位于 **Model** 之前的独立 **Provider** 筛选器（缺失 `providerId` 回退为 `unknown`）、独立成行且带一键清空按钮的搜索栏，以及带生效条件计数的右上角 **Reset** 按钮。

摘要区在筛选面板与 **Model Mix** 之间还提供 **Activity Heatmap** 日历热力图，按 53 周 GitHub 风格展示每日活动，并支持 **Tokens / Calls / Cost / Hit %** 指标切换；随分面与搜索条件更新，自动淡化当前日期范围之外的格子，点击任意一天即可筛选到该日（再次点击恢复 `All`）。

紧邻下方的 **Model Mix** 面板按总 token 占比（input + output + reasoning + cache read + cache write）对模型排序，每个模型显示占比条、百分比和紧凑 token 数；随当前筛选条件更新。

### Phase 2 — 侧栏「Timeline」折叠段

- 在 `widget.tsx` 增加 `TuiSection`，展示最近 `maxMemoryRows` 条（窄屏每行一条）：
  - `HH:mm:ss · main · 99.2% · ¥0.02`
  - `HH:mm:ss · child …abc · 85.0% · 12k tok`
- 不打开文件即可扫一眼；点击/快捷键打开文件路径（若 OpenCode 支持 `open` 再议）。

### Phase 3 — 指标切换联动

- 与 design 里「累计 / 最近 N 轮」共用 `assistantMessageToRecord` / 事件流：
  - `window: "session" | "last1" | "lastN"`
  - 侧栏 Hit 行可选显示「最近一轮」而非「最后一条非 summary」（与 JSONL 一致）。

## 与现有模块关系

| 模块 | 关系 |
|------|------|
| `message-timing.ts` | 提供 `created` / `completed` / `formatTimingShort` |
| `first-part-time.ts` | TTFT tracker（侧边栏 + JSONL 共用） |
| `itl-tracker.ts` | ITL chunk 间隔 tracker（侧边栏事件 → JSONL 分位数） |
| `token-speed.ts` | 纯速度/TPOT 计算（`computeTokenSpeed`、`computeAvgTokenSpeed`、`computeTokenTpotMs`、`computeAvgTokenTpotMs`） |
| `streaming-state.ts` | 流式 phase 与 **实时** 窗口（`measureStreamingNow`） |
| `stats.ts` | 抽出共享 `perMessageHitPercent(msg)`，供 `computePerCallHitTrend` 与 `assistantMessageToRecord` 共用 |
| `timeline/reader.ts` | 惰性从 JSONL 恢复冷启动会话用量与 TTFT |
| `plugin-runtime.ts` | 持有插件生命周期内的事件订阅、`stickyStore`、各 tracker 与 `createTimelineCollector` |
| `sidebar-host.tsx` | 将响应式 UI 状态与 `child-session-sync` 绑定到 `PluginRuntime` |
| `plugin.tsx` | 按 `TuiApi` 创建 `PluginRuntime`（V2 卸载时 dispose） |

## 测试

| 用例 | 文件 |
|------|------|
| `assistantMessageToRecord` 字段与 hitPercent | `tests/timeline-records.test.ts` |
| first-part tracker | `tests/first-part-time.test.ts` |
| ITL tracker | `tests/itl-tracker.test.ts` |
| 合成 `messageKey`、完成才 flush | `tests/timeline-writer.test.ts`（临时目录） |
| reader 回读与 TTFT 恢复 | `tests/timeline-reader.test.ts` |
| collector 注入 tracker | `tests/timeline-collector.test.ts` |

## 风险与约束

| 风险 | 缓解 |
|------|------|
| 流式写盘过多 | 默认仅 `isComplete` 落盘（`flushIncomplete: false`） |
| 无 message id | 合成键 + 完成时覆盖内存 |
| 子 agent 嵌套 | 第一期只 `scope: child` 平铺；递归列入 Phase 4 |
| 磁盘膨胀 | `maxLinesPerFile` / `rotateMaxBytes` / `maxAgeDays`（已实现） |
| SDK 字段变更 | `schema: 1`；迁移时新文件或兼容读取 |

## 实施顺序（建议）

1. `timeline/records.ts` + 测试 + `stats` 抽取单条命中率  
2. `timeline/writer.ts` + config + `sidebar-host` 接入（**enabled: false 默认**）  
3. README 一段：如何开启、JSONL 路径、jq 示例  
4. Phase 2 侧栏 Timeline 段（可选）  
5. SQLite / 图表（远期）

## 示例 JSONL 行

```json
{"schema":1,"producer":"opencode/1.0.0","recordedAt":"2024-05-30T08:00:00.000+08:00","sessionId":"sess_main","rootSessionId":"sess_main","scope":"main","messageKey":"sess_main:m1","modelId":"deepseek/v4","created":"2024-05-30T07:59:50.000+08:00","completedAt":"2024-05-30T08:00:00.000+08:00","durationMs":10000,"isComplete":true,"input":1200,"output":80,"reasoning":0,"cacheRead":38000,"cacheWrite":0,"cost":0.012,"hitPercent":96.9,"skippedForHit":false,"skippedForMetrics":false,"ttftMs":944,"ttftSource":"sdk","tps":8.83,"tpot":114.63,"itlP50":12,"itlP90":15,"itlCount":5,"finish":"stop"}
```

---

维护说明：design.md「未来方向」中与按次日志相关的条目以本文 Phase 状态为准。
