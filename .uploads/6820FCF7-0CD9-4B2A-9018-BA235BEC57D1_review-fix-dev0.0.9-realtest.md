# 代码审查报告：`fix/dev0.0.9-realtest`

| 项目 | 内容 |
|---|---|
| 仓库 | `dreandnought/claude-code` |
| 审查分支 | `fix/dev0.0.9-realtest` |
| 基线分支 | `dev`（HEAD `9019e130`） |
| 审查时间 | 2026-12-13 首轮；2026-12-14 00:08 复检（tip `2542ea23`） |
| 审查范围 | `dev..fix/dev0.0.9-realtest` 全部 **12 个提交**（13 文件，+812 / −62） |
| 版本 | `2.8.5-dev0.0.9` |
| 审查方式 | 静态代码审查。**未运行测试与类型检查**（构建环境缺 bun，`package.json` 要求 `bun >= 1.3.0`） |

> **复检更新（tip `2542ea23`）**：本轮新增 `690d453c` 与 `2542ea23` 两个提交，**已修掉此前标记的两条硬中断**（P3-4-3 阈值键错配、P2-1/P2-2 压缩放弃）。当前剩余 7 项，均为降级/质量问题，不再有确定性硬中断。详见 §3.2「本轮修复」与 §4.6「复检结论」。

---

## 一、结论摘要

`fix/dev0.0.9-realtest` 是 `dev` 的严格快进（领先 **12 个提交**，落后 0 个）。审查分两轮：首轮（10 提交）与复检（12 提交，tip `2542ea23`）。

**1. 可变上下文上限下的压缩机制是否修复完善？—— 两轮后基本闭环，仍有 7 项遗留。**

首轮 `c64577f4` 补上了单 API 回合不再放弃压缩；复检 `2542ea23` 补上了**数组形态 tool_result** 与**比例收缩无进展的回落**，`690d453c` 补上了**压缩阈值的上游模型键**。至此「压缩首次重试即放弃」与「starved 恢复路径空操作」两条主线都已关闭。

仍未闭环的是「上限在**单次压缩内**变化」：预算仍在循环外只算一次（P1-1），且 `f1025b27` 让 env 压过 observed，使 413 自学习在设了环境变量时失效（P1-2）。

**2. vLLM 排队显示是否受影响？—— 未受影响。**

两轮共 12 个提交里，只有 `85cb292b` 碰过排队链路（`client.ts` +40 行）。`src/services/api/vllmQueue/` 整目录 tree hash 与 `dev` 完全一致，其余 11 个提交排队标识符出现次数为 0。

**3. 有没有会直接中断长程 Agent 自动化流程、且不会自动 fallback 的问题？—— 首轮有两条，复检已全部修复。**

| 首轮判定 | 复检状态 | 修复提交 |
|---|---|---|
| P3-4-3（OpenAI 通道阈值键错配，确定性、每轮复现） | **已修复** | `690d453c` |
| P2-1（tool_result 数组形态无法截断，硬中断） | **已修复** | `2542ea23` |
| P2-2（gap<2% 比例收缩 no-op，硬中断） | **已修复** | `2542ea23` |

剩余 7 项中，只有 P1-2 会造成「反复 400 + 过度压缩」的**降级**（不中断），其余为质量与显示问题。详见第四章。

| 编号 | 问题 | 严重度 | 长程影响 | 位置 | 复检状态 |
|---|---|---|---|---|---|
| P1-1 | 压缩预算在循环外只算一次，压缩中学到的更低窗口不生效 | **高** | 条件性硬中断 | `compact.ts:872` | 未修 |
| P1-2 | env 压过 observed，413 自学习与 `/context clear-observed` 失效 | **高** | 降级（过度压缩 + 反复 400） | `context.ts:125-147` | 未修 |
| P2-1 | tool_result 数组形态无法截断 | 中 | ~~硬中断~~ | `compact.ts:399-412` | **已修（`2542ea23`）** |
| P2-2 | gap<2% 比例收缩 no-op | 中 | ~~硬中断~~ | `compact.ts:546-556` | **已修（`2542ea23`）** |
| P2-3 | 正常压缩也会静默剥离 tool_result，且日志 `droppedMessages: 0` 误导 | 中 | 摘要质量下降 | `compact.ts:876-891` | 未修 |
| P3-1 | fallback 负载预留 2048 token 对 MCP 工具多的场景偏小 | 低 | 无 | `compact.ts:682` | 未修 |
| P3-2 | 剥离结果可能仍超预算，函数不校验 | 低 | 无（有重试兜底） | `compact.ts:274-335` | 部分改善 |
| P3-3 | `wrapped.getReader()` 在 try 外，抛错时 gate 不 dispose | 低 | 无（仅显示） | `client.ts:525` | 未修 |
| P3-4-1 | 过期 `payloadTokenEstimate` + `{force:true}` → 同一迭代可能二次压缩 | 低 | 条件性 | `query.ts:864 / 996` | 未修 |
| P3-4-2 | fork 重置主轮派发预算与 413 降档保护 | 低 | 条件性 | `query.ts:478 / 482` | 未修 |
| P3-4-3 | OpenAI 通道压缩阈值用会话模型键 | ~~高~~ | ~~确定性硬中断~~ | `autoCompact.ts:371` / `compact.ts:662` | **已修（`690d453c`）** |
| **P4-1** | **其余 6 处阈值决策点仍用会话模型键** | 中 | 降级（预测式压缩失效、UI 失真） | `query.ts:882 / 972-978`、`inProcessRunner.ts:1098`、UI | **本轮新发现** |
| **P4-2** | **`compact-budget-cjk.test.ts` 未清 `CLAUDE_CODE_USE_OPENAI`，env 存在时 5 个断言失败** | 中 | 无（CI 风险） | `tests/smoke/compact-budget-cjk.test.ts:44` | **本轮新发现** |

---

## 二、变更清单

`dev..fix` 共 **12 个提交**，按主题分组。**粗体为本轮（复检）新增**。

### 压缩机制（7 个）

