# dev 0.0.7 / 0.0.8 代码 Review

- **审查对象**：`dreandnought/claude-code` `origin/dev` = `dce22f3`
- **基点**：`8d80e74`（上游 `claude-code-best/claude-code`，2026-10-26），dev 在其上 26 个提交
- **方法**：静态代码审查。行号均指 `origin/dev` 版本文件。未执行 `bun run typecheck` / `bun test`（dev 未检出到工作区）
- **日期**：2026-12-09

## 提交范围

| 版本 | 提交 | 内容 |
|---|---|---|
| 0.0.7 | `f382288b` | Fix Auto Classifier Unavailable Bug |
| 0.0.7 | `92a23b04` | compact 预算传 betas + 图片 token 估算 + CJK 测试 |
| 0.0.7 | `47340ddf` | 版本号 2.8.5-dev0.0.7 |
| 0.0.8 | `92f37a68` | 批次1：openai 413 自学习 + 压缩结果持久化死锁 + 摘要剥 think 前缀 |
| 0.0.8 | `dce22f34` | 批次2：G6/G8/G9 + 文档并入真机验收结论 |

---

## 一、配置语义（设计意图，非缺陷）

- `modelContextWindows`（per-model）与 `CLAUDE_CODE_MAX_CONTEXT_TOKENS`（全局）**需要手动填写**，这是本次新增能力的一部分；不填即回落 200k 默认，属预期行为。
- `maxContextTokens` 是**向下钳制**的全局上限（`context.ts:137-141`，仅 `cap < window` 生效），不能用来放大窗口。
- 自建端点无法通过 `/v1/models` 自动发现窗口：`isModelCapabilitiesEligible()` 要求官方域名（`modelCapabilities.ts:46-54`），`getModelCapability()` 恒 `undefined`。窗口只能来自 `modelContextWindows` / env / 400 自学习 / `[1m]` / 200k。

---

## 二、上下文窗口解析调用链

`resolveContextWindow(model, betas)`（`utils/context.ts:93`）优先级：
`modelContextWindows`（configured）与 `observed` 取最小（`model-map` / `observed`）→ `resolveContextWindowRaw`（env → `[1m]` → ChatGPT 表 → 能力表 → 1M betas → 200k）→ `maxContextTokens` 向下钳制（`settings-cap`）。

| 决策点 | 实现 | 一致性 |
|---|---|---|
| Anthropic 请求预算 | `claude.ts:1694` `getRequestBudget(options.model, {system,messages,tools}, maxOutput, betasParams)` | ✅ |
| OpenAI 请求预算 | `openai/index.ts:391` `getRequestBudget(openaiModel, …)`（无 betas） | ✅ |
| auto-compact 阈值 / blocking | `autoCompact.ts:33-49` `getEffectiveContextWindowSize` → `getContextWindowForModel(model, getSdkBetas())` | ✅ |
| compact 输入预算 | `compact.ts:377-387`（默认 `getSdkBetas()`，0.0.7 修复） | ✅ |
| `/context` 主窗口 | `analyzeContext.ts:968` 带 `getSdkBetas()` | ✅ |
| `/context` 输出预算 | `analyzeContext.ts:1385` `clampMaxOutputTokensToWindow`（**无 betas、用 `.default`**） | ⚠️ 见 P2-1 |

`observed` 学习表（`contextLimitOverride.ts`）：按 model 归一化（`trim().toLowerCase()`，不区分 endpoint），取最严格，值域 4096–20M，进程内不持久化。

---

## 三、0.0.7 功能项

### 1. Auto classifier unavailable — ✅ 根因正确、修复完整

根因链：`visibility.ts` 将 `auto_mode` / `classifier` / `bash_classifier` 等列入 `KNOWN_BACKGROUND` → `withQueueHints` 返回 `NOOP`；旧 `buildFetch` 用 `if (queueHandle)` 判断（NOOP truthy）→ `attachQueueDisposeToBody` 立即 `getReader()` 锁住 body → SDK `res.json()` 抛 `Body already used`。

修复三处：`gate.ts:42-51` 加 `active` 字段、`NOOP.active=false`；`client.ts:415` 改 `if (queueHandle?.active)`，`:425-427` 非 SSE 头到即 `dispose`，`:458-505` 惰性 reader；`openai/index.ts` `gateStream` 仅 active 时包流，`gateStreamUntilFirstChunk` 四路 `finish()`。

残留：active 句柄遇非 SSE 在响应头即释放排队位次（P3-3）。

### 2. compact 输入预算按 betas 取窗口 — ✅ 正确

