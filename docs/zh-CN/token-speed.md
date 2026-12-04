# Token 速度侧边栏 — 设计

功能：在侧边栏面板中显示 **TPOT**（每个输出 token 耗时，ms/token），与现有的缓存命中率 / token / 费用指标并列。

> **事件名**：本文使用插件内部事件契约（`src/types.ts` 的 `TuiEvent`）：`part` / `message` / `delta` / `tick`。OpenCode 1 与 OpenCode 2 的源事件分别在 `v1-map.ts` / `v2/adapter.ts` 中映射到该契约，见 [design.md § 事件映射](./design.md#事件映射)。

## 1. 参考：MiMo-Code 侧边栏

MiMo-Code 的 TUI 侧边栏使用两种模式显示速度：
- **流式传输中**：基于字符的启发式估算（4 字符 ≈ 1 token），周期性轮询；显示时通过 `1000 / speed` 转换为 ms/tok
- **完成后**：使用 `StepFinishPart.tokens` 的真实 token 数，以 TPOT（ms/token）展示

---

## 2. 功能特性

### 已完成调用的速度（TPOT）

展示**已完成** LLM 调用的 **TPOT**（Time Per Output Token，ms/token），使用真实 token 数。TPOT 遵循业界标准公式：

```
TPOT = generationMs / (output_tokens + reasoning_tokens - 1)
```

`-1` 排除首个 token（已由 TTFT 单独捕获）。当 `firstPartTime` 已跟踪时，`generationMs = completedAt - firstPartTime`（排除 TTFT）；否则回退为整轮时长（`completed - created`）。

**边界情况：**
- `output + reasoning <= 1`：TPOT 未定义（业界标准 — 单 token 无 inter-token 间隔）
- `generationMs < 500ms`：TPOT 未定义（噪声阈值）

**分子包含 reasoning tokens** — reasoning 是模型 decode 产出，计入生成速度。

### 实时流式速度

**实时** 只测量 **最近 1 秒的滑动窗口**。每个 `delta` 事件都按自身携带的 chunk 长度计入
（`src/instant-speed.ts`），窗口边界在前后两个采样点之间线性插值 — 因此显示的是最近 1 秒
的速度，而不是整轮的平均值。窗口内没有任何产出 → `0`。

窗口字符数按 chars/token 比例换算为 token，该比例由本次会话 **已完成的调用**（真实 token 数）在线学习得到；在第一次完成之前使用 4 字符 ≈ 1 token 的启发式，并在数值前加 `~`。

**实时** 行状态：

| 状态 | 显示 | 颜色 |
|------|------|------|
| 空闲（无流式） | `·` | muted |
| 预热（请求进行中但尚无 token — TTFT 等待，或 `api.state.part()` 不可用） | `—` | success |
| 流式中但最近 1 秒无产出（工具调用、思考间隔） | `0 tok/s`（tps）/ `—`（tpot） | success |
| 流式中 | `N tok/s` / `N ms/tok`，未标定时为 `~N…` | success |

数值一律以 **整数 token、向下取整**（`Math.floor`）显示：产出 42.7 tok/s 的一秒显示为
`42 tok/s`，**最近** / **平均** 同理。低于 1 tok/s 时显示 `<1 tok/s`，因此 `0 tok/s`
专指「窗口内没有任何产出」。

刻意 **取消了流式结束后的“保持”状态**：模型停止生成，**实时** 立即停止。**最近** 和 **平均** 仍使用已完成调用的真实 token 数。

### 速度迷你图（Sparkline）

微型内联图表，展示最近 N 次调用的 TPOT 趋势。渲染为方块字符迷你图（如 `▁▃▅▇▆▄▂`）。

### 子 Agent 速度

扩展"子 Agent"区域，为每个子会话添加 TPOT 行。仅使用整轮时长（子 session 未接入主 session 的 TTFT tracker）。

### 相关模块

| 文件 | 职责 |
|------|------|
| `src/token-speed.ts` | 纯速度/TPOT 计算（`computeTokenTpotMs`、`computeAvgTokenTpotMs`、`formatTokenTpot`、`formatInstantSpeed` 等） |
| `src/instant-speed.ts` | **实时** 背后的滑动窗口采样器（`createInstantSpeedTracker`） |
| `src/streaming-state.ts` | 流式 phase 与 **实时** 测量（`measureStreamingNow`） |
| `src/sparkline.ts` | 迷你图渲染 + `collectTpotValues` |
| `src/first-part-time.ts` | TTFT tracker（侧边栏 + timeline） |
| `src/itl-tracker.ts` | ITL chunk 间隔 tracker（侧边栏事件 → JSONL） |
| `src/use-cache-hit-metrics.ts` | 最近 / 平均 TPOT |
| `src/main-session-view.tsx` | 速度区域 UI |
| `src/sidebar-host.tsx` | 事件驱动流式唤醒、自适应轮询、子 Agent TPOT |
| `src/agents-view.tsx` | 子 Agent TPOT 行 |
| `src/stats.ts` | `toSubAgentSummary()` 的 tpot |
| `src/types.ts` | `StreamPart`、`SubAgentSummary.speed`、`TuiEvent.delta.chars` |
| `src/v1-map.ts`、`src/v2/adapter.ts` | 把源事件的 chunk 长度映射为 `delta.chars` |
| `src/i18n.ts` | 速度文案（含 `streamingIdle`） |
| `src/plugin-config.ts` | `display.showSpeed` |

---

## 3. 配置

```json
{
  "display": {
    "showSpeed": true,
    "speedUnit": "tps"
  }
}
```

| 字段 | 默认 | 含义 |
|------|------|------|
| `showSpeed` | `true` | 显示/隐藏速度区域 |
| `speedUnit` | `"tps"` | `"tps"`（tok/s）或 `"tpot"`（ms/tok） |

---

## 4. UI 布局

位置：**Detail** 和 **Model** 区域之间。

```
┌─ 缓存命中 ─────────────────────────────┐
│ ▼ 命中率 [████████░░] 82.5% ↑5.2      │
│ 总命中: 82.2%                            │
│ 存活: 3m 12s                             │
│                                          │
│ ▼ 明细                                   │
│   缓存读: 125.0K tok                     │
│   缓存写: 8.2K tok                       │
│   ...                                    │
│                                          │
│ ▼ 速度                                   │
│   实时: 52 tok/s                           │  ← 仅最近 1 秒（空闲: ·，静默: 0 tok/s）
│   最近: 21 ms/tok                         │
│   平均: 24 ms/tok                          │
│   趋势: ▁▃▅▇▆▄▂                         │
│   首Token: 944ms                         │  ← 最近有有效首Token时间戳的轮次（或 "—"）
│                                          │
│ ▼ 模型                                   │
│   费用: $0.20                            │
│   模型: claude-sonnet-4-20250514         │
│   ...                                    │
│                                          │
│ ▼ 子 Agent (2) · 仅子会话               │
│   deepseek-v4-f… …cgy1  ¥0.092          │
│                      10 ms/tok           │
│   deepseek-v4-f… …auBU  ¥0.044          │
│                      11 ms/tok           │
└──────────────────────────────────────────┘
```

---

## 5. 风险与依赖

| 风险 | 影响 | 缓解 |
|------|------|------|
| `api.state.part()` 不可用 | **实时** 无法采样（停留在 warmup `—`） | **最近/平均** 仍用真 token；见 [TTFT 故障排除](./ttft-troubleshooting.md) |
| 宿主的 delta 不带 payload（无 `chars`） | **实时** 退回读取 store 值 | 按消息互斥：已按 delta 计量的消息忽略 store 采样 |
| `text/reasoning.ended` 重写 store | 整段回答会被当成一秒的产出 | 已计量 delta 的消息忽略 store 采样 |
| 插件 SDK 字段缺失 | 部分指标为空 | 可选链；缺数据行用 `"—"`（非 **实时** 空闲） |
| 极短已完成轮次 | **最近/平均** 显示 `—` | `generationMs < 500` 时 `computeTokenTpotMs` 返回 undefined |
| 单 token 输出 | TPOT 未定义 | 返回 `undefined` → 显示 `—` |

> **轮询策略：** **实时** 在 delta 到达时按 chunk 长度计量（每个流式 chunk），因此窗口精度与轮询无关。自适应 `setTimeout`（流式 1s / 空闲 3s）只负责刷新显示，并对未携带 payload 的 delta 补一次基于 store 的采样。空闲 tick 仅把该行恢复为 `·`。

**`—` 用法（与 §2 一致）**：**实时** 空闲为 `·`；`—` 用于首Token、单 token TPOT 等无可靠数据的指标，不用于流式空闲。

---

## 6. **实时**速度算法

### 已采用：最近 1 秒滑动窗口

`src/instant-speed.ts` 中的 `createInstantSpeedTracker()`，由 `src/streaming-state.ts` 的
`measureStreamingNow()` 驱动：

```
addChars(messageID, chunk 长度, 到达时间)          // 每个 delta，取自事件自带 payload
chars = head.chars − 插值(now − 1000 处的字符数) // 最新采样早于窗口起点 → 0
速度 ≈ chars / charsPerToken                    // tok/s，窗口恰好 1 秒
```

- **采样**统计 `delta` 事件自带的 chunk 长度（`TuiEvent.delta.chars`，由 V1 mapper 与 V2
  adapter 填充），因此窗口精度等于网络 chunk 节奏，而不是 1 秒的 UI 轮询。`part` 事件与
  `trackStreaming()` 改为读取 `api.state.part()` 的累计长度 —— 仅用于 delta 未携带 payload
  的旧宿主。
- **读回的值绝不与已统计的 chunk 混用。** `text/reasoning.ended` 会用整段回答重写 parts
  store，而这次重写发生在消息仍未结束之时；若以它计量，整条回答就被当成「一秒的产出」，
  于是一台根本做不到的服务器会显示几百 tok/s。已按 delta 计量过的消息会忽略自己的 store
  采样（`Stream.counted`）。
- **窗口边界**在 `now − 1s` 前后的两个采样点之间线性插值，跨越边界的 chunk 按比例计入。
- **静默是精确的**：最新采样早于 `now − 1s` 即窗口为空 — 调用仍在进行时显示 `0 tok/s`，
  调用结束后显示 `·`。
- **字符 → token**：由本会话已完成调用在线学习（`流式字符 / (output + reasoning)`，
  EWMA α=0.3，钳制在 1…12），因此中日文、代码为主的回答不再套用面向英文的 4 字符 ≈ 1 token。
  首次完成之前使用该启发式，并在数值前加 `~`。
- **状态有界**：每条消息一个有上限的采样环形缓冲，最旧的消息被淘汰，切换会话时清空缓冲
  （学习到的比例保留）。

**为什么用窗口而不是整轮平均：** 该行叫 **实时**。累积平均会在流早已停顿后仍显示之前快速
片段的速率，并抹平突发；窗口反映模型此刻在做什么。**最近** / **平均** 已覆盖整轮视角。

### 旧实现：自首 token 起的累积平均

```
start = firstPartTime（> created 时）?? msg.time.created
速度 ≈ (text.length / 4) / ((now - start) / 1000)   // tok/s
```

实现简单、数值稳定，但它是整轮平均：停顿（工具调用、长思考）只会缓慢拉低而不是骤降，突发被
历史稀释，且流式结束后还有 2 秒“保持”状态把数值留在屏幕上。TTFT 感知的分母以 **warmup**
状态保留下来：尚无采样 → `—`。

### 对比

| | 累积平均（旧） | 滑动窗口（已采用） |
|--|---------------|-------------------|
| 含义 | 自首 token 起的平均 | 最近 1 秒的速度 |
| 卡顿 | 缓慢回落 | 静默 1 秒后为 `0` |
| 突发加速 | 被历史稀释 | 立即可见 |
| 状态 | 极少 | per-message 采样环形缓冲 |
| 工具/思考间隙 | 平均持续被拉低 | 仍在流中时显示 `0` |
