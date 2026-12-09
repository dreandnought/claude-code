# dev 0.0.7 / 0.0.8 功能项代码 Review

- **审查对象**：`dreandnought/claude-code` 的 `dev` 分支（`origin/dev` = `dce22f3`）
- **基点**：`8d80e74`（上游 `claude-code-best/claude-code`，2026-10-26），dev 在其上有 26 个自有提交
- **审查方式**：静态代码审查（`git show` / `git cat-file` 读取 dev 版本文件），**未执行** `bun run typecheck` 与 `bun test`（dev 未检出到工作区）
- **审查日期**：2026-12-09（第二轮补充：自建 Anthropic 端点 / vLLM 200–260k 专项，见**第八节**）

## 提交范围

| 版本 | 提交 | 日期 | 内容 |
|---|---|---|---|
| 0.0.7 | `f382288b` | 2026-11-25 | feat: Fix Auto Classifier Unavailable Bug |
| 0.0.7 | `92a23b04` | 2026-11-25 | feat: update workspace（compact 预算传 betas + 图片 token 估算 + CJK 测试） |
| 0.0.7 | `47340ddf` | 2026-11-26 | chore(release): bump dev version to 2.8.5-dev0.0.7 |
| 0.0.8 | `92f37a68` | 2026-12-08 | fix(上下文预算): 批次1 openai 413 自学习 + 压缩结果持久化死锁 + 摘要剥 think 前缀 |
| 0.0.8 | `dce22f34` | 2026-12-08 | feat(上下文预算): 批次2 G6/G8/G9 + 文档并入真机验收结论 |

---

## 一、0.0.7 功能项检查结果

### 1. Auto classifier unavailable 修复 —— ✅ 根因正确、修复完整

**根因链（已逐环验证）**

1. `src/services/api/vllmQueue/visibility.ts`：`auto_mode` / `classifier` / `bash_classifier` / `title` / `summary` / `suggestion` 全部在 `KNOWN_BACKGROUND` → `withQueueHints` 入口短路返回 `NOOP`。
2. `src/utils/permissions/yoloClassifier.ts`：所有调用传 `querySource: 'auto_mode'` → 命中上条。
3. 旧 `src/services/api/client.ts` `buildFetch` 用 `if (queueHandle)` 判断 —— `NOOP` 是 truthy 对象 → 仍然调用 `attachQueueDisposeToBody`。
4. 旧 `attachQueueDisposeToBody` 在 attach 时立即 `body.getReader()`；`Object.defineProperty(res, 'body', …)` 只覆盖属性、不改 Response 内部 body → 后续 `res.json()` 消费内部 body 时已 locked → 抛 `Body already used` → 表现为 classifier unavailable。

**修复（`f382288b`）三处覆盖完整**

- `gate.ts`：`QueueHandle` 新增 `active: boolean`，`NOOP = { active: false, dispose }`，真实启动返回 `active: true`。
- `client.ts`：`if (queueHandle?.active)` —— NOOP 句柄不再触碰请求/响应；新增 `isEventStreamResponse(res)`，非 SSE 响应在响应头到达即 `h.dispose()` 并原样返回；`attachQueueDisposeToBody` 改为惰性 reader（首次 `pull`/`cancel` 才 `getReader()`）。
- `openai/index.ts`：`gateStream` 仅在 `queueHandle.active` 时包流；`gateStreamUntilFirstChunk` 在首块/error/return/throw 四路均 `finish()` → dispose 不漏。
- 另有既有守卫 `source !== undefined`：辅助调用（token 估算/能力探测）根本不挂 gate。

**残留（轻微）**

- active 句柄遇非 SSE 响应时在**响应头**即释放排队位次，classifier 这类长 JSON 会让排队显示偏乐观。
- SSE 判定依赖 `content-type` 含 `text/event-stream`；非标代理（如 `application/octet-stream`）会退化为「头到即释放」，不影响正确性。

**更正**：`client.ts:432` 已有 `.catch(() => h.dispose())`，fetch reject 时 gate 票据会正常回收，**不存在泄漏**。

### 2. compact 输入预算按实际 betas 取窗口 —— ✅ 正确

- `src/services/compact/compact.ts` `getCompactInputBudgetTokens(model, minSummaryTokens, betas = getSdkBetas())`。
- 两处调用点（`compact.ts:587` 完整压缩、`compact.ts:1039` partial 压缩）只传 model，靠默认参数拿到会话 betas → 1M beta 会话不再按 200k 裁摘要输入。
- ⚠️ 显式传 `undefined` 会回落到会话 betas（而非「无 betas」），`compact-budget-cjk.test.ts` 里 `withoutBeta` 用例依赖测试环境 betas 为空。

### 3. 图片 token 估算 —— ✅ 方向正确