`getCompactInputBudgetTokens(model, minSummaryTokens, betas = getSdkBetas())`，两处调用（`compact.ts:587`、`:1039`）只传 model，靠默认参数取会话 betas。显式传 `undefined` 会回落会话 betas（P3-1）。

### 3. 图片 token 估算 — ✅ 方向正确

`tokenRatio.ts` 识别 `type:'image'` / `'image_url'` / `data:image/`，按 `IMAGE_INPUT_TOKEN_ESTIMATE = 1600` 计；无图片时与旧实现（JSON + CJK 感知 chars/4）一致。`document`（PDF base64）仍按文本估算（偏大，不会漏发）。

### 4. 测试 — `vllm-queue-dispose-timing.test.ts` 钉住非流式 JSON 仍可 `res.json()`；`vllm-queue-model.test.ts` 断言 `h.active === false`；`compact-budget-cjk.test.ts` 覆盖图片与 1M beta。

---

## 四、0.0.8 功能项

### 1. openai 413/400 自学习 — ⚠️ 条件性缺陷（P1-1）

预算键 `openai/index.ts:266` `openaiModel = resolveOpenAIModel(options.model)` → `:391`；学习键 `:668` `learnContextOverflowFromError(options.model, error)`。`getObservedContextLimit` 是精确键匹配。
- 键对齐：只设 `OPENAI_MODEL` 且未显式指定模型（`getMainLoopModel` 回落 `OPENAI_MODEL`）。
- 键错配：显式 `--model` / claude 别名命中 `DEFAULT_MODEL_MAP`（如 `claude-sonnet-4-6 → gpt-4o`）/ 同时设 `OPENAI_DEFAULT_<FAMILY>_MODEL` 与 `OPENAI_MODEL`。

### 2. 压缩结果持久化死锁 — ✅ 正确

`query.ts:892`（预测式）与 `:1537`（budget-starved）补 `yield` post-compact 消息，与 pre-send（`:737`）、reactive（`:1457`）一致。`messagesForQuery = getMessagesAfterCompactBoundary(messages)`（`:532`）保证 `continue` 后取数正确；预测式有 `!compactionResult` 守卫；`budgetLimitedCompactAttempted` 在 while 外（`:466`），单轮只压一次。

### 3. 摘要剥 think 前缀 — ✅ 保守正确

`prompt.ts` `formatCompactSummary`：仅头部 2000 字符匹配 `Thinking|思考[:：]`，且需 `</think>`（<4000）或结构标记 `<analysis>` / `<summary>` / `Summary:`（<2000）才截断。边界：推理段内出现 `Summary:` 会提前截断；超 2000 字符推理头不处理。

### 4. G6 单轮增长分档 — ⚠️ 生效但有断崖（P1-5）

`autoCompact.ts:74-79`：`effectiveWindow ≥400k → 90k`、`≥200k → 60k`、否则 `15k`；`estimateMaxTurnGrowth = min(maxOutput, 20000) + growth`（`:97-103`）。`estimateMaxTurnGrowth` **仅** `query.ts:865` 使用。

### 5. G8 上下文窗口设置告警 — ❌ 与实际行为矛盾（P1-2）

### 6. G9 `/context` 三行输出 — ⚠️ 输出预算不准（P2-1）

### 7. openai 溢出未复用 PTL 契约 — ❌ 丢自动压缩重试（P1-3）

### 8. 测试 — `openai-overflow-learning.test.ts`（10 例）、`context-window-tuning.test.ts`（9 例）。

---

## 五、问题清单

**通道**：共享 = Anthropic 与 openai 兼容都受影响；openai = 仅 openai 兼容通道；自建 anthropic = 自建 `/v1/messages` 端点（vLLM 等）。