| 提交 | 时间 | 标题 | 规模 |
|---|---|---|---|
| **`2542ea23`** | **12-13 23:56** | **fix(compact): shrink array-form tool results and stalled budget retries** | **2 文件 +176 −23** |
| **`690d453c`** | **12-13 23:56** | **fix(compact): resolve autocompact thresholds against the upstream model** | **3 文件 +58 −1** |
| `c64577f4` | 12-13 22:43 | fix(compact): shrink a single API round by eliding tool results | 2 文件 +378 −16 |
| `8bef038b` | 12-11 01:01 | fix(compact): return prompt-too-long from the summary fallback instead of aborting | 1 文件 +14 |
| `946f8286` | 12-11 00:40 | fix(compact): shrink proportionally when the server's token gap is negligible | 1 文件 +11 |
| `c7e28ea8` | 12-11 00:25 | fix(compact): stop nesting compaction when the summarizer itself is over the window | 3 文件 +37 −2 |
| `08e0c84b` | 12-10 01:02 | fix(compact): let predictive compaction bypass the autocompact re-gate | 2 文件 +26 −11 |

### 上下文窗口（3 个）

| 提交 | 时间 | 标题 | 规模 |
|---|---|---|---|
| `f1025b27` | 12-13 22:43 | fix(context): let CLAUDE_CODE_MAX_CONTEXT_TOKENS override the observed window | 1 文件 +20 −21 |
| `876bcd9a` | 12-11 00:09 | fix(context): clear observed limits with the upstream model key | 1 文件 +11 −1 |
| `c277ce6c` | 12-11 00:05 | fix(context): budget the /context panel against the upstream model | 1 文件 +12 −3 |

### API 层（2 个）

| 提交 | 时间 | 标题 | 规模 |
|---|---|---|---|
| `c000e080` | 12-10 01:02 | fix(api): count only long-context sends against the dispatch budget | 2 文件 +53 −5 |
| `85cb292b` | 12-10 01:02 | fix(api): read non-SSE error bodies through the queue wrapper | 1 文件 +40 |

### 测试覆盖

| 文件 | 用例数 | 随提交 |
|---|---|---|
| `src/services/compact/__tests__/truncateRetry.test.ts` | **8** | `c64577f4`（6）+ `2542ea23`（2） |
| `src/utils/model/__tests__/upstreamModel.test.ts` | **2** | `690d453c` |
| `tests/smoke/long-context-dispatch.test.ts` | +24 行 | `c000e080` |

**其余 8 个提交零测试**：`8bef038b`、`946f8286`、`c7e28ea8`、`876bcd9a`、`c277ce6c`、`08e0c84b`、`f1025b27`、`85cb292b`。改的正是压缩重试循环、预算、gate 这些最易回归的地方。

---

## 三、主题一：可变上下文上限下的压缩机制

### 3.1 已修复的部分

#### （1）单 API 回合不再放弃压缩 —— 首轮最重要的修复

**原问题**：`truncateHeadForPTLRetry` / `truncateHeadToTokenBudget` 遇到 `groups.length < 2` 直接 `return null`。而「16 个并行 Read → 一个巨大的 tool_result 消息」在 `groupMessagesByApiRound` 眼里只有 1 组，轮次粒度无可丢弃，压缩在请求仍超窗时直接放弃。

**修复**（`compact.ts:274` 新增 `stripToolResultsToBudget()`）：把 tool_result 负载替换为标记文本
`[tool output omitted to fit the compaction window]`，策略为**最旧优先、同消息内最大优先**，保留 `tool_use` / `tool_result` 配对，最新一条尽量保留原文。调用点：

- `truncateHeadForPTLRetry`（`compact.ts:410`）：单回合时按服务端 gap 或 80% 比例设定目标
- `truncateHeadToTokenBudget`（`compact.ts:538`）：单回合时按预算剥离
- `truncateHeadToTokenBudget`（`compact.ts:573`）：多回合丢整轮后保留段仍超预算时再剥离

**估算口径经核对正确**：`estimateToolResultBlockTokens` → `roughTokenCountEstimationForMessage` → `roughTokenCountEstimationForBlock`，后者对 `block.type === 'tool_result'` 确实递归 `block.content`，字符串与数组形态都支持，图片按 2000 token 有界估算。

#### （2）`truncateHeadToTokenBudget` 提前返回顺序修正

原实现先判 `groups.length < 2` 再算 total，导致「单回合但已达标」也返回 null。新实现先算 total，`total <= budgetTokens` 时原样返回。

#### （3）streaming fallback 加发送前闸门

原 fallback 只发 `messages`、不做估算就发出，400 会烧掉一整轮完整上下文。现在（`compact.ts:1753-1790`）：

```
fallbackBudget = getCompactInputBudgetTokens(mainLoopModel) − 2048
若估算 > budget → truncateHeadToTokenBudget 收缩
  缩不动 → 返回合成 PTL（不发送）
收缩后仍超 → 返回合成 PTL（不发送）
```

与 `8bef038b`（fallback 返回 PTL 而非 throw）形成闭环，错误能回到外层 `MAX_PTL_RETRIES` 收缩循环。

#### （4）测试覆盖

`truncateRetry.test.ts` 6 个用例覆盖：单回合剥离最旧并保留最新、唯一 tool_result 截断而非放弃、无 tool_result 时返回 null、已达标原样返回、多回合回归（先丢整轮再适配保留轮）、PTL gap 驱动剥离。

### 3.2 本轮修复（`2542ea23` + `690d453c`）

#### （1）`2542ea23` — 数组形态 tool_result + 比例收缩回落

新增 `truncateToolResultContentToTokens(content, availableTokens)`（`compact.ts:274`），把原来只认字符串的截断逻辑泛化：

```js
type ToolResultReplacement = string | Array<Record<string, unknown>>

function truncateToolResultContentToTokens(content, availableTokens) {
  const markerTokens = estimateToolResultBlockTokens({ type: 'tool_result', content: MARKER })
  if (availableTokens < markerTokens) return null      // 连标记都放不下 → 放弃
  const budget = availableTokens - markerTokens

  if (typeof content === 'string') { /* 旧逻辑：按 chars/4 截前缀，二分收紧 */ }

  if (!Array.isArray(content)) return MARKER           // 其他形态直接替换为标记

  // 数组：逐块保留 text 前缀，丢弃非 text 块（image / PDF / MCP 的 base64）
  const kept = []
  let remaining = budget
  for (const child of content) {
    if (remaining <= 0) break
    if (child?.type !== 'text' || typeof child.text !== 'string') continue
    // 按 remaining 截前缀，二分收紧
    ...
    kept.push({ ...child, text: piece })
    remaining -= roughTokenCountEstimation(piece)
  }
  kept.push({ type: 'text', text: MARKER })
  return kept
}
```

