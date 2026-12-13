# 代码审查报告：`fix/dev0.0.9-realtest`

| 项目 | 内容 |
|---|---|
| 仓库 | `dreandnought/claude-code` |
| 审查分支 | `fix/dev0.0.9-realtest` |
| 基线分支 | `dev`（HEAD `9019e130`） |
| 审查时间 | 2026-12-13 |
| 审查范围 | `dev..fix/dev0.0.9-realtest` 全部 10 个提交（11 文件，+602 / −59） |
| 版本 | `2.8.5-dev0.0.9` |
| 审查方式 | 静态代码审查。**未运行测试与类型检查**（构建环境缺 bun，`package.json` 要求 `bun >= 1.3.0`） |

---

## 一、结论摘要

`fix/dev0.0.9-realtest` 是 `dev` 的严格快进（领先 10 个提交，落后 0 个）。本轮审查聚焦两个问题：

**1. 可变上下文上限下的压缩机制是否修复完善？—— 方向正确，但仍有关键缺口。**

`c64577f4` 补上了最重要的一个洞：单 API 回合（16 个并行 Read → 一个巨大 tool_result 消息）不再直接放弃压缩，转为剥离 tool_result 负载。fallback 路径也加了发送前闸门。但「上下文上限在压缩过程中变化」这条主线**仍未闭环**：预算在循环外只算一次，且新提交的 `f1025b27` 让环境变量压过了服务端自学习值，使 413 自学习在设了环境变量时彻底失效。

**2. vLLM 排队显示是否受影响？—— 未受影响。**

两个新提交的排队相关标识符出现次数为 0。`src/services/api/vllmQueue/` 整目录 tree hash 与 `dev` 完全一致。`dev..fix` 对排队链路的唯一改动仍是 `85cb292b` 的 `client.ts` +40 行。

**3. 有没有会直接中断长程 Agent 自动化流程、且不会自动 fallback 的问题？—— 有，两条。**

- **P3-4-3（OpenAI 通道阈值键错配）**：确定性、永久。`budget_starved` 的恢复路径本身被错误的阈值门控掉，压缩永不触发，每轮复现。
- **P2-1 / P2-2（压缩自身抛异常）**：条件性。压缩首次重试即抛 PTL，reactive compact 重跑同一次压缩同样失败，本轮以 `prompt_too_long` 结束。

详见第四章。

| 编号 | 问题 | 严重度 | 长程影响 | 位置 |
|---|---|---|---|---|
| P1-1 | 压缩预算在循环外只算一次，压缩中学到的更低窗口不生效 | **高** | 条件性硬中断 | `compact.ts:803` |
| P1-2 | env 压过 observed，413 自学习与 `/context clear-observed` 失效 | **高** | 降级（过度压缩 + 反复 400） | `context.ts:125-147` |
| P2-1 | tool_result 数组形态无法截断，单个巨大数组型结果仍放弃压缩 | 中 | **硬中断** | `compact.ts:327-349` |
| P2-2 | gap<2% 比例收缩在多回合下可能 no-op，退化为首次重试即放弃 | 中 | **硬中断** | `compact.ts:463-491` |
| P2-3 | 正常压缩也会静默剥离 tool_result，且日志 `droppedMessages: 0` 误导 | 中 | 摘要质量下降 | `compact.ts:807` |
| P3-1 | fallback 负载预留 2048 token 对 MCP 工具多的场景偏小 | 低 | 无 | `compact.ts:613` |
| P3-2 | 剥离结果可能仍超预算，函数不校验直接返回 | 低 | 无（有重试兜底） | `compact.ts:327-349` |
| P3-3 | `wrapped.getReader()` 在 try 外，抛错时 gate 不 dispose | 低 | 无（仅显示） | `client.ts:525` |
| P3-4 | 上一轮标记的三个跨批次问题本轮未处理 | 低 | **第 3 项为硬中断** | `query.ts:864 / 478 / 阈值键` |

---

## 二、变更清单

`dev..fix` 共 10 个提交，按主题分组：

### 压缩机制（5 个）

| 提交 | 时间 | 标题 | 规模 |
|---|---|---|---|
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

- 新增 `src/services/compact/__tests__/truncateRetry.test.ts`（6 用例，随 `c64577f4`）
- `tests/smoke/long-context-dispatch.test.ts` +24（随 `c000e080`）
- **其余 8 个提交零测试**

---

## 三、主题一：可变上下文上限下的压缩机制

### 3.1 已修复的部分