| 编号 | 级别 | 通道 | 问题 | 位置 | 影响 |
|---|---|---|---|---|---|
| P1-1 | P1 | openai | 学习键 `options.model` 与预算键 `openaiModel` 不一致 | `openai/index.ts:266/391/668` | 显式指定模型或走 `DEFAULT_MODEL_MAP` 时学习失效（继续吃 400），观测值写到错误模型名下 |
| P1-2 | P1 | 共享 | G8 告警称「忽略非法值并回退 200K」，实际 `SettingsSchema` 校验失败导致整份 settings 失效 | `settings/types.ts:359`、`settings.ts:229`、`settings/validation.ts` | 一个非法 `modelContextWindows` 值丢掉该文件全部配置 |
| P1-3 | P1 | openai | 溢出分支产出 `API Error: prompt too long — learned limit …` + `apiError:'api_error'`，不满足 `isPromptTooLongMessage`（需以 `Prompt is too long` 开头） | `openai/index.ts:665-680`、`errors.ts:65-78`、`query.ts:1378-1381` | 无 reactive compact / collapse 恢复，本轮以错误结束；文案「下轮重试」不成立。`REACTIVE_COMPACT` 在 `DEFAULT_BUILD_FEATURES`，正式构建同样 |
| P1-4 | P1 | 自建 anthropic | clamp 余量固定 `OUTPUT_SAFETY_BUFFER_TOKENS = 1024`；窗口等于真实上限（`modelContextWindows` 或 observed）时，1024 是唯一余量，估算偏低 >0.4%–0.5% 即 400。observed 只记上限、**不增加余量** | `context.ts:35, 214-235, 262-284`、`contextLimitOverride.ts:30-42`、`tokenRatio.ts:47-62` | 反复 400，每次 = 一次 200k+ 全量 prefill；reactive 只重试一次（`query.ts:1427-1474`） |
| P1-5 | P1 | 共享 | G6 分档在 `effective ≥ 200000` 处断崖：窗口 219999→220000 时预测压缩点从 164999（75%）掉到 120000（54.5%）；分档可被 400 学习中途翻转 | `autoCompact.ts:74-79, 97-103` | 220–260k 端点提前丢上下文，每次压缩 = 一次全上下文往返 |
| P1-6 | P1 | 自建 anthropic | 溢出错措辞覆盖不全：已覆盖 `maximum context length is N tokens`、`prompt is too long: X tokens > Y maximum`、任意 413；**未覆盖** engine 级 `exceeds the maximum model length of N`（不匹配 `CONTEXT_OVERFLOW_PATTERNS`，无 `tokens` 字样不匹配 `CONTEXT_LIMIT_PATTERNS`）。反代 413（nginx `client_max_body_size`）可识别为溢出但 `limit === undefined` → 不学习 | `errors.ts:84-107, 113-129, 135-164, 675-685` | 措辞不匹配时无 PTL / 无学习 / 无 reactive compact；反代 413 永久卡死 |
| P1-7 | P1 | 自建 anthropic | 非流式回退默认 300s、SDK 超时 600s、`DEFAULT_MAX_RETRIES = 10`、`APIConnectionError` 可重试 → 200k+ 上下文最多重发 11 次；`CLAUDE_ENABLE_STREAM_WATCHDOG` 开启时 90s 无 chunk abort 并整份重发，与 `client.ts:417-419`「vLLM 首块 +103s」实测冲突 | `claude.ts:836-840, 2046-2101, 2513-2538`、`client.ts:146`、`withRetry.ts:52, 379-382, 750-752` | 长 prefill 场景 token / 时间成本成倍放大 |
| P2-1 | P2 | 共享 | `/context` 输出预算：`clampMaxOutputTokensToWindow` 内部 `resolveContextWindow` 不传 betas（`context.ts:225-235`），1M beta 按 200k 算；用 `.default`（32k）而非实际 `getMaxOutputTokensForModel`（含 8k slot cap / env override） | `analyzeContext.ts:1385`、`context.ts:225` | 面板「Output budget this turn」与真实 `max_tokens` 不一致（纯显示） |
| P2-2 | P2 | 共享 | `getAutocompactBufferTokens` 在 `effective < 400k` 恒 13k；`query.ts:835-843` 在「reactive compact 开启 + autoCompact 开启」（默认组合）下跳过 blocking limit 拦截 | `autoCompact.ts:86-91`、`query.ts:835-855` | 260k 窗口到约 87% 才压缩；阈值到真实上限只剩 33k 余量，本地无硬闸 |
| P2-3 | P2 | 自建 anthropic | 默认 200k + 260k 端点时估算 >194880 本地拒发（服务端尚有约 65k）；`formatBudgetStarvationMessage` 让用户「raise maxContextTokens」，但该字段只向下钳制，调大无效 | `context.ts:137-141, 282, 291-299`、`claude.ts:1888-1906` | 260k 端点被当 200k 用，提示指向无效开关（正确开关为 `modelContextWindows` / `CLAUDE_CODE_MAX_CONTEXT_TOKENS`） |
| P2-4 | P2 | 共享 | 压缩决策用 `tokenCountWithEstimation`（**不跳过全零 usage**），clamp 用 payload 估算；端点 `message_start.usage` 给 0 时 `updateUsage` 不覆盖（`:3179-3183`），计数只剩 output + 尾部粗估且不含 system/tools；`getCurrentUsage` 却跳过零值（`tokens.ts:150-176`），两处口径不一致 | `tokens.ts:11-46, 56-65, 251-291`、`claude.ts:3172-3190` | 端点 usage 不标准时自动压缩静默失效，直到吃 400 |
| P2-5 | P2 | 自建 anthropic | observed 表按 model 归一化、不区分 endpoint、取最严格、不持久化、无清除入口（`clearObservedContextLimits` 仅测试钩子） | `contextLimitOverride.ts:18-52` | 同 model id 的 200k / 260k 双实例互相压低；重启丢失学习，首轮再吃一次 400 |
| P2-6 | P2 | 自建 anthropic | 压缩 PTL 重试：`getPromptTooLongTokenGap` 只认 `prompt is too long: X tokens > Y`，vLLM 措辞下退化为每轮丢 20% 分组（`MAX_PTL_RETRIES = 3`）；连续 3 次失败触发 `MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3`，本会话永久放弃自动压缩；`isTruncatedSummaryResponse` 依赖 `stop_reason ∈ {max_tokens, model_context_window_exceeded}`，vLLM 需把 `finish_reason=length` 映射为 `max_tokens` | `compact.ts:250-300, 311-318, 587-647`、`autoCompact.ts:108, 298-303`、`errors.ts:172-205` | 200–260k 边界上压缩更易失败并熔断；摘要被截断时可能被当合法摘要（静默丢上下文） |
| P3-1 | P3 | 共享 | `getCompactInputBudgetTokens` 显式传 `undefined` 回落会话 betas（非「无 betas」），测试断言依赖环境 | `compact.ts:377-387` | API 语义易误用 |
| P3-2 | P3 | 共享 | 预测式 / budget-starved 压缩路径未像 pre-send（`query.ts:753`）重建 `toolUseContext.messages`；预测式 `tracking` 为 `undefined` 时不置 `compacted: true` | `query.ts:883-905` / `1525-1560` | 既有行为，与 reactive 一致，潜在陈旧引用 |
| P3-3 | P3 | 自建 anthropic | active gate 遇非 SSE 在响应头即 dispose；`/metrics` 探测 2s 超时、3 次失败即摘牌、5–30min 退避，`--disable-log-stats` 或路径反代 404 即摘牌；`attachQueueDisposeToBody` 首块即 dispose，若 vLLM 在 prefill 前发 `message_start`/ping 会提前撕掉排队行 | `client.ts:415-433, 458-505`、`probe.ts:64-69, 170-177, 230-295` | 排队显示可能缺失或提前消失（纯显示） |
| P3-4 | P3 | 自建 anthropic | `[1m]` + `getModelBetas` 使窗口按 1M、growth 跳 90k 档；`claude-sonnet-4-6` 等别名会打开 thinking / adaptive thinking | `context.ts:61-79, 313-315, 342-344`、`betas.ts:222-223` | 误配时首轮必 400 + 分档跳变 |
| P3-5 | P3 | 共享 | G6 worked numbers（effective 242144 / threshold 229144 / 60k）仅在 `isMaxTokensCapEnabled() = false` 成立，文档未标注 slot cap 依赖 | `docs/features/custom-context-window.md`、`claude.ts:3643-3659` | 文档与实现存在条件依赖 |