**设计要点**：
- 非 text 块**直接丢弃**——base64 图片对摘要器无意义，保留会抵消预算
- 保留 text 块前缀而非整块丢弃，摘要仍能看到输出开头
- 返回数组形态而非拼成单个字符串，保持 `tool_result.content` 的块结构
- `availableTokens < markerTokens` 时返回 `null`，比旧实现更严谨（旧实现会返回一个必然超预算的结果）

`stripToolResultsToBudget` 的 `replacements` 类型从 `Map<number, Map<number, string>>` 改为 `Map<number, Map<number, ToolResultReplacement>>`，调用点简化为：

```js
const available = Math.max(0, newest.tokens - (projected - budgetTokens))
const clipped = truncateToolResultContentToTokens(newestBlock?.content, available)
if (clipped !== null) setReplacement(newest, clipped)
```

**比例收缩回落**（`compact.ts:546-556`，`shrinkForRetry` 导出以便单测）：

```js
if (tokenGap * 50 < estimated) {
  const proportional = truncateHeadToTokenBudget(messages, retryBudget)
  if (proportional && proportional !== messages) return proportional
  // 预算收缩无进展：messages 已低于 retryBudget，超限来自 system/tools 或估算偏差。
  // 回落到丢至少一个 API 回合，而不是把首次重试当成已耗尽。
  return truncateHeadForPTLRetry(messages, ptlResponse)
}
return truncateHeadForPTLRetry(messages, ptlResponse)
```

**新增 2 个单测**（`truncateRetry.test.ts`，总数 6 → 8）：
- `truncateHeadToTokenBudget — array-form tool results`：构造 `content: [{type:'text', text: BIG}, image]`，断言 image 被丢弃、text 前缀保留、含 OMITTED 标记、`BIG.startsWith(piece)`
- `shrinkForRetry — proportional shrink makes no progress`：`retryBudget: 1_000_000`（远大于消息估算）使 `truncateHeadToTokenBudget` 返回原数组，断言回落后不再返回原 messages

#### （2）`690d453c` — 压缩阈值的上游模型键

新增 `src/utils/model/upstreamModel.ts`（17 行）：

```ts
export function getUpstreamModelName(model: string): string {
  return getAPIProvider() === 'openai' ? resolveOpenAIModel(model) : model
}
```

两处接入：
- `autoCompact.ts:371`：`const model = getUpstreamModelName(toolUseContext.options.mainLoopModel)`（原为 `mainLoopModel` 裸值）
- `compact.ts:662`：`getContextWindowForModel(getUpstreamModelName(model), betas)`

**幂等性已核验**：`resolveOpenAIModel` 在设了 `OPENAI_MODEL` 时恒返回该值；未设时按 `DEFAULT_MODEL_MAP` 映射，`resolveOpenAIModel(resolveOpenAIModel(x)) === resolveOpenAIModel(x)`（实测 `once: gpt-4o / twice: gpt-4o`）。因此 `compact.ts:662` 内层再套一次安全，不会二次映射。

**新单测**（`upstreamModel.test.ts`，2 用例）：OpenAI 通道下 `claude-sonnet-4-6` → `Xing4.1-Preview`；非 OpenAI 通道原样返回。

### 3.3 遗留问题

#### P1-1 压缩预算在循环外只算一次 —— 「可变上限」主线在单次压缩内仍失效

**位置**：`compact.ts:872`

```js
const compactInputBudget = getCompactInputBudgetTokens(
  context.options.mainLoopModel,
)
for (;;) {
  const fitted = truncateHeadToTokenBudget(messagesToSummarize, compactInputBudget)
  ...
  const retryBudget = Math.floor(compactInputBudget * 0.7 ** ptlAttempts)
```

**问题**：`compactInputBudget` 是循环外的 `const`，`retryBudget` 全部基于它。压缩过程中若 PTL 错误学到更低的窗口（`recordObservedContextLimit` 写入 observed 表），预算不会重算，后续重试仍按旧的（更大的）窗口收缩。

**影响**：这正是「可变上下文上限」场景的核心诉求——上限在压缩过程中被重新标定后，压缩循环无法感知。单次压缩内最多 3 次重试（`MAX_PTL_RETRIES = 3`）都基于陈旧预算。

**建议**：把 `getCompactInputBudgetTokens()` 移入循环，或在 `recordObservedContextLimit` 后触发预算失效重算。

#### P1-2 env 压过 observed —— 413 自学习在设了环境变量时彻底失效

**位置**：`context.ts:125-147`（`f1025b27`）

```js
function resolveContextWindow(model, betas) {
  // 0) Explicit env declaration is the operator's strongest signal.
  const envWindow = parseInt(process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS ?? '', 10)
  if (Number.isFinite(envWindow) && envWindow > 0) {
    const cap = getSettingsMaxContextCap()
    if (cap !== undefined && cap < envWindow) return { window: cap, source: 'settings-cap' }
    return { window: envWindow, source: 'env' }   // ← 直接返回，不再读 observed / modelContextWindows
  }
  // 1) settings map / observed ...
```

**问题**：设了 `CLAUDE_CODE_MAX_CONTEXT_TOKENS` 后：

1. `recordObservedContextLimit`（从错误措辞学到的上限）与 `recordProvisionalOverflowLimit`（413 比例降档）写入 observed 表，但**永远读不到**
2. `/context clear-observed` 报告成功，但对预算无任何影响
3. `modelContextWindows`（settings.json 的按模型声明）也被压过

**影响**：把「服务端权威信号」降级为「本地 env 可覆盖」。若运维为其他目的设置了该变量（例如给 1M 模型做 cap），自建端点学到的真实更低窗口会被忽略，导致反复 400/413。

**测试缺口**：现有 `tests/smoke/context-window.test.ts:83` 只覆盖 env vs raw detection，**没有** env vs observed / env vs model-map 的组合用例。该提交零测试。

**建议**：env 改为「与 observed 取 min」（保留服务端信号的下界作用），或至少让 observed 在 env 存在时仍能向下钳制；补齐组合用例。

#### ~~P2-1 tool_result 数组形态无法截断~~ —— 已由 `2542ea23` 修复

**原位置**：`compact.ts:327-349`（现为 `compact.ts:399-412`）

**原问题**：`tool_result.content` 在生产中确有数组形态（`utils/messages.ts:2872 smooshIntoToolResult` 的 `Array.isArray(existing)`；`utils/toolResultStorage.ts` 的 `hasImageBlock` / `contentTokens`）。当只有 1 个 tool_result、或剥光所有非最新仍不够、且最新一条是数组时，函数返回 `null` → 压缩放弃。