#### （1）单 API 回合不再放弃压缩 —— 本轮最重要的修复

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

### 3.2 遗留问题

#### P1-1 压缩预算在循环外只算一次 —— 「可变上限」主线在单次压缩内仍失效

**位置**：`compact.ts:803`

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

#### P2-1 tool_result 数组形态无法截断

**位置**：`compact.ts:327-349`

```js
const text = newestBlock?.content
if (typeof text === 'string') {
  // ... 截断到 available ...
  setReplacement(newest, clipped)
}
// 数组形态：什么都不做
if (replacements.size === 0) return null   // → 压缩放弃
```

**问题**：`tool_result.content` 在生产中**确有数组形态**——`utils/messages.ts:2872 smooshIntoToolResult` 显式处理 `Array.isArray(existing)`；`utils/toolResultStorage.ts` 提供 `hasImageBlock` / `contentSize` / `contentTokens` 处理双形态。

当满足以下任一条件且最新一条是数组形态时，函数返回 `null` → 压缩放弃：

- 只有 1 个 tool_result（`removable` 为空，必然走到截断分支）
- 剥光所有非最新仍不够

**影响**：这正是 `c64577f4` 想解决的场景（单个巨大 tool_result），在数组形态下没有解决。

**建议**：复用 `toolResultStorage` 已有的 `contentTokens` / `hasImageBlock`，让截断分支支持数组 content（可保留首个 text block 的前缀）。

#### P2-2 gap<2% 比例收缩在多回合下可能 no-op

**位置**：`compact.ts:463-491`（`shrinkForRetry`）+ `compact.ts:522`（`truncateHeadToTokenBudget`）

```js
if (tokenGap * 50 < estimated) {
  return truncateHeadToTokenBudget(messages, retryBudget)   // 可能返回原数组
}
return truncateHeadForPTLRetry(messages, ptlResponse)
```

`truncateHeadToTokenBudget` 在 `total <= budgetTokens` 时返回**原数组**，调用方 `if (!truncated || truncated === messagesToSummarize)` 判为放弃并抛 `ERROR_MESSAGE_PROMPT_TOO_LONG`。

**触发条件**：messages 本身已低于 `0.7 × compactInputBudget`（超限主因是 system + tools 而非 messages），且服务端 gap 很小（vLLM+Qwen 场景常见，tokenizer 比 chars/4 估算高约 6%）。

**影响**：从旧的「按 gap 丢 1 组再试」退化成「首次重试即放弃」。`c64577f4` 缓解了单回合场景（现在能剥 tool_result），多回合场景未变。

**建议**：在 `truncateHeadToTokenBudget` 返回原数组时，回落到 `truncateHeadForPTLRetry` 的 gap 路径；或让比例收缩在「无进展」时至少丢 1 组。

#### P2-3 正常压缩也会静默剥离 tool_result，且日志误导

**位置**：`compact.ts:807`（主循环顶部的 fit 调用）

`truncateHeadToTokenBudget` 现在会返回剥离过 tool_result 的数组，而它**不只在 PTL 重试路径被调用**——主循环顶部每次压缩都会调用。

**影响**：

1. 普通压缩在「丢整回合不够」时会静默把工具输出替换为标记文本，摘要质量下降且用户无感知
2. 观测性误导：`tengu_compact_input_truncated_for_budget` 只记 `droppedMessages`，剥离不改变消息数 → 该事件会记 `droppedMessages: 0`，看不出发生了剥离

**建议**：剥离时补一条独立 log event（如 `tengu_compact_tool_results_elided`，记录剥离块数与节省 token 数）；或把剥离限制在 PTL 重试路径，正常压缩只丢整回合。

#### P3-1 fallback 负载预留偏小

**位置**：`compact.ts:613`

```js
const COMPACT_FALLBACK_PAYLOAD_RESERVE_TOKENS = 2_048
```

注释说明是给 fallback 的 system prompt + tools 预留。system prompt 是一行（无问题），但 tools 在 `useSearchExtraTools` 时为 `FileReadTool + SearchExtraToolsTool + 全部 MCP 工具`（`compact.ts:1742-1750`），MCP 工具多时 schema 远超 2048 token。

**建议**：改用现成的 `estimateTokensFromPayload({ system, messages, tools })` 做精确口径，而非固定预留。

#### P3-2 剥离结果可能仍超预算，函数不校验

**位置**：`compact.ts:335-347`