- `src/utils/tokenRatio.ts` `estimateTokensForPayload`：识别 `type:'image'` / `type:'image_url'` / `data:image/` 前缀，按 `IMAGE_INPUT_TOKEN_ESTIMATE = 1600` 每张计；无图片时与旧实现（`JSON.stringify` + CJK 感知 chars/4）结果完全一致。
- 保守点：`type:'document'`（PDF base64）、工具结果里的裸 base64 仍按文本估算（偏大 → 不会漏发）。
- 闸门 payload 仅 `{system, messages, tools}`，不含 SDK 附加字段，估算略偏低（配合 1024 安全缓冲可接受）。

### 4. 测试

- `tests/smoke/vllm-queue-dispose-timing.test.ts`：新增「非流式 JSON 在 attach 后仍可 `res.json()`」回归用例（直接钉住根因）。
- `tests/smoke/vllm-queue-model.test.ts`：新增 `h.active === false` 断言（后台 source / 能力不足场景）。
- `tests/smoke/compact-budget-cjk.test.ts`：新增图片估算、1M beta 预算两例。

---

## 二、0.0.8 功能项检查结果

### 1. openai 通道 413/400 自学习 —— ⚠️ 条件性缺陷（学习键与预算键可能不一致）

- 预算侧：`openai/index.ts:266` `openaiModel = resolveOpenAIModel(options.model)` → `:391` `getRequestBudget(openaiModel, …)`。
- 学习侧：`:668` `learnContextOverflowFromError(options.model, error)`。
- `getObservedContextLimit` 是**精确键**匹配（`contextLimitOverride.ts`，仅 `trim().toLowerCase()`）。

**何时错配**（`resolveOpenAIModel(options.model) !== options.model`）：

- 显式指定模型（`--model` / `ANTHROPIC_MODEL` / settings `model`）且与 env 解析结果不同（`OPENAI_MODEL` 优先级最高）；
- 显式使用 claude 模型名，命中 `DEFAULT_MODEL_MAP`（如 `claude-sonnet-4-6 → gpt-4o`）；
- 主循环走某 tier 的 `OPENAI_DEFAULT_<FAMILY>_MODEL`，同时另设 `OPENAI_MODEL`。

**何时对齐**：只设 `OPENAI_MODEL` 且未显式指定模型 —— `getMainLoopModel()`（`model.ts:137`）对 openai provider 会回落到 `getProviderPrimaryModel() = OPENAI_MODEL`，此时 `options.model === openaiModel`，学习生效（这是常见 vLLM 场景）。

**危害（双向）**：请求侧 clamp 读不到观测值 → 同一超限内容每轮继续吃 400；同时观测值写到主循环模型名下，会压低本地压缩阈值（`getEffectiveContextWindowSize(mainLoopModel)`），可能压到无关端点。

**测试缺口**：`tests/smoke/openai-overflow-learning.test.ts` 用同一个键调用学习与 `getContextWindowForModel`，覆盖不到键错配路径。

**对照**：anthropic 通道一致 —— `claude.ts` `errorModel = options.model`（`:2925`/`:2979`），与 `getRequestBudget(options.model, …)` 同键。

### 2. 压缩结果持久化死锁修复 —— ✅ 正确

- `src/query.ts:892`（预测式预压缩）与 `:1537`（budget-starved 压缩）补 `yield` post-compact 消息，写法与 pre-send（`:737`）、reactive（`:1457`）一致。
- 正确性保障：循环顶部 `messagesForQuery = getMessagesAfterCompactBoundary(messages)`（`:532`）保证 `continue` 后从 boundary 之后取数、不重复；预测式有 `!compactionResult` 守卫，不会与 pre-send 双发；`budgetLimitedCompactAttempted` 声明在 while 外（`:466`），单轮只压一次。
- 残留（既有，非本次引入）：两条路径未像 pre-send（`:753`）那样重建 `toolUseContext.messages`；预测式 `tracking` 为 `undefined` 时不会置 `compacted: true`。

### 3. 摘要剥 think 前缀 —— ✅ 保守正确

- `src/services/compact/prompt.ts` `formatCompactSummary`：仅在头部 2000 字符内匹配 `Thinking|思考[:：]`，且必须找到 `</think>`（<4000）或结构标记 `<analysis>` / `<summary>` / `Summary:`（<2000）才截断，否则原样返回。
- 正常摘要、中段提及 thinking 均不受影响（4 用例覆盖）。
- 边界：推理段内若出现 `Summary:` 会提前截断；超过 2000 字符的推理头不处理。

### 4. G6 单轮增长上界分档 —— ✅ 生效，⚠️ 数字依赖 slot cap