**修复**：见 §3.2（1）。`truncateToolResultContentToTokens` 现在同时支持字符串与数组，数组保留 text 前缀并丢弃非 text 块。带 1 个专项用例。

**残留**：`availableTokens < markerTokens` 时仍返回 `null`（连标记都放不下，属合理放弃）；返回的数组结果**未做最终预算校验**（并入 P3-2）。

#### ~~P2-2 gap<2% 比例收缩在多回合下可能 no-op~~ —— 已由 `2542ea23` 修复

**原位置**：`compact.ts:463-491`（现为 `compact.ts:546-556`）

**原问题**：`truncateHeadToTokenBudget` 在 `total <= budgetTokens` 时返回原数组，调用方 `truncated === messagesToSummarize` 判为放弃并抛 PTL。触发条件是 messages 本身已低于 `0.7 × compactInputBudget`（超限主因是 system + tools），且服务端 gap 极小（vLLM+Qwen 常见）。

**修复**：见 §3.2（1）。比例收缩无进展时回落到 `truncateHeadForPTLRetry`，恢复「至少丢 1 个 API 回合」。带 1 个专项用例（`retryBudget: 1_000_000` 强制无进展）。

**残留**：若 `truncateHeadForPTLRetry` 也返回 `null`（单回合且无 tool_result 可剥），仍会放弃——此时确实无可丢弃，属合理行为。

#### P2-3 正常压缩也会静默剥离 tool_result，且日志误导

**位置**：`compact.ts:876-891`（主循环顶部的 fit 调用）

`truncateHeadToTokenBudget` 现在会返回剥离过 tool_result 的数组，而它**不只在 PTL 重试路径被调用**——主循环顶部每次压缩都会调用。

**影响**：

1. 普通压缩在「丢整回合不够」时会静默把工具输出替换为标记文本，摘要质量下降且用户无感知
2. 观测性误导：`tengu_compact_input_truncated_for_budget` 只记 `droppedMessages`，剥离不改变消息数 → 该事件会记 `droppedMessages: 0`，看不出发生了剥离

**建议**：剥离时补一条独立 log event（如 `tengu_compact_tool_results_elided`，记录剥离块数与节省 token 数）；或把剥离限制在 PTL 重试路径，正常压缩只丢整回合。

#### P3-1 fallback 负载预留偏小

**位置**：`compact.ts:682`

```js
const COMPACT_FALLBACK_PAYLOAD_RESERVE_TOKENS = 2_048
```

注释说明是给 fallback 的 system prompt + tools 预留。system prompt 是一行（无问题），但 tools 在 `useSearchExtraTools` 时为 `FileReadTool + SearchExtraToolsTool + 全部 MCP 工具`（`compact.ts:1742-1750`），MCP 工具多时 schema 远超 2048 token。

**建议**：改用现成的 `estimateTokensFromPayload({ system, messages, tools })` 做精确口径，而非固定预留。

#### P3-2 剥离结果可能仍超预算，函数不校验

**位置**：`compact.ts:335-347`

截断循环在 `keepChars === 0` 时退出，此时 marker 本身可能仍超过 `available`，函数照样返回结果。调用方 `truncateHeadToTokenBudget` 用 `?? result` 兜底、`shrinkForRetry` 靠 `!== messagesToSummarize` 判进度，因此不会死循环（`MAX_PTL_RETRIES = 3` 兜底），但「返回了仍超预算的结果」无人校验。

**建议**：返回前校验 `estimateMessages(result) <= budgetTokens`，不满足时返回 null 让调用方走放弃分支（而非静默返回一个必然失败的请求）。

#### ~~P3-4-3 OpenAI 通道压缩阈值仍用会话模型键~~ —— 已由 `690d453c` 修复

**原位置**：`autoCompact.ts:365` / `compact.ts:803`

**修复**：见 §3.2（2）。`autoCompact.ts:371` 与 `compact.ts:662` 均已改用 `getUpstreamModelName(...)`。

**四段链路键一致性已逐段核验**：

| 环节 | 位置 | 用的键 |
|---|---|---|
| 请求预算 / starved 拒发 | `openai/index.ts:269` | `openaiModel`（上游） |
| starved 恢复调 autocompact | `query.ts:1642` | — |
| 压缩阈值判定 | `autoCompact.ts:371` | `getUpstreamModelName(...)` ✓ |
| 压缩输入预算 | `compact.ts:662` | `getUpstreamModelName(...)` ✓ |

**P3-4-3 残留（并入 P4-1）**：`690d453c` 只覆盖了 `autoCompact` 与 `compact` 两处，`query.ts` 的 blocking limit 与预测式压缩、`inProcessRunner`、UI 渲染仍用会话键。详见 P4-1。

#### P3-4-1 / P3-4-2 仍未修

| 问题 | 位置 | 说明 |
|---|---|---|
| 过期 `payloadTokenEstimate` + `{force:true}` → 同一迭代可能二次压缩 | `query.ts:864` / `query.ts:996` | blocking recovery 压缩成功后未重算 payload 估计；预测式压缩块用过期大值再触发一次强制压缩。`BlockingRecoveryCoordinator` 在预测路径上只被 `record`、从不被 `next()` 门控 |
| fork 重置主轮派发预算 | `query.ts:478` / `query.ts:482` | `resetProvisionalOverflowDownscale()` / `resetLongContextDispatchBudget()` 在 `queryLoop` 入口无条件执行，compact 的 summarizer fork 会清零主轮已 armed 的 3 次上限，并改写 `state.currentIsLong` |

#### P4-1 其余 6 处阈值决策点仍用会话模型键（本轮新发现）

`690d453c` 只改了 `autoCompact.ts` 与 `compact.ts`。以下位置仍传会话别名：

| 位置 | 影响 |
|---|---|
| `query.ts:882` `calculateTokenWarningState(..., mainLoopModel)` | blocking limit 在 OpenAI 通道按 200k 算，预发送的 blocking recovery 层失效 |
| `query.ts:972-978` `getEffectiveContextWindowSize(model)` + `estimateMaxTurnGrowth(model)` | **预测式压缩阈值仍按 200k**，OpenAI 通道上等于关闭 |
| `utils/swarm/inProcessRunner.ts:1098` `getAutoCompactThreshold(mainLoopModel)` | swarm 子 agent 压缩阈值错 |
| `components/TokenWarning.tsx:70/107`、`Notifications.tsx:80` | UI 百分比与提示失真 |
| `utils/attachments.ts:3897/4030` | token 用量附件阈值错 |