截断循环在 `keepChars === 0` 时退出，此时 marker 本身可能仍超过 `available`，函数照样返回结果。调用方 `truncateHeadToTokenBudget` 用 `?? result` 兜底、`shrinkForRetry` 靠 `!== messagesToSummarize` 判进度，因此不会死循环（`MAX_PTL_RETRIES = 3` 兜底），但「返回了仍超预算的结果」无人校验。

**建议**：返回前校验 `estimateMessages(result) <= budgetTokens`，不满足时返回 null 让调用方走放弃分支（而非静默返回一个必然失败的请求）。

#### P3-4 上一轮标记、本轮未处理的三个跨批次问题

| 问题 | 位置 | 说明 |
|---|---|---|
| 过期 `payloadTokenEstimate` + `{force:true}` → 同一迭代可能二次压缩 | `query.ts:864` / `query.ts:996` | blocking recovery 压缩成功后未重算 payload 估计；预测式压缩块用过期大值再触发一次强制压缩。`BlockingRecoveryCoordinator` 在预测路径上只被 `record`、从不被 `next()` 门控 |
| fork 重置主轮派发预算 | `query.ts:478` / `query.ts:482` | `resetProvisionalOverflowDownscale()` / `resetLongContextDispatchBudget()` 在 `queryLoop` 入口无条件执行，compact 的 summarizer fork 会清零主轮已 armed 的 3 次上限 |
| OpenAI 通道压缩阈值仍用会话模型键 | `query.ts` / `autoCompact.ts` / `compact.ts:803` | `c277ce6c` / `876bcd9a` 只修了 `/context` 面板与 clear 命令；真正的决策路径（`calculateTokenWarningState`、`getEffectiveContextWindowSize`、`getAutoCompactThreshold`、`getCompactInputBudgetTokens`）仍用 `mainLoopModel`。学习值写在 `resolveOpenAIModel()` 上游键下，请求预算也用上游键 → 阈值与预算错配 |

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
  → autoCompactIfNeeded catch（autoCompact.ts:439）→ return { wasCompacted: false, consecutiveFailures }
  → 请求照发 → 服务端 PTL
  → reactive compact 重跑 compactConversation（相同输入、相同分支）
  → 同样抛出 → tryReactiveCompact catch 吞成 null
  → query.ts:1614 yield 错误，return { reason: 'prompt_too_long' }
```

**关键结论：压缩本身失败时，reactive compact 只是把同一次压缩再跑一遍，不存在第二层不同的恢复手段。**

### 4.1 【确定性硬中断】P3-4-3 —— `budget_starved` 的恢复路径是空操作

**受影响对象**：走 **OpenAI 兼容端点**、且 `resolveOpenAIModel(sessionModel) !== sessionModel` 的部署（设了 `OPENAI_MODEL`，或会话模型是 Claude 别名而被映射到别的上游模型）。

**完整链路**：

```
1. 请求预算用上游键 openai/index.ts:396  getRequestBudget(openaiModel, ...)
   → 学到 128k 窗口 → 上下文到 ~120k 时 available ≤ 4095 → budget.starved = true

2. openai/index.ts:407  yield createAssistantAPIErrorMessage(...); return

3. query.ts:1629 识别 isBudgetStarvation
   条件 !budgetLimitedCompactAttempted && isAutoCompactEnabled() 成立
   → deps.autocompact(messagesForQuery, ..., querySource, tracking, snipTokensFreed)   ← 未传 force

4. autoCompact.ts:365  const model = toolUseContext.options.mainLoopModel   ← 会话别名
   autoCompact.ts:388  autoCompactThreshold: getAutoCompactThreshold(model)
   → getEffectiveContextWindowSize(mainLoopModel)
   → resolveContextWindow(mainLoopModel)
   → getObservedContextLimit(mainLoopModel)      ← 查不到（学到的值键在上游模型名下）
   → 回落到 MODEL_CONTEXT_WINDOW_DEFAULT = 200_000

5. 当前 ~120k < 阈值 187k → shouldCompact = false
   → return { wasCompacted: false }

6. query.ts:1693  yield starvedMessage; return { reason: 'budget_starved' }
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

> **注意**：走 **Anthropic 兼容端点**（`ANTHROPIC_BASE_URL` → vLLM `/v1/messages`）的部署**不命中**这条。Anthropic 路径的读写键都是 `options.model`（`claude.ts:2935` `errorModel = options.model`），天然一致。

### 4.2 【条件性硬中断】P2-1 / P2-2 —— 压缩首次重试即抛 PTL

这两条的共同终点是 `compact.ts` 主循环：