- `autoCompact.ts` `getToolResultGrowthEstimate(model)`：`effectiveWindow ≥400k → 90k`、`≥200k → 60k`、否则 `15k`；`estimateMaxTurnGrowth = min(maxOutput, 20000) + growth`。
- 影响面：`estimateMaxTurnGrowth` **仅** `query.ts:865` 预测式预压缩一处使用，不触碰 auto-compact 阈值、阻塞上限与面板。
- 200k 整窗：effective = 200000 − 预留 → 180000 < 200000 → 仍 15k，**默认 Anthropic 会话行为不变**。
- 262144 窗口的预测压缩点取决于 `isMaxTokensCapEnabled()`（`claude.ts:3657`，开启时 default 压到 8000）：

| slot cap | effective | 预测压缩点 | 占窗口 |
|---|---|---|---|
| 关 | 242144 | 242144 − (20000 + 60000) = 162144 | ≈62% |
| 开 | 254144 | 254144 − (8000 + 60000) = 186144 | ≈71% |

- `dce22f34` 文档中的「effective 242144 / threshold 229144 / 60k」只在 cap 关闭时成立，文档未标注该条件依赖。

### 5. G8 上下文窗口设置语义告警 —— ❌ 与实际行为矛盾

- `src/utils/settings/types.ts:359`：`modelContextWindows: z.record(z.string(), z.coerce.number().int().min(4_096).max(10_000_000))`。
- 非数字值（`"big"` → NaN）或越界值 → `SettingsSchema().safeParse` 失败 → `parseSettingsFileUncached` 返回 `{ settings: null }` → `getSettingsForSourceUncached` 该来源整体不参与合并（**整份 settings 文件失效**）。
- 而 `validation.ts` 的 `contextWindowSettingWarnings` 只发警告、**不清洗**非法项，文案却写「Non-numeric window … was ignored; falls back to the 200K default resolution」；与紧邻的 `filterInvalidPermissionRules`（先剔除再校验）形成反差。
- 附带缺口：越界数值（<4096 / >10M）无任何告警；数值字符串（`"262144"`）会被 coerce 接受（无需告警）；`maxContextTokens` 只在「高于所有已声明窗口」时告警，若当前模型根本没声明窗口则不告警（`openaiCompatWindowHint` 仅覆盖「完全没声明」）。

### 6. G9 `/context` 三行输出 —— ⚠️ 部分不准

- `analyzeContext.ts:1384` `windowSource: getContextWindowSource(runtimeModel, getSdkBetas())` ✅ 正确。
- `analyzeContext.ts:1385` `outputBudgetTokens: clampMaxOutputTokensToWindow(runtimeModel, getModelMaxOutputTokens(runtimeModel).default, finalTotalTokens)`：
  - `clampMaxOutputTokensToWindow`（`context.ts:225`）内部 `resolveContextWindow(model)` **不传 betas** → 1M beta 会话按 200k 计算；
  - 用 `.default`（32k）而非实际请求的 `getMaxOutputTokensForModel`（含 8k slot cap、env override、retry override）；
  - 用真实 token 计数而非请求侧 payload 估算。
  → 面板「Output budget this turn」可能与真实 `max_tokens` 不一致（纯显示问题，不影响请求）。
- `ContextVisualization.tsx` / `commands/context/context-noninteractive.ts` 均按可选字段渲染，缺字段时安全降级。

### 7. openai 溢出错误未复用 PTL 契约 —— ❌ 丢掉自动压缩重试

- `isPromptTooLongMessage`（`errors.ts:65`）要求文本以 `'Prompt is too long'` 开头。
- 新 openai 分支产出 `API Error: prompt too long — learned limit …` + `apiError: 'api_error'`。
- `query.ts:1082` 的 withhold 与 `:1378` 的 `isWithheld413` 都走该判定 → **不命中** → 无 reactive compact / context-collapse 恢复，本轮直接以错误结束；文案「retrying with a smaller context next turn」与实际不符（不会自动重试）。
- `REACTIVE_COMPACT` 在 `scripts/defines.ts` 的 `DEFAULT_BUILD_FEATURES` 中（`build.ts` 直接使用）→ 正式构建同样存在该差异。
- 对照：claude 通道 `errors.ts:680` 产出 `PROMPT_TOO_LONG_ERROR_MESSAGE` + `error: 'invalid_request'` → 命中，可自动压缩重试。

### 8. 测试

- `tests/smoke/openai-overflow-learning.test.ts`（10 用例）：vLLM 风格 400 学习、非溢出错误不污染、阈值下移、think 剥离 4 例。
- `tests/smoke/context-window-tuning.test.ts`（9 用例）：G6 三档 + 组合、G8 五种告警场景。

---

## 三、上下文长度是否按设定生效（调用链核对）

`resolveContextWindow(model, betas)`（`src/utils/context.ts:92`）优先级：
`modelContextWindows`(configured) 与 `observed` **取最小** → 否则 `resolveContextWindowRaw`（`CLAUDE_CODE_MAX_CONTEXT_TOKENS` / `[1m]` / ChatGPT 窗口 / 能力表 / betas / 200k 默认）→ 最后 `maxContextTokens` **只向下钳制**（`settings-cap`）。