**为什么不致硬中断**：starved 恢复路径（`query.ts:1629-1696`）已由 `690d453c` 修好，请求会在真正超窗时被本地拒发并触发压缩。代价是**失去预测式压缩**——只能等撞到窗口才压，而不是提前压，每轮多一次 starved 往返。

**建议**：把 `getUpstreamModelName` 提升为阈值计算的统一入口（例如在 `getAutoCompactThreshold` / `getEffectiveContextWindowSize` 内部套用），而非在每个调用点手动套。

#### P4-2 `compact-budget-cjk.test.ts` 的 env 污染风险（本轮新发现）

`getCompactInputBudgetTokens` 现在依赖 `getAPIProvider()` → `getInitialSettings()` → settings 缓存。而 `tests/smoke/compact-budget-cjk.test.ts:44` 的 `beforeEach` 只清了 `CLAUDE_CODE_TOKEN_ESTIMATOR` 与 settings 缓存，**没有清 `CLAUDE_CODE_USE_OPENAI`**。

若 CI 或本地设了该 env，`getAPIProvider()` 返回 `'openai'` → `resolveOpenAIModel('b2-compact-model')` 会映射到 `OPENAI_MODEL` 或 `DEFAULT_MODEL_MAP` → 5 个 budget 断言（`'b2-compact-model'` / `'b2-cap-model'` / `'claude-sonnet-4-6'` ×3）会失败。

**建议**：`beforeEach` 补 `delete process.env.CLAUDE_CODE_USE_OPENAI` 与 `delete process.env.OPENAI_MODEL`，或在该测试显式断言「非 OpenAI 通道」。

---

## 四、对长程 Agent 自动化流程的影响评估

本章回答一个比「代码是否有 bug」更实际的问题：**哪些问题会让一个长时间运行的 agent 任务直接中断，而且自动 fallback 也不起作用？**

### 4.0 本代码库的上下文溢出 fallback 链

理解中断风险，先要看清正常情况下有几层兜底。

```
主请求发出
  ├─ 服务端 400/413 (PTL)
  │    ├─ ① context collapse drain（若 CONTEXT_COLLAPSE 开启，且队列非空）
  │    ├─ ② reactive compact（每轮仅一次，hasAttempted 守卫）
  │    └─ ③ 都失败 → yield 错误，return { reason: 'prompt_too_long' }
  │
  └─ 本地判 budget.starved（拒发，请求未发出）
       ├─ ① autocompact 一次（budgetLimitedCompactAttempted 守卫）
       └─ ② 未压缩成功 → yield 错误，return { reason: 'budget_starved' }
```

每一层都依赖 `getAutoCompactThreshold(model)` / `getEffectiveContextWindowSize(model)` 判断"是否值得压缩"。**只要 model 参数用错，整条链会静默变成空操作** —— 这就是下面第一条问题的本质。

压缩路径自身的失败会走另一条链：

```
compactConversation 抛出
  → autoCompactIfNeeded catch（autoCompact.ts:445）→ return { wasCompacted: false, consecutiveFailures }
  → 请求照发 → 服务端 PTL
  → reactive compact 重跑 compactConversation（相同输入、相同分支）
  → 同样抛出 → tryReactiveCompact catch 吞成 null
  → query.ts:1614 yield 错误，return { reason: 'prompt_too_long' }
```

**关键结论：压缩本身失败时，reactive compact 只是把同一次压缩再跑一遍，不存在第二层不同的恢复手段。**

### 4.1 ~~【确定性硬中断】P3-4-3~~ —— 已由 `690d453c` 修复

**受影响对象**：走 **OpenAI 兼容端点**、且 `resolveOpenAIModel(sessionModel) !== sessionModel` 的部署（设了 `OPENAI_MODEL`，或会话模型是 Claude 别名而被映射到别的上游模型）。

**完整链路（首轮问题状态，供复盘；该链路已于 `690d453c` 修复）**：

```
1. 请求预算用上游键 openai/index.ts:269  getRequestBudget(openaiModel, ...)
   → 学到 128k 窗口 → 上下文到 ~120k 时 available ≤ 4095 → budget.starved = true

2. openai/index.ts:407  yield createAssistantAPIErrorMessage(...); return

3. query.ts:1629 识别 isBudgetStarvation
   条件 !budgetLimitedCompactAttempted && isAutoCompactEnabled() 成立
   → deps.autocompact(messagesForQuery, ..., querySource, tracking, snipTokensFreed)   ← 未传 force

4. 【首轮此处用会话别名 —— 已改为上游键】
   autoCompact.ts:371  const model = getUpstreamModelName(mainLoopModel)   ← 修复后
   → getAutoCompactThreshold(model) → getEffectiveContextWindowSize(上游键)
   → resolveContextWindow(上游键) → getObservedContextLimit(上游键)   ← 查得到 128k ✓
   → 阈值 = 128k 系列 → ~120k 已超阈值 → shouldCompact = true ✓

5. 【首轮】200k 默认 → 阈值 187k → 120k < 187k → shouldCompact = false → return
   【修复后】阈值基于 128k → shouldCompact = true → 执行压缩 → continue
```

**starved 判定阈值**（`context.ts:361`）：

```js
starved: maxOutput < Math.min(MIN_USABLE_OUTPUT_TOKENS /* 4096 */, requestedOutput)
// maxOutput = clamp(window - estimatedInput - safetyBuffer)，下限 512
// → 等价于 estimatedInput ≥ window - safetyBuffer - 4095
// 128k 窗口、source='observed' 时 safetyBuffer = ceil(128000 × 3%) = 3840
// → 约 120,065 tokens 起每轮 starved
```

**为什么这是最严重的一条**：

1. **恢复路径存在但恒不生效** —— 代码表面有 fallback，实际被同一个错误的阈值门控，排查时极易误判为"压缩配额用完了"
2. **确定性、可复现** —— 不依赖内容形态，只要上下文超过学到的窗口就必然触发
3. **自愈不可能** —— 每多跑一轮上下文只会更多，同一位置每次复现
4. **对长程任务致命** —— SDK / 无人值守流程无法感知"该手动 /compact 了"，只能以错误退出

**观测特征**：约在窗口 94% 处开始出现
`API Error: Context is at ~94% of the 128000-token window ... This request was not sent.`，
且日志里**从未**出现 `tengu_autocompact_*` 或 `tengu_compact_*` 事件。