---

## 六、自建 Anthropic 端点（vLLM，200–260k）数值

前提：slot cap 关，模型 id 未命中 claude 规则 → `maxOutput` 默认 32k。
公式：`E = W − min(maxOutput, 20000)`；`growth = 90k(E≥400k)/60k(E≥200k)/15k`；`预测压缩点 = E − (20000 + growth)`；`auto-compact 阈值 = E − 13000`；`blocking = E − 3000`；`compact 输入预算 = W − 9216`；`饥饿拒发线 = W − 5120`；服务端按 `prompt + max_tokens ≤ max_model_len` 校验。

| `max_model_len` W | E | growth | 预测压缩点 | auto-compact 阈值 | blocking | compact 输入预算 | 饥饿拒发线 | 服务端可接受 prompt（32k） |
|---|---|---|---|---|---|---|---|---|
| 200000 | 180000 | 15k | 145000（72.5%） | 167000（83.5%） | 177000 | 190784 | 194880 | 168000 |
| 204800 | 184800 | 15k | 149800（73.1%） | 171800（83.9%） | 181800 | 195584 | 199680 | 172800 |
| 219999 | 199999 | 15k | 164999（75.0%） | 186999（85.0%） | 196999 | 210783 | 214879 | 187999 |
| **220000** | 200000 | **60k** | **120000（54.5%）** | 187000（85.0%） | 197000 | 210784 | 214880 | 188000 |
| 240000 | 220000 | 60k | 140000（58.3%） | 207000（86.3%） | 217000 | 230784 | 234880 | 208000 |
| 260000 | 240000 | 60k | 160000（61.5%） | 227000（87.3%） | 237000 | 250784 | 254880 | 228000 |
| 262144 | 242144 | 60k | 162144（61.9%） | 229144（87.4%） | 239144 | 252928 | 257024 | 230144 |