| 决策点 | 实现 | 是否统一 |
|---|---|---|
| 请求构建（Anthropic） | `claude.ts:1694` `getRequestBudget(model, {system,messages,tools}, maxOutput, betasParams)` | ✅ |
| 请求构建（OpenAI） | `openai/index.ts:391` `getRequestBudget(openaiModel, {…}, requestedMaxTokens)`（无 betas，openai 模型无 1M beta） | ✅ |
| auto-compact 阈值 / 阻塞上限 | `autoCompact.ts` `getEffectiveContextWindowSize` → `getContextWindowForModel(model, getSdkBetas())` | ✅ |
| compact 输入预算 | `compact.ts:383` `getContextWindowForModel(model, betas)`（默认 `getSdkBetas()`） | ✅（0.0.7 修复） |
| `/context` 主窗口 | `analyzeContext.ts:968` 带 `getSdkBetas()` | ✅ |
| `/context` 输出预算 | `analyzeContext.ts:1385` `clampMaxOutputTokensToWindow`（**无 betas**） | ⚠️ 显示偏差 |
| StatusLine / cost-tracker / attachments / searchExtraTools / main.tsx | 均传 `getSdkBetas()` | ✅ |

`observed` 学习表（`src/utils/contextLimitOverride.ts`）：按 model 归一化（不区分 endpoint）、**取最严格**、值域 4096–20M、不持久化（进程内）。副作用：换更大窗口端点或改配置后，会话内无法恢复到更高窗口；重启即丢失。

---

## 四、问题清单

| 级别 | 问题 | 位置（dev） | 影响 |
|---|---|---|---|
| P1 | openai 自学习键用 `options.model`，预算键用 `openaiModel` | `openai/index.ts:266/391/668` | 显式指定模型或走 `DEFAULT_MODEL_MAP` 时学习失效（继续吃 400），并可能污染主循环模型名的本地窗口 |
| P1 | G8 告警声称「忽略并回退 200K」，实际整份 settings 失效 | `settings/validation.ts` + `settings/types.ts:359` + `settings/settings.ts:229` | 误导用户；一个非法窗口值会丢掉该文件全部配置 |
| P1 | openai 溢出消息未复用 PTL 契约 | `openai/index.ts:665-680` | 无 reactive compact / collapse 重试（正式构建同样），文案承诺的「下轮重试」不成立 |
| P2 | `/context` 输出预算不准（无 betas、用 `.default`、用真实计数） | `analyzeContext.ts:1385` + `context.ts:225` | 1M beta 会话与 slot cap 场景显示值与真实 `max_tokens` 不一致 |
| P2 | G6 分档使 220k–400k 窗口预测压缩点提前（≈62%–71%） | `autoCompact.ts:74` | 更早丢上下文；压缩本身需一次全上下文往返 |
| P2 | G6 文档 worked numbers 未标注 slot cap 依赖 | `docs/features/custom-context-window.md` | 文档与实现存在条件依赖 |
| P3 | `getCompactInputBudgetTokens` 显式 `undefined` 回落会话 betas | `compact.ts:377` | 测试断言依赖环境；API 语义易误用 |
| P3 | observed 表不区分 endpoint、取最严格、不持久化 | `contextLimitOverride.ts` | 换端点/改配置后会话内无法恢复；跨端点同名模型互相污染 |
| P3 | 预测式 / budget 压缩路径未重建 `toolUseContext.messages`；预测式 `tracking` 可能为 `undefined` | `query.ts:883-905` / `1525-1560` | 既有行为，与 reactive 路径一致；潜在陈旧引用 |
| P3 | active gate 遇非 SSE 在响应头即 dispose | `client.ts:415-430` | 长 JSON 响应让排队显示偏乐观 |

---

## 五、已更正 / 撤回的结论

| 结论 | 更正 |
|---|---|
| 「`buildFetch` 缺 `.catch` → fetch reject 时 gate 票据泄漏」 | **撤回**。`client.ts:432` 已有 `.catch(() => h.dispose())` |
| 「openai 学习键错配为 P0」 | **降级为条件性 P1**。仅设 `OPENAI_MODEL` 的常见场景键是对齐的 |
| 「262144 窗口预测压缩点 ≈62%」 | **修正为区间**：slot cap 关 ≈62%，开 ≈71% |
| 「openai 溢出无自动压缩仅影响 dev」 | **修正**：REACTIVE_COMPACT 在 `DEFAULT_BUILD_FEATURES`，正式构建同样受影响 |
| 「G6 影响多处阈值」 | **修正**：`estimateMaxTurnGrowth` 仅 `query.ts:865` 一处使用 |
| 「claude.ts fallback 时 `errorModel = retryContext.model` 与预算键 `options.model` 不一致」 | **撤回**。`retryContext.model` 在 `withRetry.ts:181` 由 `options.model` 初始化，全文件无重新赋值（模型 fallback 通过 `FallbackTriggeredError` 抛回 `query.ts` 重新发起）；学习键与预算键恒等 |