**修复**：把 `autoCompact.ts:365` 的 `toolUseContext.options.mainLoopModel` 换成上游键（OpenAI 通道用 `resolveOpenAIModel`），与 `getRequestBudget` 和 `recordObservedContextLimit` 对齐。

> **✅ 已修复（`690d453c`）**：`autoCompact.ts:371` 现为 `const model = getUpstreamModelName(toolUseContext.options.mainLoopModel)`，`compact.ts:662` 的压缩预算同样套用。四段链路键一致性已逐段核验（见 §3.3 P3-4-3 条目）。上述第 4→5→6 步的「阈值回落到 200k → shouldCompact=false」不再发生。带 2 个单测。

> **注意**：走 **Anthropic 兼容端点**（`ANTHROPIC_BASE_URL` → vLLM `/v1/messages`）的部署**不命中**这条。Anthropic 路径的读写键都是 `options.model`（`claude.ts:2935` `errorModel = options.model`），天然一致。

### 4.2 ~~【条件性硬中断】P2-1 / P2-2~~ —— 已由 `2542ea23` 修复

这两条的共同终点是 `compact.ts` 主循环：

```js
if (!truncated || truncated === messagesToSummarize) {
  throw new Error(ERROR_MESSAGE_PROMPT_TOO_LONG)
}
```

抛出后按 4.0 的第二条链走：autocompact 计数 → 请求照发 → reactive compact 重跑同一压缩 → 同样失败 → `prompt_too_long`。

> **✅ 已修复（`2542ea23`）**：这两条的共同终点已消除。
> - P2-1 → `truncateToolResultContentToTokens` 支持数组形态，保留 text 前缀、丢弃非 text 块，不再返回 `null`
> - P2-2 → 比例收缩无进展时回落 `truncateHeadForPTLRetry`，至少丢 1 回合，不再把首次重试当耗尽
>
> 各带 1 个专项用例。剩余放弃场景（连 marker 都放不下 / 单回合无 tool_result 可剥）属确实无可丢弃，是合理行为。

#### 4.2.1 P2-1：`tool_result` 数组形态无法截断（原问题记录）

`compact.ts:333-334` 的「最新一条」截断只认字符串：

```js
const text = newestBlock?.content
if (typeof text === 'string') { /* ...截断... */ }
// 数组形态：跳过 → replacements.size === 0 → return null → 压缩放弃
```

`tool_result.content` 在生产里**确实是数组**（`utils/messages.ts:2872` 的 `Array.isArray(existing)`、`utils/toolResultStorage.ts` 的 `hasImageBlock` / `contentTokens`）。

**触发场景**（长程多模态 agent 的常规操作）：

- 单个 Read 返回一个大文件 → 只有 1 个 tool_result → `removable` 为空 → 必须截断最新一条 → 是数组 → 返回 null
- 一张截图 / 一页 PDF / 一个 MCP 返回结构化结果 → 同上

**注意**：`c64577f4` 修好的是**字符串形态**的单回合场景（16 个并行 Read），数组形态恰好漏在外。

#### 4.2.2 P2-2：gap<2% 比例收缩 no-op（原问题记录）

`compact.ts:484`：

```js
if (tokenGap * 50 < estimated) {
  return truncateHeadToTokenBudget(messages, retryBudget)  // 可能返回原数组
}
return truncateHeadForPTLRetry(messages, ptlResponse)      // 旧路径，会丢组
```

`truncateHeadToTokenBudget` 在 `total <= budgetTokens` 时返回**原数组**，调用方判为「无进展」直接放弃。

**触发条件**：多回合 + 服务端 gap 极小（vLLM + Qwen 的典型特征，tokenizer 比 chars/4 高约 6%）+ messages 本身已低于 `0.7 × compactInputBudget`（即超限主因是 system + tools 而非 messages）。

**这是一处回归**：`946f8286` 加这个分支本意是修「gap 太小丢不动」，但当 messages 本身不大时，它把旧行为（按 gap 至少丢 1 组）退化成了「首次重试即放弃」。

### 4.3 只降级、不中断的问题

| 编号 | 表现 | 为什么通常能自愈 |
|---|---|---|
| P1-1 | 压缩重试按陈旧的大预算收缩，3 次后可能抛异常 | 内容可丢时 `0.7³` 通常能挤到真实窗口以下；不可丢时并入 4.2（现已修） |
| P1-2 | 反复 400/413 + 过度压缩 | reactive compact 按 `0.7ⁿ` 收缩，3 次内一般能落到真实窗口下，下一轮成功 |
| P2-3 | 摘要质量下降、上下文被静默削减 | 不抛异常，任务继续 |
| P3-1 / P3-2 | fallback 预留偏小 / 剥离结果未校验 | 有 `MAX_PTL_RETRIES` 与 `?? result` 兜底 |
| P3-3 | 排队行常驻、gate ticket 泄漏 | 纯显示层，不影响请求与结果 |
| P3-4-1 | 同一迭代可能二次压缩，浪费一次摘要 | 第二次压缩基于已收缩的历史，通常成功 |
| P3-4-2 | fork 清零主轮的 413 降档 / 派发上限 | 下个回合重新 arm，最坏多一次 413 |
| **P4-1** | **预测式压缩在 OpenAI 通道失效，UI 百分比失真** | **starved 兜底已修，撞窗时仍会压；代价是每轮多一次 starved 往返** |
| **P4-2** | **CI 若设 `CLAUDE_CODE_USE_OPENAI`，5 个 budget 断言失败** | **仅测试环境，不影响运行时** |

### 4.4 按接入方式判断命中范围（复检后）

| 接入方式 | 首轮命中的硬中断 | 复检后 |
|---|---|---|
| vLLM 走 **Anthropic 兼容端点**（`ANTHROPIC_BASE_URL`） | P2-1、P2-2（P1-1 会加重） | **均已修**；剩 P1-1/P1-2 降级 |
| vLLM 走 **OpenAI 兼容端点**（`OPENAI_BASE_URL`） | 上述 + P3-4-3（确定性） | **均已修**；剩 P4-1（预测式压缩失效，不中断） |
| 官方 Anthropic API | P2-1、P2-2 | **均已修**；模型窗口固定，P3-4-3/P4-1 不适用 |

### 4.5 首轮建议的最小修复集 —— 已全部落地

| 首轮建议 | 落地情况 |
|---|---|
| 1. `autoCompact.ts:365` 换上游键 | ✅ `690d453c`（`autoCompact.ts:371`） |
| 2. `compact.ts:334` 截断支持数组 content | ✅ `2542ea23`（`truncateToolResultContentToTokens`） |
| 3. `compact.ts:484` 比例收缩无进展时回落 | ✅ `2542ea23`（`compact.ts:546-556`） |