**关键量化（P1-4 依据）**：估算输入 = auto-compact 阈值 `T = W − 33000` 时，clamp 后 `max_tokens = W − T − 1024 = 31976`，服务端可接受真实 prompt 上限 = `T + 1024`。即 200–260k 全区间内，本地估算与服务端真实计数之间的全部余量仅 1024 token（200k 约 0.5%，260k 约 0.4%）。

**`CLAUDE_CODE_MAX_OUTPUT_TOKENS=8192` 的效果**（W=262144）：`E = 253952`，预测压缩点 `185760（70.9%）`，阈值 `240952（91.9%）`，服务端可接受 prompt `253952`（对比 32k 的 162144 / 229144 / 230144）。同时 G6 分档边界变为 `W ≥ 208192`（`E ≥ 200000` ⇔ `W ≥ 200000 + maxOutput`）。

---

## 七、建议修复优先级

1. **P1-4** 自适应余量：observed 命中后按 `limit − max(1024, 2%~3% × limit)` 预算；或从错误详情解析 requested tokens，记录 overshoot 并下调窗口。
2. **P1-5** G6 去断崖：连续函数，或把 60k 档门槛移到 ≥300k；`getAutocompactBufferTokens` 对 200–400k 按比例放大。
3. **P1-3** openai 溢出复用 PTL 契约：`content: PROMPT_TOO_LONG_ERROR_MESSAGE` + `error: 'invalid_request'` + `errorDetails`。
4. **P1-1** 统一学习键：`learnContextOverflowFromError(openaiModel, error)`，补 `options.model ≠ openaiModel` 用例。
5. **P1-2** G8：像 `filterInvalidPermissionRules` 一样预清洗非法 `modelContextWindows`，或改文案为「该文件校验失败、整体未生效」；补「当前模型未声明窗口但 cap > 200k」告警。
6. **P1-6** 补 vLLM 措辞到 `CONTEXT_OVERFLOW_PATTERNS` + `CONTEXT_LIMIT_PATTERNS`；对无 limit 的 413 加「按比例下调窗口」兜底。
7. **P1-7** 自建端点默认值：提高非流式回退超时、降低长上下文重试次数、流 watchdog 默认关闭。
8. **P2-3** 饥饿文案改指 `modelContextWindows` / `CLAUDE_CODE_MAX_CONTEXT_TOKENS`。
9. **P2-4** `tokenCountWithEstimation` 与 `getCurrentUsage` 对齐（跳过全零 usage），无 usage 时纳入 system + tools 估算。
10. **P2-5** observed 表按 `endpoint + model` 归一化并提供清除入口。
11. **P2-6** `getPromptTooLongTokenGap` 增加 vLLM 措辞解析；熔断阈值/文案复核。
12. **P2-1** `clampMaxOutputTokensToWindow` 增加 betas（或复用 `getRequestBudget`），改用 `getMaxOutputTokensForModel`。
13. **P3-5** 文档标注 G6 对 `isMaxTokensCapEnabled()` 的依赖。

---

## 八、未验证（需真机）

- 未执行 `bun run typecheck` / `bun test`；未做真机复现（vLLM qwen3827 双通道 400 学习、starved 后压缩落盘）。
- vLLM `/v1/messages` 溢出错误的状态码与措辞（走 `maximum context length is N tokens` 还是 engine 级 `exceeds the maximum model length of N`）。
- vLLM 是否在 prefill 完成前发送 `message_start` / SSE ping（决定排队行提前消失与 watchdog 风险）。
- vLLM 是否回传 `stop_reason = max_tokens`（决定截断摘要能否被识别）。
- vLLM `message_start.usage` 是否给出真实 `input_tokens`（决定 P2-4 是否成立）。
- 反代（nginx/traefik）413 与响应头缓冲行为。
- 各档 `max_model_len` 的实测压缩点与 400 频率（第六节数值均按代码常量推导）。