---

## 六、建议修复顺序

1. **统一 openai 学习键**：`learnContextOverflowFromError(openaiModel, error)`；补一条 `options.model ≠ openaiModel` 的 smoke 用例；考虑 observed 表按 `endpoint + model` 归一化并提供清除入口。
2. **openai 溢出分支复用 PTL 契约**：`content: PROMPT_TOO_LONG_ERROR_MESSAGE` + `error: 'invalid_request'` + `errorDetails`，获得与 anthropic 一致的自动压缩重试；文案改为「已学习到真实窗口」。
3. **G8 预清洗或改文案**：像 `filterInvalidPermissionRules` 一样剔除非法 `modelContextWindows` 项；或把文案改为「该 settings 文件校验失败、整体未生效」；并补「当前模型未声明窗口但 cap > 200k」的告警。
4. **G9 输出预算**：给 `clampMaxOutputTokensToWindow` 增加 betas（或直接复用 `getRequestBudget`），并改用 `getMaxOutputTokensForModel`。
5. **文档**：标注 G6 worked numbers 对 `isMaxTokensCapEnabled()` 的依赖；补充 observed 表的「取最严格 / 不持久化 / 不区分 endpoint」语义。

---

## 七、未验证项

- 未执行 `bun run typecheck`（tsc 零错误要求）与 `bun test tests/smoke`（dev 未检出到工作区）。
- 未做真机复现（vLLM qwen3827 双通道 400 学习、starved 后压缩落盘），文档中的真机结论未独立验证。
- 未审查 `0.0.6` 及更早的 `classifierResponseFallback.ts` / `yoloClassifier.ts` 恢复层实现（本轮仅涉及其调用链上的 gate 修复）。

---

## 八、自建 Anthropic 端点（vLLM，窗口 200–260k）专项复审

> 本节所有行号均指 `origin/dev`（`dce22f3`）版本文件。
> 场景：`ANTHROPIC_BASE_URL` 指向自建 vLLM 的 `/v1/messages`（Anthropic 兼容端点），`max_model_len` 在 200k–260k 之间。
> 结论中标注「需真机」的条目表示静态代码可判定逻辑，但报文/行为依赖 vLLM 版本或反代配置。

### 8.1 链路前提（已逐环核对）

| 环节 | 自建端点下的实际行为 | 位置 |
|---|---|---|
| provider | 仍为 `firstParty`（只看 `modelType` / `CLAUDE_CODE_USE_*`），走 `claude.ts` 全链路 | `providers.ts:12-29` |
| 能力表（`/v1/models`） | **被禁用**：`isModelCapabilitiesEligible()` 要求 `isFirstPartyAnthropicBaseUrl()` → `getModelCapability()` 恒 `undefined`，窗口无法动态发现；官方 API 留下的 `~/.claude/cache/model-capabilities.json` 也不会被读 | `modelCapabilities.ts:46-54, 78-86` |
| SDK betas | CLI 入口不调用 `setSdkBetas`（仅 SDK 选项路径 `main.tsx:3239`）→ `getSdkBetas()` 为 `undefined` → 无 1M beta | `state.ts:838-843` |
| 1M 窗口 | 仅 `[1m]` 后缀（`has1mContext`）或 claude 风格别名 + betas 可触发 | `context.ts:61-79, 342-344`、`betas.ts:222-223` |
| 窗口实际来源 | 只能来自 `modelContextWindows` / `CLAUDE_CODE_MAX_CONTEXT_TOKENS` / `observed`（400 自学习）/ `[1m]` / **200k 默认** | `context.ts:93-143` |
| 请求模型键 | `params.model = normalizeModelStringForAPI(options.model)`，与预算键 `getRequestBudget(options.model, …)` 同键 | `claude.ts:1694, 1839` |
| 排队提示 gate | 仅 `localhost` / `127.0.0.1` / `[::1]` / RFC1918 / `169.254` 生效；DNS 名（如 `http://vllm.internal:8000`）→ `NOOP` | `probe.ts:133-153`、`gate.ts:69-71` |
| `x-client-request-id` | 非官方 base URL 不注入 | `client.ts:368-369`、`claude.ts:1986` |

### 8.2 数值表（slot cap 关、vLLM 模型 id 未命中 claude 规则 → `maxOutput` 默认 32k）

推导：`effective = W − min(maxOutput, 20000) = W − 20000`；`growth = 90k(E≥400k) / 60k(E≥200k) / 15k`；`预测压缩点 = E − (20000 + growth)`；`auto-compact 阈值 = E − 13000`（E<400k 时 buffer 恒 13k）；`blocking = E − 3000`；`compact 输入预算 = W − 9216`；`饥饿拒发线 = W − 5120`；服务端按 `prompt + max_tokens ≤ max_model_len` 校验（vLLM 常见行为，`claude.ts:1691-1693` 注释即以此为前提）。