```js
if (!truncated || truncated === messagesToSummarize) {
  throw new Error(ERROR_MESSAGE_PROMPT_TOO_LONG)
}
```

抛出后按 4.0 的第二条链走：autocompact 计数 → 请求照发 → reactive compact 重跑同一压缩 → 同样失败 → `prompt_too_long`。

#### P2-1：`tool_result` 数组形态无法截断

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

#### P2-2：gap<2% 比例收缩 no-op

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
| P1-1 | 压缩重试按陈旧的大预算收缩，3 次后可能抛异常 | 内容可丢时 `0.7³` 通常能挤到真实窗口以下；不可丢时并入 4.2 |
| P1-2 | 反复 400/413 + 过度压缩 | reactive compact 按 `0.7ⁿ` 收缩，3 次内一般能落到真实窗口下，下一轮成功 |
| P2-3 | 摘要质量下降、上下文被静默削减 | 不抛异常，任务继续 |
| P3-1 / P3-2 | fallback 预留偏小 / 剥离结果未校验 | 有 `MAX_PTL_RETRIES` 与 `?? result` 兜底 |
| P3-3 | 排队行常驻、gate ticket 泄漏 | 纯显示层，不影响请求与结果 |

### 4.4 按接入方式判断命中范围

| 接入方式 | 命中的硬中断路径 |
|---|---|
| vLLM 走 **Anthropic 兼容端点**（`ANTHROPIC_BASE_URL`） | P2-1、P2-2（P1-1 会加重） |
| vLLM 走 **OpenAI 兼容端点**（`OPENAI_BASE_URL`） | 上述全部 + **P3-4-3（确定性、每轮复现）** |
| 官方 Anthropic API | P2-1、P2-2（模型窗口固定，P3-4-3 不适用） |

### 4.5 最小修复集（若只能改三处）

1. `autoCompact.ts:365` 的 `mainLoopModel` → 上游键。一行，直接复活 `budget_starved` 的恢复路径，投入产出比最高。
2. `compact.ts:334` 的截断分支支持数组 content（复用 `toolResultStorage.contentTokens` / `hasImageBlock`）。
3. `compact.ts:484` 的比例收缩在无进展时回落到 `truncateHeadForPTLRetry`，恢复「至少丢 1 组」。

---

## 五、主题二：vLLM 排队显示影响评估

### 结论：未受影响

两个新提交（`f1025b27`、`c64577f4`）的排队相关标识符出现次数为 **0**。

| 文件 | `dev` → `fix` |
|---|---|
| `src/services/api/vllmQueue/`（整目录，10 文件） | **0** — tree hash 与 `dev` 完全一致 |
| `src/services/api/client.ts` | +40（仍是 `85cb292b`） |
| `src/services/api/openai/index.ts` | 0 |
| `src/hooks/useQueueStatusLine.ts` | 0 |
| `src/screens/REPL.tsx` | 0 |
| `src/utils/settings/types.ts` | 0 |
| `tests/smoke/vllm-queue-*.test.ts` | 0 |

- `f1025b27` 改的是 `utils/context.ts` 的窗口解析，排队模块不读窗口
- `c64577f4` 改的是 `services/compact/`，与 gate / probe / ledger / statusStore 无交集

### 唯一一条跨模块耦合

`f1025b27`（P1-2）使 413 自学习失效 → 请求更容易撞 400/413 → 更多错误响应走 `attachQueueDisposeToBody` 的非 SSE 分支 → `85cb292b` 那 40 行代码的暴露面变大。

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

## 六、建议修复优先级

排序依据：先看在长程 Agent 场景下是否**确定性硬中断且无 fallback**（第 1、2 档），再看是否**条件性硬中断**（第 3、4 档），最后是质量与显示问题。

