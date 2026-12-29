# opencode-cache-hit

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

OpenCode **TUI 侧边栏插件**：展示 prompt cache 命中率、token 用量与成本；**主 session + 子 agent** 同屏汇总（默认独立使用）。可选与 [opencode-visual-cache](https://www.npmjs.com/package/opencode-visual-cache) 共存。

> [!IMPORTANT]
> **1.0.0 是首个稳定的 OpenCode 2 版本，要求内置 OpenTUI `>=0.6.6`。** OpenCode 1 已**不再获得官方支持**：V1 入口仍保留在 bundle 中，**可能仍能使用**，但仅尽力兼容且未经测试。如仍在使用 OpenCode 1，请固定到 `0.7.x`。

**语言：** [English](README.md) · 简体中文（本页）· [文档索引](docs/README.md)

![Cache Hit 侧边栏](docs/assets/cache-hit-panel.v4.zh.png)

### Timeline 仪表盘 — `bun scripts/timeline-dashboard.ts --serve`

![Timeline 仪表盘](docs/assets/cache-hit-dashboard.png)

## 项目意图

[opencode-visual-cache](https://www.npmjs.com/package/opencode-visual-cache) 已经很好地覆盖**主 session** 的 cache 可视化（Token 分布、节省估算、斜杠命令配置等）。本项目的存在是因为其范围无法满足以下几种实际工作流：

1. **子 agent 可观测性** — OpenCode 会为 Task / explore agent 创建子 session；你需要**汇总**各子会话的 cache、token 和费用，而非仅主线程。
2. **一场对话一块面板** — 主 session 的命中率/token/费用**与**可折叠 **Agents** 段（子 agent 汇总）同屏展示。
3. **离开 TUI 的分析** — 可选 **timeline JSONL**（每 assistant 轮次），用于绘图、jq 对账，无需扒取平台日志。
4. **可复用 TUI 组件** — `src/tui-panel/` 被提取出来，方便其他侧边栏插件复用与 visual-cache 相同的布局语言。

后续规划（侧栏 Timeline 段、指标窗口、嵌套子 agent）见 [docs/zh-CN/timeline.md](docs/zh-CN/timeline.md) 和 [docs/zh-CN/design.md](docs/zh-CN/design.md)。

## 致谢

本插件**并非** opencode-visual-cache 的一部分。其侧栏布局、面板组件（`src/tui-panel/`）及共存策略**大量借鉴**自 [opencode-visual-cache](https://www.npmjs.com/package/opencode-visual-cache)。visual-cache 关注**主 session 上下文 / token 分布**；cache-hit 关注**按轮次指标和子 agent 汇总**。

**缓存存活时间**功能（显示已缓存时长 + 颜色状态）借鉴自 [opencode-cache-timer](https://github.com/nero-sensei/opencode-cache-timer)（作者：nero-sensei）。原插件提供独立侧边栏倒计时；本插件将该概念直接集成到 cache-hit 面板中。

**工具调用 TTFT 回退**（当无 text/reasoning 流式 part 时，以 `tool.pending` 作为首次响应时间）借鉴自 [oc-tps](https://github.com/Tarquinen/oc-tps)（作者：Tarquinen），该插件率先在 OpenCode 生态中正确处理了 `finish=tool-calls` 的 TTFT 计量。

## 功能一览

- **命中率**：session 级累计命中率（可用时基于 DB 聚合）+ **单轮**命中率与趋势（↑ / ↓ / `-`）
- **Token 明细**：缓存读 / 写 / 未命中 / 输出（对齐 visual-cache 的行布局）
- **费用**：按消息使用对应模型单价；展示读取节省、写入溢价和缓存净值；支持多币种配置（`USD` / `CNY` / `EUR` / `GBP` / `JPY`）与**动态计价**（DeepSeek 高峰/空闲、`context_over_200k` 上下文分档）
- **子 agent**：**Agents** 段仅汇总**子 session**（UI 有范围标注）；每行显示模型名 + session ID 后缀，**label 按厂商近似品牌色**，金额为灰色
- **主 + Agents**：主块始终显示；有子 agent 时出现可折叠的 **Agents** 段
- **模型 lineage**：按 provider/model 分桶；模型切换显示 `switch` 或 `warming`，不跨模型比较趋势
- **缓存 TTL**：当前及最近模型 lineage 使用独立计时器
- **压缩过滤**：`summary: true` 和 `agent: "compaction"` 不会改变交互指标
- **可折叠段落**：Detail / Model / Models（以及 Agents）；主题自适应的命中率条颜色
- **国际化**：`display.lang` — `en` / `zh` / `auto`（配置文件，暂无斜杠命令）
- **时间轴**（可选）：按天 JSONL，每 assistant 轮次一条，可用于 `jq` / 脚本分析

## 与 [opencode-visual-cache](https://www.npmjs.com/package/opencode-visual-cache) 对比

**默认独立使用**（主 session + 子 agent 同面板）。布局借鉴 visual-cache，**不依赖**该插件。

| | visual-cache | opencode-cache-hit |
|---|----------------|-------------------|
| 主 session 上下文 / token **分布**估算 | 有 | 无（使用 visual-cache） |
| 按角色 token 分布（system / tools / …） | 有 | 无 |
| 缓存**节省**估算 | 有 | 有（从 provider 定价计算） |
| 模型**百万 token** 单价 | 有 | 有（从 SDK provider 配置读取） |
| **斜杠命令**（`/cache-lang`, `/cache-currency`, …） | 有 | 仅配置文件 |
| 折叠状态持久化（`api.kv`） | 有 | 仅内存（不持久） |
| **已加载 skill** 面板 | 有 | 无 |
| **子 agent** 会话汇总 | 无 | **有** |
| **合并**命中率（主 + 子） | 无 | 有子 agent 时显示 |
| 按次 **JSONL** 导出 | 无 | 可选 `timeline` |

## 快速开始

### 方式 A：OpenCode 命令面板（推荐）

`Ctrl+P` → 输入 **install plugin** → 按 `Tab` 切换范围为 **global**（默认是 local）→ 输入 `opencode-cache-hit@latest` → 回车。

全局插件安装到 `~/.cache/opencode/packages/opencode-cache-hit@latest/`。在 `~/.config/opencode/cache-hit.json` 创建配置（所有字段均可选）：

```jsonc
{
  "currency": "CNY",
  "costUnit": "USD",
  "rate": 6.77
}
```

### 方式 B：手动

创建或编辑 `~/.config/opencode/tui.json` / `tui.jsonc`：

```jsonc
{
  "$schema": "https://opencode.ai/tui.json",
  "plugin": ["opencode-cache-hit@latest"]
}
```

本地开发：将 npm 名称替换为 checkout 的绝对路径，例如 `"/path/to/opencode-cache-hit"`。V2 对目录安装会解析 `<dir>/server` 与 `<dir>/tui`；根目录的 `server.ts` / `tui.ts` 垫片覆盖这两个路径，其中 `tui.ts` 转发到构建产物 `dist/tui.js`，因此请先执行 `bun run build`（安装时 `prepare` 会自动构建）。V1 解析 `exports["./tui"]`，缺失时回退到包根目录的 `index.tsx`。

### OpenCode 2

V2 不再读取 `tui.json`：把插件写进 `opencode.json` 的 `plugins`（或 CLI 专用的 `cli.json`）即可，CLI 会自动加载其中的 TUI 部分。`cache-hit.json` 配置、侧边栏和 JSONL timeline 行为完全一致。

```jsonc
// ~/.config/opencode/opencode.json
{
  "plugins": ["opencode-cache-hit@latest"]
}
```

迁移到 V2 的注意事项（插件 API、server API、`tui.json` → `cli.json`）见 [V2 迁移指南](https://opencode.ai/v2/docs/migrate-v1)。

V2 的插件运行在 **OpenCode 内置的 OpenTUI 运行时**上，因此本包要求 **OpenTUI `>=0.6.6`**（见 `package.json` 的 peers）。用旧版 OpenTUI 构建的插件会因 `OPENTUI_FORCE_WCWIDTH` 环境变量重复注册而加载失败。空的 `exports["."]` server 入口让包可以从 `opencode.json` 加载，V2 才会报告 `features.tui` 并挂载侧边栏。

本地 checkout（或尚未发布的特性分支）：把 `plugins` 指向目录而不是 npm 包名，然后**完全重启** OpenCode：

```jsonc
{
  "plugins": ["./plugins/opencode-cache-hit"]
}
```

复制 `cache-hit.config.example.json` → `~/.config/opencode/cache-hit.json`（推荐）或放在插件根目录旁。更改插件代码或配置后**重启 OpenCode**。

| 安装方式 | 更新后 |
|----------|--------|
| 本地 `./plugins/...` | 完全重启 |
| npm `@latest` | 重启；如果 UI 未更新，删除 `~/.cache/opencode/packages/opencode-cache-hit@latest` |

加载失败：`~/.local/share/opencode/log/`（搜索 `cache-hit` 或 `failed to load tui plugin`）。

## 配置

配置文件支持 JSONC（行注释、块注释、尾逗号）。`cache-hit.config.example.json` 保持严格 JSON，便于 jq、编辑器等外部工具使用。

### 成本展示（USD → CNY 示例）

```json
{
  "currency": "CNY",
  "costUnit": "USD",
  "rate": 6.77
}
```

| 字段 | 含义 |
|-------|-------|
| `costUnit` | `msg.cost` 的币种（通常为 `USD`） |
| `currency` | 侧边栏展示币种 |
| `rate` | `costUnit` → `currency` 的汇率 |

`rate` 是**手动维护的快照值**——示例中的 `6.77` 是当时 USD→CNY 的汇率，不会自动更新。省略 `rate` 时回落到内置默认值 6.77，因此只有在展示非 USD 币种且希望汇率准确时才需要设置（可到 [Xe](https://www.xe.com/currencyconverter/)、[Wise](https://wise.com/currency-converter) 或 [OANDA](https://www.oanda.com/currency-converter/) 查询最新汇率）。当无需换算时使用 `"currency": "USD", "costUnit": "USD"`。

支持的展示币种：`USD`、`CNY`、`EUR`、`GBP`、`JPY`（见 `cache-hit.config.example.json`）。暂未实现类似 visual-cache 的 `/cache-currency` 斜杠命令。

### 展示（`display`）

```json
"display": {
  "lang": "en",
  "panelBorder": true,
  "showSpeed": true,
  "speedUnit": "tps"
}
```

| 字段 | 默认 | 含义 |
|-------|---------|------|
| `lang` | `"en"` | `en` / `zh` / `auto` |
| `panelBorder` | `true` | 外框与内边距 |
| `mainHitLabel` | （i18n） | 可选，覆盖 Hit 行标签 |
| `showSpeed` | `true` | 显示/隐藏速度区块 |
| `speedUnit` | `"tps"` | `"tps"`（tok/s）或 `"tpot"`（ms/tok） |

> [!NOTE]
> **1.0.0 变更：** `display.speedUnit` 默认值改为 `"tps"`（0.x 为 `"tpot"`）。如需保持旧单位，请显式设置 `"speedUnit": "tpot"`。

**Agents** 段仅汇总**子 session**，不含主 session（详见 `agentsScopeHint`）。主 session 指标始终在上方块中；折叠 **Agents** 可节省空间。各子 session 行与主块 **Model** 行同源模型名（侧栏窄时会截断）；详见 [docs/zh-CN/design.md](docs/zh-CN/design.md)「子 session 行展示」。

### 模型 lineage 与指标历史

主 Hit、Total Hit 和费用共用同一份 session 级快照：优先使用 DB 级 session 聚合（`session.get`）；只要消息汇总在任一可累加字段上超过它，就说明该聚合已过期，整体改用消息汇总；未超过它的不完整消息子集不会覆盖有效聚合。当前 lineage 只提供模型标识和缓存 TTL，优先取最近一条带 output/cache 等非 input usage 的调用（不足时回退到任意 usage，再回退到 interactive 行），因此无 token 或只有 input 的回放桩不会遮蔽真实模型。assistant 历史显式区分“本地待确认”和“服务端已确认”行：实时 usage 能在回放和会话切换中保留，完整服务端快照会清除已确认但已消失的行，`message.removed` 则立即移除被删除的消息。读取节省、写入溢价和缓存净值按每条消息的 provider/model 单价汇总。可折叠的 **Models** 段分别展示各 lineage 分桶。

插件会从交互指标中排除 `summary: true` 或 `agent: "compaction"` 的 assistant 消息。启用 `timeline.logSummaryMessages` 时，JSONL 仍保留这些行，并标记 `skippedForMetrics: true`。

插件直接请求主 session 历史，最多 10,000 条消息（V2 上 adapter 每次 `message.list` 取 200 条，用 `cursor.next` 翻页直到该上限或历史结束）。当直接请求失败（V2 回退到 TUI 的 store 窗口，V1 回退到 100 条镜像）或返回历史达到 10,000 上限时，面板会显示 `* history truncated`（历史可能不完整）提示。V2 的 store 窗口由宿主一页一页填充，非空窗口无法证明完整，因此一律标记为可能截断；空会话在首次 sync 落地后视为完整。流式速度和 TTFT 使用实时镜像，因此可在调用过程中更新。如果某条消息没有匹配单价，费用行保留 OpenCode 的混合会话费用，不显示不完整的重算结果。

### 时间轴日志（`timeline`，默认关闭）

每 assistant 轮次 → JSONL（tokens、cache、cost、TTFT、各工具 `toolDurations`、`skippedForMetrics`）。详见 [docs/zh-CN/timeline.md](docs/zh-CN/timeline.md)。

> [!NOTE]
> **插件生命周期采集。** 事件采集运行在 `PluginRuntime`（按 `TuiApi` 创建一次）中，因此在切换 session 或侧边栏卸载期间（如回到 Home 界面）仍会持续写入 timeline JSONL。不在当前会话树内的后台 session 通过 `api.state.session.get(sid)` 解析父链；缓存缺失或父链无法确认的 session 会跳过，而不会误记为 `main`。

```json
"timeline": {
  "enabled": true,
  "dir": "",
  "rotateMaxBytes": 16777216,
  "retainRotated": 5,
  "maxAgeDays": 30,
  "maxLogFiles": 20,
  "toolSummary": { "allTools": true, "bash": false }
}
```

| 字段 | 默认 | 含义 |
|-------|---------|-------|
| `enabled` | `false` | 总开关 |
| `toolSummary` | `{ allTools: true, bash: false }` | 控制隐私敏感的 `toolDurations[].summary` 字段（默认安全：bash 关闭）。可用 `true`/`false` 控制全部工具，或 `{ allTools, bash?, … }` 按工具控制。耗时（`tool`、`durationMs`）始终记录。详见 [docs/zh-CN/timeline.md](docs/zh-CN/timeline.md) |
| `dir` | `""` | `logs/timeline-YYYY-MM-DD.jsonl`（插件根目录下） |
| `rotateMaxBytes` | `0` | 同日大小轮转至 `.jsonl.1` |
| `retainRotated` | `5` | 每日保留的轮转备份数 |
| `maxLogFiles` | `0` | 文件数量上限；删除**最早**日志 |

```bash
LOG=~/.config/opencode/plugins/opencode-cache-hit/logs/timeline-$(date +%Y-%m-%d).jsonl
tail -f "$LOG"
# 时间字段为 ISO 8601 字符串，含本地时区（如 "2024-05-30T08:00:00.000+08:00"）
jq -r 'select(.rootSessionId=="YOUR_ROOT") | [.created,.scope,.hitPercent,.cost]|@tsv' "$LOG"
```

轮转与清理：[docs/zh-CN/timeline.md#轮转与清理](docs/zh-CN/timeline.md#轮转与清理)。图表工具：[scripts/README.md](scripts/README.md)。

### 缓存 TTL（`cacheTTL`，默认开启）

显示当前 provider/model prompt cache 已存活时间。每个模型 lineage 使用独立计时器。超过 TTL 时颜色变化：

- 绿色：已存活 < TTL
- 黄色：TTL ≤ 已存活 < 2×TTL
- 红色：已存活 ≥ 2×TTL

```json
"cacheTTL": {
  "enabled": true,
  "providers": {
    "anthropic": "5m",
    "openai": "5m",
    "deepseek": "2h",
    "google": "1h"
  }
}
```

| 字段 | 默认 | 含义 |
|-------|---------|-------|
| `enabled` | `true` | 总开关 |
| `providers` | `{}` | 每个 provider 的 TTL（或 `provider:model`）。可读格式：`30s`、`5m`、`1.5h` |

**内置默认值**（配置中未指定时使用）：

| Provider | 默认 TTL | 来源 |
|----------|----------|------|
| anthropic | 5 分钟 | [Anthropic 文档](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) |
| openai | 5 分钟 | [OpenAI 文档](https://platform.openai.com/docs/guides/prompt-caching) |
| deepseek | 2 小时 | [DeepSeek 文档](https://api-docs.deepseek.com/guides/kv_cache) |
| google | 1 小时 | [Google 文档](https://ai.google.dev/api/caching) |
| xai | 5 分钟 | [xAI 文档](https://docs.x.ai/developers/advanced-api-usage/prompt-caching) |
| minimax | 5 分钟 | [MiniMax 文档](https://platform.minimax.io/docs/api-reference/text-prompt-caching) |
| xiaomi | 5 分钟 | 隐式缓存 |
| qwen | 5 分钟 | 隐式缓存 |
| moonshot | 5 分钟 | 隐式缓存 |

**默认 TTL**：上表未列出的 provider 均为 5 分钟。颜色基于已存活时间与 TTL 的比值：绿色（< TTL）、黄色（TTL–2×TTL）、红色（≥ 2×TTL）。

### 动态计价（`dynamicPricing`，默认开启）

模型单价通常为 OpenCode provider 注册表中的静态 USD/百万 token。部分模型按**时段**计价（DeepSeek V4：高峰为北京时间**周一至周五** 09:00-12:00 / 14:00-18:00，空闲半价；**周末为空闲**），或按**上下文大小**分档（`context_over_200k`，如 GPT-5.6：超过 200k token 单价约翻倍）。

零配置时插件已自动：

- 读取 `state.provider` 中模型的上下文档位（运行时 `tiers` / `experimentalOver200K`，内部归一化），按单步上下文窗口占用（ACP 多步回合优先用正数 `contextTokens`，其余用最新回合 `input + cache.read + cache.write`）与阈值显示对应档位。
- 时段匹配时对 DeepSeek 模型应用内置空闲 0.5× 倍率（高峰仅限工作日，周末落入空闲回退档）。

```json
"dynamicPricing": {
  "enabled": true,
  "timezone": "Asia/Shanghai",
  "schedule": [
    { "level": "peak", "windows": [
      { "start": "09:00", "end": "12:00", "days": [1, 2, 3, 4, 5] },
      { "start": "14:00", "end": "18:00", "days": [1, 2, 3, 4, 5] }
    ] },
    { "level": "offpeak", "windows": [] }
  ],
  "contextThreshold": 200000,
  "providers": {
    "deepseek": {
      "models": {
        "deepseek/deepseek-v4-flash": {
          "multipliers": { "peak": 1, "offpeak": 0.5 }
        }
      }
    }
  }
}
```

| 字段 | 默认值 | 含义 |
|------|--------|------|
| `enabled` | `true` | 总开关。设为 `false` 恢复完全静态计价 |
| `timezone` | `Asia/Shanghai` | 时段匹配所用 IANA 时区（DeepSeek 按北京时间计价）；非法时区回退到默认值 |
| `schedule` | DeepSeek 高峰/空闲 | `{level, windows:[{start,end,days?}]}` 列表；`HH:MM` 格式，支持跨天窗口。`days` 为可选 ISO 星期列表（1=周一 … 7=周日）；省略或 `[]` = 每天。**`windows` 为空的 level 是「回退档」**：任何窗口级未命中时兜底生效（如默认 schedule 的周末） |
| `contextThreshold` | `200000` | 上下文档位的 token 阈值；模型级 `contextThreshold` 优先于 `state.provider` 的运行时档位阈值 |
| `providers` | `{}` | 按 `providerID` → `modelID` 的规则（支持精确匹配或 `*` / `?` glob 通配；精确匹配优先于更具体的 glob 与 `*`） |

单模型规则支持三种形式（显式配置优先于内置 DeepSeek 默认）：

- `cost`：静态单价（`{"input": …, "output": …, "cacheRead": …, "cacheWrite": …, "context_over_200k"?: …}`）。用于在 `state.provider` 缺失单价时（如未上报价格的 ACP / 自定义网关）提供独立定价，或覆盖现有单价而不显示 `peak`/`offpeak` 时段徽标。
- `multipliers`：按时段档对静态价施加系数（如 `{"offpeak": 0.5}`）
- `levels`：各时段档的绝对单价，如 `{"peak": {"input": 0.44, "output": 0.88, "cacheRead": 0.01}, "offpeak": {"input": 0.22, ...}}`。缓存单价可写为扁平 `cacheRead`/`cacheWrite`（或 `cache_read`/`cache_write`），也可写为嵌套 `cache: {"read": …, "write": …}`（两种都接受；同时存在时扁平优先）。默认单位为 **USD/百万 token**（与 `state.provider` 一致）。想用其他币种写价时设 `"currency": "CNY"`：要么与展示币种 `cost.currency` 一致（按 `cost.rate` 换算），要么提供模型级 `"rate"`（USD → 该币种，如 EUR 填 1.08）。无法换算时（无 `rate` 且币种 ≠ 展示币种）向 stderr 告警并按 USD 处理。`multipliers` 是倍率，无币种概念。
- `contextThreshold`：覆盖全局阈值的模型级配置（优先于 `state.provider` 的运行时档位阈值）。

侧边栏单价会在时段边界自动切换（无需轮询）。单价行的 `peak`/`offpeak` 徽标**仅在该模型对当前时段档有定价时**显示（当前档存在于其显式 `levels`/`multipliers` 中，或内置 DeepSeek 默认生效）；纯静态价模型、`cost` 静态规则以及未定价的档（如只配 peak 的模型在 offpeak 时刻）不标注。会话成本在动态规则生效时按每条消息的 provider/model、请求时刻和上下文档位重算；否则使用 OpenCode 自身的 `msg.cost`。如果某条消息没有匹配单价且 OpenCode 上报了非零混合费用，则保留混合 `msg.cost`；若 OpenCode 上报为 `0`（如未定价 provider），仍展示已匹配轮次的重算总费用。读取节省、写入溢价和缓存净值使用相同的逐消息单价。子 agent 行按其**会话创建时刻**（`session.list`）做时段计价。

> [!NOTE]
> **迁移提示（星期感知 schedule）**。schedule 现支持可选 `days` 字段（ISO 星期，1=周一 … 7=周日；省略 = 每天）与「**回退档**」（`windows` 为空的 level）。DeepSeek 官方高峰为**周一至周五**北京时间 09:00-12:00 / 14:00-18:00，周末为空闲。内置默认 schedule 已是星期感知写法，上方示例亦然；**未写 `days` 的旧配置保持原语义——周末仍按高峰计费**。要修复，请为 `peak` 窗口补 `"days": [1,2,3,4,5]`（或改用含 `offpeak` 回退档的新默认 schedule）。若你解析 DeepSeek 模型时配置的 schedule 存在窗口级档但均未写 `days`，插件会向 stderr 输出一次性提示。

**时间轴看板**（[docs/zh-CN/timeline.md](docs/zh-CN/timeline.md)）也会离线重算成本：读取 `~/.config/opencode/opencode.json` / `opencode.jsonc`（若存在）及 `cache-hit.json` 的 `dynamicPricing` 规则，逐条注入 `dynCost`（与原值不同时以 `≈` 展示，并计入图表与合计）。启用 `timeline.enabled` 且 OpenCode 上报 `msg.cost: 0` 时，collector 也会直接将 `dynamicPricing` 解析出的 USD 成本写入 JSONL 的 `cost`。

**刷新 DeepSeek 官方价**：`bun scripts/fetch-deepseek-pricing.ts` 输出可直接粘贴的 `dynamicPricing` 片段（星期感知 `schedule`：peak 仅周一~周五 + offpeak 回退档；`providers` 默认人民币并带 `"currency": "CNY"`，`--usd --rate 6.77` 转美元）。

## 更新

> [!IMPORTANT]
> OpenCode **会把 `@latest` 固定到首次解析的版本，之后永不重新拉取**（[opencode#6774](https://github.com/anomalyco/opencode/issues/6774)、[#25293](https://github.com/anomalyco/opencode/issues/25293)、[#30631](https://github.com/anomalyco/opencode/issues/30631)）。仅**重启并不会**加载更新的 npm 版本。如果你还在跑旧的缓存构建，可能会遇到上游早已修复的崩溃（例如 [#3](https://github.com/zhumengzhu/opencode-cache-hit/issues/3) —— 侧边栏消失并报 `undefined is not an object (evaluating 'config.providers')`）。OpenCode 通过 `@opentui/solid` 为每个插件 slot 包裹了 per-slot `<ErrorBoundary>`（自 v1.17.0 起存在）。SolidJS 组件渲染错误会被捕获并记录到 stderr —— 出错的 slot 静默卸载（无崩溃屏，容易被忽略），TUI 其余部分正常存活。注意：更底层的 opentui/yoga 渲染器错误（如布局阶段故障）仍可能绕过此边界并拖垮整个 TUI。

强制更新：删除缓存目录，然后重装并重启：

```bash
rm -rf ~/.cache/opencode/packages/opencode-cache-hit@latest
```

然后通过 `Ctrl+P` → install plugin 重装并**重启 OpenCode**。

要彻底避免固定问题，可安装**固定版本**而非 `@latest`：

```jsonc
{ "plugins": ["opencode-cache-hit@1.2.0"] }
```

## 兼容性

模型无关：任何在消息中暴露 assistant `tokens` / `cost` 的 OpenCode provider 均可（DeepSeek、Claude、GPT 等）。数据来自 OpenCode session API，与 visual-cache 一致。

**需要**：

- **OpenCode 2**，且内置 OpenTUI `>=0.6.6`（当前 V2 版本均满足）。插件运行在 OpenCode 自带的 OpenTUI 运行时上；用旧版 OpenTUI 构建的插件会因 `OPENTUI_FORCE_WCWIDTH` 重复注册而加载失败。
- **OpenCode 1 自 1.0.0 起不再获得官方支持（仅尽力兼容）。** V1 的 `tui(api)` 入口与 `exports["./tui"]` 仍保留在 bundle 中，因此在 V1 上**可能仍能运行**；但 V1 内置的 OpenTUI 0.4.5 低于 peer 要求，且后续版本不会再测试或修复 V1 专属问题。如仍在使用 OpenCode 1，请固定到 `0.7.x`。

可与 visual-cache 共存；运行时除 `package.json` 中声明的 peer 依赖外无额外依赖。

**侧边栏不显示？** `sidebar_content` 类插件（含本插件）于是**什么都不渲染**：没有面板、没有占位文字、也没有报错，而插件本身照常加载。OpenCode 侧边栏在以下任一情况下被隐藏：

- **终端过窄** —— 仅在 TUI **宽于 120 列**（121+，1.18.x 实测）时自动显示；低于此宽度 `<Sidebar>` 根本不挂载，slot 从不被调用。用 `session.sidebar.toggle`（默认 `<leader>b`）手动打开，此时以全屏 overlay 形式出现。
- **之前被切成隐藏** —— 该切换会持久化（TUI 状态 `sidebar: "hide"`），一旦隐藏，之后任何宽度下都不会自动出现，直到再次切换。
- **子 session（sub-agent）** —— 带 `parentID` 的会话永不渲染侧边栏，手动切换也无效。要看面板请打开父会话。

客户端侧边栏设置（V1 的 `tui.json`，V2 的 `cli.json` 中的 `session.sidebar`）无法强制常显：状态只有 `auto` / `hide` 两种。想给它一个专用按键，可绑定 `keybinds.sidebar_toggle`。

## 文档索引

| 读者 | English | 中文 |
|----------|---------|------|
| 使用者 | [README.md](README.md) | 本文 |
| 维护者 | [docs/en/design.md](docs/en/design.md) | [docs/zh-CN/design.md](docs/zh-CN/design.md) |
| 时间轴 / JSONL | [docs/en/timeline.md](docs/en/timeline.md) | [docs/zh-CN/timeline.md](docs/zh-CN/timeline.md) |
| TUI 面板复用 | [src/tui-panel/README.md](src/tui-panel/README.md) | [src/tui-panel/README.zh-CN.md](src/tui-panel/README.zh-CN.md) |
| 贡献 / npm | [CONTRIBUTING.md](CONTRIBUTING.md) | — |
| AI 维护指南 | [AGENTS.md](AGENTS.md) | — |
| 总索引 | [docs/README.md](docs/README.md) | |

## 项目结构

```
index.tsx
cache-hit.config.example.json
src/
  plugin.tsx              # sidebar_content 插槽
  sidebar-host.tsx        # 消息、子会话同步、timeline
  widget.tsx
  types.ts                # 内部 TuiApi / TuiEvent 契约
  v1-map.ts               # V1 旧式事件 → 内部契约
  v2/                     # V2 context 适配层（server 入口、映射、类型）
  stats.ts / timeline/ / tui-panel/
tests/
```

## 开发

```bash
bun test
```

环境搭建、PR 规范、npm 发布见 [CONTRIBUTING.md](CONTRIBUTING.md)。架构：[docs/zh-CN/design.md](docs/zh-CN/design.md)。

## License

MIT