三项均已进入代码并各带测试。

### 4.6 复检结论（tip `2542ea23`）

**硬中断风险已清零。** 首轮标记的两条「会直接中断长程任务且不会 fallback」的路径全部关闭：

| 风险 | 首轮 | 复检 |
|---|---|---|
| OpenAI 通道 starved 死锁（P3-4-3） | 确定性、每轮复现、自愈不可能 | **修复**，四段链路键已对齐，带 2 单测 |
| 压缩首次重试即抛 PTL（P2-1/P2-2） | 条件性硬中断 | **修复**，数组形态与停滞回落均覆盖，带 2 单测 |

**剩余风险等级下降为「降级」**：P1-2 仍会在设 `CLAUDE_CODE_MAX_CONTEXT_TOKENS` 时导致反复 400 + 过度压缩；P4-1 使预测式压缩在 OpenAI 通道失效（撞窗才压）。两者都不会让任务中断，但会浪费轮次与上下文。

**仍需关注的两项新发现**：
- **P4-2** 是**立即会咬人的测试问题**：`getCompactInputBudgetTokens` 现在依赖 `getAPIProvider()`，若 CI 环境有 `CLAUDE_CODE_USE_OPENAI`，5 个 budget 断言会失败。建议优先补 `beforeEach` 清理。
- **P4-1** 建议把 `getUpstreamModelName` 提升到 `getAutoCompactThreshold` / `getEffectiveContextWindowSize` 内部统一套用，避免以后新增调用点又漏。

---

## 五、主题二：vLLM 排队显示影响评估

### 结论：未受影响

两轮共 **12 个提交**里，只有 `85cb292b` 碰过排队链路。其余 11 个提交的排队相关标识符出现次数均为 **0**。

| 文件 | `dev` → `fix` |
|---|---|
| `src/services/api/vllmQueue/`（整目录，10 文件） | **0** — tree hash 与 `dev` 完全一致 |
| `src/services/api/client.ts` | +40（仍是 `85cb292b`） |
| `src/services/api/openai/index.ts` | 0 |
| `src/hooks/useQueueStatusLine.ts` | 0 |
| `src/screens/REPL.tsx` | 0 |
| `src/utils/settings/types.ts` | 0 |
| `tests/smoke/vllm-queue-*.test.ts` | 0 |

逐提交核对（排队标识符出现次数）：

| 提交 | 次数 | 提交 | 次数 |
|---|---|---|---|
| `2542ea23` | 0 | `946f8286` | 0 |
| `690d453c` | 0 | `c7e28ea8` | 0 |
| `c64577f4` | 0 | `876bcd9a` | 0 |
| `f1025b27` | 0 | `c277ce6c` | 0 |
| `8bef038b` | 0 | `c000e080` | 0 |
| `08e0c84b` | 0 | `85cb292b` | **1（`client.ts` +40）** |

- `690d453c` 改的是 `utils/model/upstreamModel.ts` + `services/compact/`，与 gate / probe / ledger / statusStore 无交集
- `2542ea23` 改的是 `services/compact/compact.ts` 的 tool_result 截断，与排队无交集
- `f1025b27` 改的是 `utils/context.ts` 的窗口解析，排队模块不读窗口

### 唯一一条跨模块耦合

`f1025b27`（P1-2）使 413 自学习失效 → 请求更容易撞 400/413 → 更多错误响应走 `attachQueueDisposeToBody` 的非 SSE 分支 → `85cb292b` 那 40 行代码的暴露面变大。`690d453c` 修好 starved 恢复后，这条耦合的暴露面**略有收窄**（压缩能正常触发，硬撞 400 的次数减少），但 P1-2 本身未修，仍存在。

#### P3-3 `wrapped.getReader()` 在 try 外，抛错时 gate 不 dispose

**位置**：`client.ts:525`

```js
const readAllText = async (): Promise<string> => {
  const r = wrapped.getReader()   // ← 在 try 之外
  ...
  try { ... } catch (err) { finish(); throw err } finally { ... }
  finish()
  return out
}
```

**触发条件**：`res.body` 已被其他 reader 锁住后再调 `res.text()` / `res.json()`。

**影响**：`finish()` 不会执行 → gate 的 dispose 永不触发 → ledger ticket 泄漏 → 同端点后续请求 `aheadLocal ≥ 1` → `selfLikelyRunning` 恒为 false → 排队行常驻（即使请求在正常推理）。进程内不可恢复。

**其他边界**：该覆盖只处理 `text` / `json`，`arrayBuffer()` / `blob()` / `formData()` / `res.clone()` 仍走 native body；且这 40 行**零测试**（`vllm-queue-dispose-timing.test.ts` 的用例都是直接 `res.body.getReader()`）。

**建议**：把 `wrapped.getReader()` 挪进 try 并在 catch 中 `finish()`。

---

## 六、建议修复优先级（复检后）

首轮的第 1 档（两项阻断）**已全部修复**。当前排序：

| 优先级 | 编号 | 动作 | 理由 |
|---|---|---|---|
| **1（阻断）** | **P4-2** | `compact-budget-cjk.test.ts` 的 `beforeEach` 补 `delete process.env.CLAUDE_CODE_USE_OPENAI` / `OPENAI_MODEL` | `getCompactInputBudgetTokens` 现依赖 `getAPIProvider()`；CI 若设该 env，5 个 budget 断言必失败——这是**立刻会咬人**的测试问题，改动 2 行 |
| 2 | P1-2 | env 改为「与 observed 取 min」，或让 observed 保留向下钳制；补 env vs observed / env vs model-map 组合用例 | 413 自学习与 `/context clear-observed` 在设 env 时全失效；唯一还会造成「反复 400 + 过度压缩」的降级 |
| 3 | P4-1 | 把 `getUpstreamModelName` 提升到 `getAutoCompactThreshold` / `getEffectiveContextWindowSize` 内部统一套用 | 现在 6 处调用点仍漏；集中一处可避免以后新增调用点再漏，且恢复预测式压缩 |
| 4 | P1-1 | `compactInputBudget` 移入循环，或学到新上限后重算 | 「压缩过程中上限变化」主线在单次压缩内仍失效 |
| 5 | P2-3 | 剥离 tool_result 时补独立 log event（记录剥离块数与节省 token） | 现在 `droppedMessages: 0` 误导，线上无法定位摘要质量下降 |
| 6 | P3-3 | `wrapped.getReader()` 挪进 try，catch 中 `finish()` | ticket 泄漏会导致排队行永久常驻 |
| 7 | P3-4-1 / P3-4-2 | 重算 `payloadTokenEstimate`；fork 入口跳过预算重置 | 二次压缩与预算清零，条件性，浪费一次摘要 |
| 8 | P3-1 / P3-2 | fallback 改用 `estimateTokensFromPayload`；剥离结果返回前校验预算 | 精度与健壮性 |