| 优先级 | 编号 | 动作 | 理由 |
|---|---|---|---|
| **1（阻断）** | P3-4-3 | `autoCompact.ts:365` 的 `mainLoopModel` 换成上游键（OpenAI 通道用 `resolveOpenAIModel`） | 一行改动即复活 `budget_starved` 的恢复路径；不改则 OpenAI 通道长程任务在学到的窗口处**永久死锁** |
| **1（阻断）** | P2-1 | tool_result 截断支持数组 content（复用 `toolResultStorage.contentTokens` / `hasImageBlock`） | 单个大文件 / 截图 / PDF 是长程 agent 的常规操作，当前必然压缩失败并中断本轮 |
| 2 | P2-2 | 比例收缩无进展时回落到 `truncateHeadForPTLRetry`，或至少丢 1 组 | vLLM+Qwen 的典型 gap 特征，会把旧行为退化成首次重试即放弃 |
| 3 | P1-2 | env 改为「与 observed 取 min」，或让 observed 保留向下钳制；补 env vs observed / env vs model-map 组合用例 | 413 自学习与 `/context clear-observed` 在设 env 时全失效；会放大第 1 档的中断概率 |
| 4 | P1-1 | `compactInputBudget` 移入循环，或学到新上限后重算 | 「压缩过程中上限变化」主线在单次压缩内仍失效 |
| 5 | P2-3 | 剥离 tool_result 时补独立 log event | 现在 `droppedMessages: 0` 误导，线上无法定位摘要质量下降 |
| 6 | P3-3 | `wrapped.getReader()` 挪进 try | ticket 泄漏会导致排队行永久常驻 |
| 7 | P3-1 / P3-2 | fallback 改用 `estimateTokensFromPayload`；剥离结果返回前校验预算 | 精度与健壮性 |

> 第 1 档两项建议同时进入验收：OpenAI 通道用「别名 ≠ 上游模型」的配置跑一轮超窗任务；Anthropic 通道用「单个大文件 Read」跑一轮超窗任务。两者都应看到自动压缩而非错误退出。

---

## 七、附录

### 7.1 验证状态

| 项目 | 状态 |
|---|---|
| 静态代码审查 | 已完成（全部 10 个提交） |
| 单元测试 | **未运行**（环境缺 bun） |
| 类型检查 | **未运行**（环境缺 bun） |
| 真机验证 | **未执行** |

本报告所有结论均基于静态审查。P1-2、P2-1、P2-2、P3-4-3 建议在补测后用真机复现确认；其中 P3-4-3 的复现配置见 4.1 节「受影响对象」。

### 7.2 复现与核对命令

```bash
git clone https://github.com/dreandnought/claude-code.git
cd claude-code
git checkout origin/fix/dev0.0.9-realtest

# 变更范围
git log --oneline origin/dev..HEAD
git diff --stat origin/dev HEAD

# 排队模块是否被改动（应输出 0）
git diff --stat origin/dev HEAD -- src/services/api/vllmQueue/
git rev-parse origin/dev:src/services/api/vllmQueue origin/fix/dev0.0.9-realtest:src/services/api/vllmQueue

# 运行测试（需 bun >= 1.3.0）
bun test src/services/compact/__tests__/truncateRetry.test.ts
bun test tests/smoke/
```

### 7.3 关键代码位置索引

| 符号 | 文件:行 |
|---|---|
| `stripToolResultsToBudget()` | `src/services/compact/compact.ts:274` |
| 最新一条截断（仅支持字符串 content） | `src/services/compact/compact.ts:327-349` |
| `truncateHeadForPTLRetry()` | `src/services/compact/compact.ts:386` |
| `shrinkForRetry()`（gap<2% 比例收缩分支） | `src/services/compact/compact.ts:463-491` |
| `truncateHeadToTokenBudget()` | `src/services/compact/compact.ts:522` |
| 压缩失败抛出 PTL | `src/services/compact/compact.ts:868` |
| `COMPACT_FALLBACK_PAYLOAD_RESERVE_TOKENS` | `src/services/compact/compact.ts:613` |
| `compactInputBudget`（循环外 const） | `src/services/compact/compact.ts:803` |
| fallback 发送前闸门 | `src/services/compact/compact.ts:1753-1790` |
| autocompact 异常吞掉 + 失败计数 | `src/services/compact/autoCompact.ts:439` |
| `const model = toolUseContext.options.mainLoopModel`（阈值键错配根源） | `src/services/compact/autoCompact.ts:365` |
| `resolveContextWindow()` | `src/utils/context.ts:125` |
| `starved` 判定 | `src/utils/context.ts:361` |
| `resetProvisionalOverflowDownscale()` | `src/query.ts:478` |
| `resetLongContextDispatchBudget()` | `src/query.ts:482` |
| `BlockingRecoveryCoordinator` 实例化 | `src/query.ts:852` |
| `payloadTokenEstimate` | `src/query.ts:864` |
| 预测式压缩 `{ force: true }` | `src/query.ts:996` |
| `budget_starved` 恢复路径（autocompact 一次） | `src/query.ts:1629-1696` |
| `prompt_too_long` 收尾 return | `src/query.ts:1614` |
| `attachQueueDisposeToBody()` | `src/services/api/client.ts:458` |
| `readAllText` / `wrapped.getReader()` | `src/services/api/client.ts:524-525` |