| `max_model_len` W | effective | growth | 预测压缩点（占 W） | auto-compact 阈值（占 W） | blocking | compact 输入预算 | 饥饿拒发线 | 服务端可接受 prompt（maxOutput=32k） |
|---|---|---|---|---|---|---|---|---|
| 200000 | 180000 | 15k | 145000（72.5%） | 167000（83.5%） | 177000 | 190784 | 194880 | 168000 |
| 204800 | 184800 | 15k | 149800（73.1%） | 171800（83.9%） | 181800 | 195584 | 199680 | 172800 |
| 219999 | 199999 | 15k | 164999（75.0%） | 186999（85.0%） | 196999 | 210783 | 214879 | 187999 |
| **220000** | 200000 | **60k** | **120000（54.5%）** | 187000（85.0%） | 197000 | 210784 | 214880 | 188000 |
| 240000 | 220000 | 60k | 140000（58.3%） | 207000（86.3%） | 217000 | 230784 | 234880 | 208000 |
| 260000 | 240000 | 60k | 160000（61.5%） | 227000（87.3%） | 237000 | 250784 | 254880 | 228000 |
| 262144 | 242144 | 60k | 162144（61.9%） | 229144（87.4%） | 239144 | 252928 | 257024 | 230144 |

**核心不变量（本次最重要的量化结论）**：当估算输入正好等于 auto-compact 阈值 `T = W − 33000` 时，clamp 后 `max_tokens = W − T − 1024 = 31976`，服务端可接受的真实 prompt 上限为 `W − 31976 = T + 1024`。也就是说**在 200–260k 全区间内，客户端留给「本地估算 vs 服务端真实计数」的全部余量只有 `OUTPUT_SAFETY_BUFFER_TOKENS = 1024` 个 token**（200k 窗口约 0.5%，260k 窗口约 0.4%）。

### 8.3 问题清单（vLLM 专项）