> **验收建议**：
> - OpenAI 通道用「别名 ≠ 上游模型」的配置跑一轮超窗任务 → 应看到自动压缩而非 `budget_starved` 退出（验证 `690d453c`）
> - 用「单个大文件 Read」与「一张截图 / 一页 PDF」各跑一轮超窗任务 → 两者都应看到压缩成功（验证 `2542ea23` 的字符串与数组双形态）
> - 设 `CLAUDE_CODE_USE_OPENAI=1` 跑 `bun test tests/smoke/compact-budget-cjk.test.ts` → 预期当前失败，验证 P4-2

---

## 七、附录

### 7.1 验证状态

| 项目 | 状态 |
|---|---|
| 静态代码审查 | 已完成（全部 **12 个提交**，两轮） |
| 单元测试 | **未运行**（环境缺 bun） |
| 类型检查 | **未运行**（环境缺 bun） |
| 真机验证 | **未执行** |

本报告所有结论均基于静态审查。已修复项（P3-4-3 / P2-1 / P2-2）均带单测但本地未执行；建议按 §6 的验收建议在真机复现确认。P1-2、P4-1、P4-2 为静态推断，需补测验证。

### 7.2 复现与核对命令

```bash
git clone https://github.com/dreandnought/claude-code.git
cd claude-code
git checkout origin/fix/dev0.0.9-realtest   # tip 2542ea23

# 变更范围
git log --oneline origin/dev..HEAD                      # 应 12 个提交
git diff --stat origin/dev HEAD                          # 13 文件 +812 −62

# 排队模块是否被改动（应只有 client.ts +40）
git diff --stat origin/dev HEAD -- src/services/api/vllmQueue/
git rev-parse origin/dev:src/services/api/vllmQueue origin/fix/dev0.0.9-realtest:src/services/api/vllmQueue

# 逐提交排队标识符计数（应只有 85cb292b 为 1，其余 0）
for c in $(git log --format=%h origin/dev..HEAD); do
  printf "%s  %s\n" "$c" "$(git show $c | grep -cE 'withQueueHints|attachQueueDisposeToBody|gateStream|vllmQueue|queueDisplay|metricsProbe')"
done

# 上游键修复是否到位
grep -n "getUpstreamModelName" src/services/compact/autoCompact.ts src/services/compact/compact.ts

# 运行测试（需 bun >= 1.3.0）
bun test src/services/compact/__tests__/truncateRetry.test.ts   # 8 用例
bun test src/utils/model/__tests__/upstreamModel.test.ts        # 2 用例
bun test tests/smoke/

# P4-2 复现：设 env 后跑 budget 测试
CLAUDE_CODE_USE_OPENAI=1 bun test tests/smoke/compact-budget-cjk.test.ts
```

### 7.3 关键代码位置索引

| 符号 | 文件:行 |
|---|---|
| `truncateToolResultContentToTokens()`（字符串 + 数组双形态） | `src/services/compact/compact.ts:274` |
| `stripToolResultsToBudget()` | `src/services/compact/compact.ts:344` |
| `truncateHeadForPTLRetry()` | `src/services/compact/compact.ts:449` |
| `shrinkForRetry()`（导出，gap<2% 回落分支） | `src/services/compact/compact.ts:526-556` |
| `truncateHeadToTokenBudget()` | `src/services/compact/compact.ts:591` |
| `getCompactInputBudgetTokens()`（内套上游键） | `src/services/compact/compact.ts:655-663` |
| 压缩失败抛出 PTL | `src/services/compact/compact.ts:938-942` |
| `COMPACT_FALLBACK_PAYLOAD_RESERVE_TOKENS` | `src/services/compact/compact.ts:682` |
| `compactInputBudget`（循环外 const） | `src/services/compact/compact.ts:872` |
| `partialInputBudget`（partial compact 路径，同样循环外） | `src/services/compact/compact.ts:1331` |
| fallback 发送前闸门 | `src/services/compact/compact.ts:1831-1855` |
| **`getUpstreamModelName()`（本轮新增）** | `src/utils/model/upstreamModel.ts:14-16` |
| **压缩阈值改用上游键** | `src/services/compact/autoCompact.ts:371` |
| autocompact 异常吞掉 + 失败计数 | `src/services/compact/autoCompact.ts:445` |
| `resolveContextWindow()`（env 第 0 步优先） | `src/utils/context.ts:125-147` |
| `starved` 判定 | `src/utils/context.ts:361` |
| **`calculateTokenWarningState(..., mainLoopModel)`（P4-1，仍错）** | `src/query.ts:882` |
| **预测式压缩 `getEffectiveContextWindowSize(model)`（P4-1，仍错）** | `src/query.ts:972-978` |
| `resetProvisionalOverflowDownscale()` | `src/query.ts:478` |
| `resetLongContextDispatchBudget()` | `src/query.ts:482` |
| `BlockingRecoveryCoordinator` 实例化 | `src/query.ts:852` |
| `payloadTokenEstimate`（只算一次） | `src/query.ts:864` |
| 预测式压缩 `{ force: true }` | `src/query.ts:996` |
| `budget_starved` 恢复路径（autocompact 一次） | `src/query.ts:1629-1696` |
| `prompt_too_long` 收尾 return | `src/query.ts:1614` |
| **`getAutoCompactThreshold(mainLoopModel)`（P4-1，swarm 路径）** | `src/utils/swarm/inProcessRunner.ts:1098` |
| **UI 阈值渲染（P4-1，仍错）** | `src/components/TokenWarning.tsx:70/107`、`src/components/PromptInput/Notifications.tsx:80` |
| **`compact-budget-cjk.test.ts` beforeEach（P4-2）** | `tests/smoke/compact-budget-cjk.test.ts:44-50` |
| `attachQueueDisposeToBody()` | `src/services/api/client.ts:458` |
| `readAllText` / `wrapped.getReader()` | `src/services/api/client.ts:524-525` |