| 级别 | 问题 | 位置（dev） | 影响 |
|---|---|---|---|
| **P1** | **1024 token 余量 vs 200–260k 量级的估算误差**：clamp 用 `estimateTokensFromPayload`（非 CJK 按 chars/4、JSON 密集内容同样 /4、图片按 1600/张），不含 vLLM 侧 chat template、role 标记、tool schema 展开等开销；一旦窗口等于真实上限（`modelContextWindows` 或 400 学习值），1024 是唯一余量 → 估算偏低 >0.4%–0.5% 即 400。**学习到 advertised limit 不会增加余量**（`recordObservedContextLimit` 只记录上限值），所以「学习后仍每轮吃 400」是可达状态 | `context.ts:35, 214-235, 262-284`、`contextLimitOverride.ts:30-42`、`tokenRatio.ts:47-62, 117-136` | 反复 400；每次 400 = 一次 200k+ 全量 prefill 浪费；reactive compact 只重试一次（`query.ts:1427-1474`） |
| **P1** | **G6 分档在 W=220000 处存在断崖**：`effective ≥ 200000` 即跳 60k 档，窗口从 219999 → 220000 时预测压缩点从 164999（75%）掉到 120000（54.5%）。220k–260k 窗口的预测压缩只用到 55%–62% 容量，且分档可被 400 学习**中途翻转**（学习前默认 200k 走 15k 档，学习到 262144 后跳 60k 档） | `autoCompact.ts:74-79, 97-103`、`context.ts:93-118` | 220–260k 端点提前丢上下文；每次压缩是一次全上下文往返（自建端点代价高） |
| **P1** | **vLLM 错误措辞覆盖不全**（部分需真机）：已覆盖 → 产出 PTL 契约 + 学习：`maximum context length is N tokens`、`prompt is too long: X tokens > Y maximum`、任意 413。**未覆盖**：vLLM engine 级 `The decoder prompt (length N) exceeds the maximum model length of M`（既不匹配 `CONTEXT_OVERFLOW_PATTERNS` 的 `maximum (context\|input)`，也因无 `tokens` 字样不匹配 `CONTEXT_LIMIT_PATTERNS`）→ 退化为普通 API Error，无 PTL、无学习、无 reactive compact。反代 413（nginx `client_max_body_size`，200k+ 请求体为 MB 级）能识别为溢出但 `limit === undefined` → **不学习**，下一轮同样 413 | `errors.ts:84-107, 113-129, 135-164, 675-685` | 措辞不匹配时彻底失去自学习与自动压缩重试；反代 413 场景永久卡死 |
| **P1** | **长 prefill 与超时/重试放大**：非流式回退默认 300s（`API_TIMEOUT_MS` 可覆盖），SDK 请求超时 600s，`DEFAULT_MAX_RETRIES = 10`，`APIConnectionError` 视为可重试 → 200k+ 上下文在回退路径上可能被重复发送最多 11 次。`CLAUDE_ENABLE_STREAM_WATCHDOG` 开启时 90s 无 chunk 即 abort 并**触发非流式整份重发**；这与 `client.ts:417-419` 自己记录的「vLLM 首块 +103s」实测直接冲突 | `claude.ts:836-840, 2046-2101, 2513-2538`、`client.ts:146`、`withRetry.ts:52, 379-382, 750-752` | 自建端点长 prefill 场景的 token/时间成本成倍放大 |
| **P2** | **auto-compact buffer 在 <400k 恒为 13k，且 blocking 兜底被跳过**：`getAutocompactBufferTokens` 只在 E≥400k/800k 放大；260k 窗口要到 87.4% 才压缩。同时 `query.ts:835-843` 在「reactive compact 开启 + autoCompact 开启」（默认组合）下**跳过 blocking limit 拦截**，本地无硬闸，超限只能靠吃 400 | `autoCompact.ts:86-91`、`query.ts:835-855` | 阈值到真实上限之间只剩 33k（260k）/33k（200k）真实余量，单轮增长即可击穿 |
| **P2** | **饥饿拒发线与误导文案**：默认 200k + 260k 端点时，估算 >194880 即在本地拒发（服务端还有约 60k 可用）；文案让用户「raise `maxContextTokens` in settings.json」，但该字段**只向下钳制**（`cap < window` 才生效），调大永远无效；vLLM 用户真正该改的是 `modelContextWindows` / `CLAUDE_CODE_MAX_CONTEXT_TOKENS` | `context.ts:137-141, 282, 291-299`、`claude.ts:1888-1906` | 260k 端点被当成 200k 用且提示指向无效开关 |
| **P2** | **两套估算器口径不一致 + 零 usage 风险**（零 usage 需真机）：压缩决策用 `tokenCountWithEstimation`（锚定最近一条带 `usage` 的消息，**不跳过全零 usage**），clamp 用 payload 估算。若端点 `message_start.usage` 给 0、仅 `message_delta` 给 `output_tokens`，`updateUsage` 只在非零时覆盖 → `input_tokens` 保持 0 → 压缩计数只剩 output + 尾部粗估（且不含 system/tools）→ 严重低估、压缩不触发直到 400；而 `getCurrentUsage` 会跳过零值占位，两者行为不一致 | `tokens.ts:11-46, 56-65, 150-176, 251-291`、`claude.ts:3172-3190` | 端点 usage 形态不标准时自动压缩静默失效 |
| **P2** | **observed 表对自建多实例不友好**：仅按 model 归一化（不区分 endpoint）、取最严格、进程内、无清除入口（`clearObservedContextLimits` 仅测试钩子）→ 同一 model id 跑 200k 与 260k 两个实例会互相压低；重启丢失学习 → 重启后首轮再吃一次 400（代价 = 一次全量 prefill） | `contextLimitOverride.ts:18-52` | 多实例/改配置后会话内无法恢复；重启重复踩坑 |
| **P2** | **压缩请求自身在 vLLM 上的余量与熔断**：`compact 输入预算 = W − 9216`，摘要输出 `min(20000, maxOutput)`，仅靠 payload 估算兜底；PTL 重试用 `truncateHeadForPTLRetry`，而 `getPromptTooLongTokenGap` 只认 `prompt is too long: X tokens > Y` → vLLM 措辞下退化为「每轮丢 20% 分组」（`MAX_PTL_RETRIES = 3`）。连续 3 次失败后 `MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3` 会让**本会话永久放弃自动压缩**。`isTruncatedSummaryResponse` 依赖 `stop_reason ∈ {max_tokens, model_context_window_exceeded}`，vLLM 需把 `finish_reason=length` 映射为 `max_tokens`，否则被窗口截断的摘要会被当成合法摘要（静默丢上下文，需真机） | `compact.ts:250-300, 311-318, 377-387, 587-647, 1539-1542`、`autoCompact.ts:108, 298-303`、`errors.ts:172-205` | 压缩在 200–260k 边界上更容易失败；失败三次后失去自动压缩能力 |
| **P3** | **gate 在长 prefill 场景的可用性**：轮询 `{origin}/metrics`（2s 超时、3 次失败 → `unsupported`、5–30min 指数退避）；`--disable-log-stats` 或路径前缀反代会 404 → 摘牌；prefill 期间 `/metrics` 变慢会超时。`attachQueueDisposeToBody` 在**首个 body chunk** 即 dispose，若某版本 vLLM 在 prefill 前先发 `message_start`/ping，排队行会被提前撕掉（与 `client.ts:417-419` 的实测假设相反，需按版本验证） | `probe.ts:64-69, 170-177, 230-295`、`client.ts:415-433, 458-505` | 200–260k 长等待场景排队提示可能缺失或提前消失（纯显示问题，不影响请求正确性） |
| **P3** | **`[1m]` / claude 风格别名的陷阱**：`has1mContext` + `getModelBetas` 会让窗口按 1M、`growth` 跳到 90k 档；用 `claude-sonnet-4-6` 之类别名还会打开 thinking/adaptive thinking 参数。首轮必 400（学习后修正为真实值），代价是一次全量往返 | `context.ts:61-79, 313-315, 342-344`、`betas.ts:222-223` | 自建端点误配时首轮必炸 + 分档跳变 |

### 8.4 缓解建议

**配置侧（不改代码，200–260k 自建端点建议基线）**

1. `modelContextWindows` 写实际 `max_model_len`，并同时设 `maxContextTokens = W − 5000~8000` —— 这是**唯一能把 1024 余量放大到 5–8k 的开关**（它把本地假想窗口压到真实上限以下）。
2. `CLAUDE_CODE_MAX_OUTPUT_TOKENS=8192~16384`：释放 16–24k 窗口、抬高「服务端可接受 prompt」上限、并把预测压缩点后移。以 W=262144 / 8192 为例：`effective = 253952`、`预测压缩点 = 185760（70.9%）`、`阈值 = 240952（91.9%）`、`安全 prompt = 253952`（对比默认 32k 的 162144 / 229144 / 230144）。注意该值同时会改变 G6 分档边界（`effective ≥ 200000` ⇔ `W ≥ 208192`）。
3. `API_TIMEOUT_MS=1800000`（同时抬高 SDK 600s 与非流式回退 300s）；**不要**开 `CLAUDE_ENABLE_STREAM_WATCHDOG`（或把 `CLAUDE_STREAM_IDLE_TIMEOUT_MS` 设为大于最长 prefill）；必要时 `CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK=1` 避免整份上下文重发。
4. 不要用 `[1m]` 或 claude 风格别名；避免同一 model id 在不同 `max_model_len` 的实例间共用（observed 表按 model 归一化）。

**代码侧（按优先级）**

1. **clamp 余量自适应**：observed 命中后按 `limit − max(1024, 2%~3% × limit)` 预算；或从错误详情里解析「requested tokens」记录一次 overshoot 并下调窗口。
2. **补 vLLM 措辞**：把 `exceeds the maximum model length of N` 加入 `CONTEXT_OVERFLOW_PATTERNS` + `CONTEXT_LIMIT_PATTERNS`；对无 advertised limit 的 413 增加「按比例下调窗口」的兜底，避免永久重复 413。
3. **`tokenCountWithEstimation` 与 `getCurrentUsage` 对齐**（跳过全零 usage），并在无 usage 时把 system + tools 估算纳入。
4. **饥饿文案**改为指向 `modelContextWindows` / `CLAUDE_CODE_MAX_CONTEXT_TOKENS`（`maxContextTokens` 只降不升）。
5. **G6 分档去断崖**：改为连续函数（或把 60k 档门槛移到 ≥300k）；`getAutocompactBufferTokens` 对 200–400k 也按比例放大。
6. **observed 表按 `endpoint + model` 归一化**并提供清除入口（`/context` 面板或命令）。
7. `getPromptTooLongTokenGap` 增加 vLLM 措辞解析（`requested N tokens (M in the messages, K in the completion)`），让 reactive/PTL 重试一次到位而不是每轮丢 20%。

### 8.5 本轮更正

- **撤回**上一轮口头结论「`claude.ts` fallback 时 `errorModel = retryContext.model` 与预算键 `options.model` 不一致」：`withRetry.ts:181` 用 `options.model` 初始化 `retryContext.model`，全文件无重新赋值（模型 fallback 走 `FallbackTriggeredError` 抛回 `query.ts` 重新发起），因此学习键与预算键恒等，Anthropic 通道不存在该缺陷。

### 8.6 未验证（需真机确认）

- vLLM `/v1/messages` 的溢出错误**状态码与措辞**（是否走 `maximum context length is N tokens`、是否出现 engine 级 `exceeds the maximum model length of N`）。
- vLLM 是否在 prefill 完成前发送 `message_start` / SSE ping（决定 gate 排队行是否提前消失、以及 90s idle watchdog 的风险面）。
- vLLM 是否回传 `stop_reason = max_tokens`（决定被窗口截断的摘要能否被 `isTruncatedSummaryResponse` 识别）。
- vLLM `message_start.usage` 是否给出真实 `input_tokens`（决定 8.3 中「零 usage 低估」是否成立）。
- 反代（nginx/traefik）下的 413 与响应头缓冲行为。
- 200000 / 204800 / 220000 / 260000 / 262144 各档的实测压缩点与 400 频率（本节数值均为按代码常量推导，未跑真机）。

