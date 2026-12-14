# 长上下文派发预算缺陷：根因、影响域与根治方案

> **建议 issue 标题**：`[Bug] Long-context dispatch budget counts every tool-loop request as a retry, aborting turns after 3 model calls`
> **建议标签**：`bug` `long-context` `self-hosted` `agent-loop` `priority:high` `regression`
> **等级**：**S1 / 阻断级** —— 长会话下 Agent 主循环必现中断，无自动 fallback

| 项目 | 值 |
|---|---|
| 受影响版本 | `2.8.5-dev0.1.0`（`dev` HEAD `87cd44e0`） |
| 引入提交 | `7c93ebad`（2026-12-09 14:21，在 `dev` 上，早于 fork 点 `9019e130`） |
| 基线状态 | `main` @ `81bded38` 之后从未包含此机制（`git grep LongContextDispatch origin/main` 无命中） |
| 影响通道 | Anthropic 兼容自建端点（`ANTHROPIC_BASE_URL` ≠ 官方） |
| 复现率 | 100%（满足触发条件时） |
| 依据 | 源码静态核对 + git 历史核对，未执行运行时验证 |

---

## 一、缺陷定义

### 1.1 现象

单个用户轮次内，每次模型调用前的估算输入都 ≥ 100k token 时，**第 4 次模型调用在 HTTP 请求发出之前被拒绝**，本轮以如下报错终止：

```
Api Error: Long-context dispatch budget exhausted (3/3 requests sent this turn);
the last error is surfaced instead of re-sending the full context
```

文案把「一轮内第 4 次正常且成功的请求」表述为「重试次数耗尽」。此时 `lastError === undefined`，暴露的是合成错误。

### 1.2 触发条件

| 通道 | 估算输入 | 单轮模型调用数 | 结果 |
|---|---|---|---|
| Anthropic 兼容自建 | ≥ 100k | ≥ 4 | 第 4 次拒发，本轮终止 |
| Anthropic 兼容自建 | ≥ 100k | ≤ 3 | 正常 |
| Anthropic 兼容自建 | < 100k | 任意 | 不受限（`currentIsLong=false`） |
| OpenAI 兼容（未设 `ANTHROPIC_BASE_URL`） | 任意 | 任意 | 不受影响 |
| 官方 `api.anthropic.com` | 任意 | 任意 | 不受影响 |
| 自建端点 + 公网域名/反代 | ≥ 100k | ≥ 4 | 必现，且不显示排队行 |

阈值是绝对值 `LONG_CONTEXT_INPUT_THRESHOLD = 100_000`（`longContext.ts:18`），**与模型窗口大小无关**：200k 窗口的会话在 100k 以上即开始受限。

`isSelfHosted` 取自 `!isFirstPartyAnthropicBaseUrl()`，因此未设 `ANTHROPIC_BASE_URL` 时预算永不 arm。

### 1.3 预期与实际

| | 行为 |
|---|---|
| **预期语义** | 限制**同一请求的重试放大**（同一份 100k+ 上下文被反复整段重发） |
| **实际语义** | 限制**一个用户轮内的请求总数**：每条 `withRetry` 链的每次尝试都计一次，而每个工具回环都新建一条链 |
| **结果** | 「单轮最多 3 次请求」成为硬上限，第 4 次合法请求被拒发 |
| **文案** | 声称「the last error is surfaced」，实际无 `lastError` |

### 1.4 复现

1. `export ANTHROPIC_BASE_URL=http://127.0.0.1:8000`、`ANTHROPIC_AUTH_TOKEN=dummy`，模型窗口 ≥ 128k。
2. 把会话顶到 ≥ 100k token。
3. 执行需要 ≥ 4 次模型调用的任务：

```
Read 一个 60k 的文件        → 调用 #1  ✓
Edit 修复                   → 调用 #2  ✓
Bash 跑测试                 → 调用 #3  ✓
根据测试结果再改一次        → 调用 #4  ✗ 无网络请求，直接报错
```

最小验证：≥100k 会话里连续 4 次轻量工具调用（如 4 次小文件 `Read`）即可稳定复现。

### 1.5 固化该缺陷的用例

`tests/smoke/long-context-dispatch.test.ts:148` 的断言把「第 4 次失败」写成了预期：

```ts
test('self-hosted long requests share one ceiling per turn', () => {
  armLongContextDispatchBudget({ estimatedInput: LONG_CONTEXT_INPUT_THRESHOLD, isSelfHosted: true })
  // Streaming + retries + non-streaming fallback all draw from the same pool.
  expect(consumeLongContextDispatch()).toBe(true)    // 流式
  expect(consumeLongContextDispatch()).toBe(true)    // 重试
  expect(consumeLongContextDispatch()).toBe(true)    // 非流式回退
  expect(consumeLongContextDispatch()).toBe(false)   // 第 4 次
})
```

注释说明作者建模的是**单个请求的三条发送路径**，但 `state` 实际由整个用户轮共享。`:191` 进一步把缺陷写成规格：

```ts
test('arming is idempotent within a turn', () => {
  arm(...); consume(); arm(...)
  expect(getLongContextDispatchState().used).toBe(1)   // 第二次 arm 不归零
})
```

测试与实现共享同一错误前提，因此全部通过；没有任何用例模拟「4 次独立的 `queryModel` 调用」。

---

## 二、根因

### 2.1 四个粒度互不一致

| 代码位置 | 承担的心智模型 | 实际粒度 |
|---|---|---|
| `claude.ts:1716` 调用 `arm` | 即将发出的这个请求 | **per request** |
| `longContext.ts:238` 的 `if (state.armed) return` | 一整轮的 prefill 预算 | **per user turn** |
| `query.ts:482` 的 `reset` | 一次用户交互 | **per user turn** |
| `withRetry.ts:204` 的 `consume` | 每次发送尝试 | **per attempt** |

`arm` 的位置是 per-request 的正确位置（每次 `queryModel` 执行一次），语义却被写成 per-turn。**位置与语义矛盾，标志位胜出**，于是 per-request 被 per-attempt 计数，配额是 per-turn 的。

### 2.2 三处实现

**重置作用域**（`query.ts:482`，位于 `while (true)` 之前，`while` 在 `:485`；全仓库唯一 reset 调用点）：

```ts
resetLongContextDispatchBudget()
while (true) { /* 工具回环通过 query.ts:2279 的 next_turn 在本循环内 continue */ }
```

**arm 幂等**（`longContext.ts:238`）：

```ts
export function armLongContextDispatchBudget(options: {...}): void {
  const isLong = noteDispatchInput(options.estimatedInput)
  if (state.armed) return          // ← 轮内第二次起直接返回
  if (!options.isSelfHosted) return
  if (!isLong) return
  state.armed = true
  state.used = 0                   // ← 只有首次 arm 归零
  state.max = resolveMaxDispatches(options.env)
}
```

**消耗在 try 之外，attempt 1 也计**（`withRetry.ts:194` / `204` / `226`）：

```ts
for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
  if (options.signal?.aborted) throw new APIUserAbortError()
  if (!consumeLongContextDispatch()) {                    // ← 204，try 之外
    throw new CannotRetryError(lastError ?? new LongContextDispatchExhaustedError(used, max), retryContext)
  }
  try { /* 实际请求 */ }
}
```

`consumeLongContextDispatch()`（`longContext.ts:259`）：未 armed 或 `currentIsLong=false` 时放行，否则 `used >= max` 时返回 false。

### 2.3 时序

默认 `max = 3`、上下文 150k：

```
用户轮开始 → query.ts:482 reset → used=0, armed=false

回环 1: arm(150k) → 首次 arm → used=0, max=3 → attempt 1 consume → used=1  ✓
回环 2: arm(155k) → armed 已 true → 提前 return（used=1）→ consume → used=2  ✓
回环 3: arm(160k) → 提前 return（used=2）→ consume → used=3  ✓
回环 4: arm(165k) → 提前 return（used=3）→ consume → 3 >= 3 → false
        lastError 为 undefined → 抛合成 LongContextDispatchExhaustedError(3, 3)
        ✗ 请求未发出
```

### 2.4 计数口径使「短回环豁免」失效

`estimatedInput` 由 `claude.ts:1704` 的 `getRequestBudget` 计算，口径为 `{ system, messages, tools: allTools }` 全量：

```ts
const budget = getRequestBudget(options.model, { system, messages: messagesForAPI, tools: allTools }, maxOutputTokens, betasParams)
```

`getRequestBudget`（`context.ts:365`）对整份 payload 调 `estimateTokensFromPayload`（`:242`）。**system prompt 与全部 MCP 工具 schema 计入其中**，MCP 工具较多时光 schema 即数万 token。因此只要消息主体超过 ~80k，每个回环都被判为 long，`c000e080` 引入的 `currentIsLong` 豁免不生效。

### 2.5 引入点与责任链

```
2026-11-09  81bded38  基线（main 与 dev 共同祖先）
2026-11-11  5e20fdd7  范围① 自定义上下文窗口
2026-11-17  7c6abb0e…  范围② vLLM 排队显示
2026-11-24  0f521704  「第四主题：上下文预算/压缩重构」启动
2026-12-09  14:04  d532ea00  overflow learning 统一
            14:21  7c93ebad  ★ 引入 longContext.ts + 派发预算（P1-7）
            14:52  e958e4dd  扩展 longContext.ts（stop reason）+ 压缩重构
            15:28  5295fe43  bump 0.0.9
            15:30  9019e130  fork 点
2026-12-10  01:02  c000e080  半截修复：加 currentIsLong
2026-12-14  01:00  87cd44e0  bump 2.8.5-dev0.1.0
```

`7c93ebad` 的提交说明含三个条目：

```
P2-5: observed 学习表作用域化 + 持久化      → 服务范围①
P1-6: 溢出识别补 vLLM 措辞 + 413 分类        → 服务范围①
P1-7: 自建端点超时 300s→600s + watchdog
      + longContext.ts 共享发送预算          → 不属于任何允许范围
```

P1-7 与前两条无技术关联，打包在同一 `fix(context)` 提交（14 文件 +1714 行）。

三个成因均由此提交引入：重置作用域按用户轮、arm 幂等、模块级单例 `state`（`longContext.ts:199`）。

### 2.6 引入动机（可核对的事实）

`longContext.ts` 初版文件头注释记录了动机：

> A vLLM-style endpoint does not emit a single SSE chunk until the whole prompt has been prefilled, so a 200k+ request can sit silent for minutes. **Three things used to multiply that cost:** the non-streaming fallback timed out at 300s and **re-sent the full context**; the stream watchdog (opt-in) aborted after 90s of silence and **started a second retry chain**; `withRetry` allowed **up to 11 attempts per chain**, and a fallback chain **started its own counter**.

即三条链相乘可达约 22 次全量 prefill。同一提交的测试含 `test('a 103s first chunk does not abort a self-hosted stream')`，103s 与排队首块延迟处于同一量级，表明**超时放宽的需求来源是排队场景**，预算是与该放宽一并加入的兜底。

`DEFAULT_LONG_CONTEXT_MAX_DISPATCHES = 3` 对应「流式 + 重试 + 非流式回退」三条路径（见 1.5 注释），但实现把它作用于整个用户轮。

工程侧事实：12-09 13:58→15:30 共 9 个提交、92 分钟，其中 7c93ebad 为 14 文件 +1714 行；引入到发版 67 分钟。次日 01:02 的 `c000e080` 代码注释记录了真机现象：「262k 窗口压缩后 main + 两次 tool 回环被计成 3/3，正常回合直接报错」，修补方向为「短回环不计数」，未触及 arm 幂等。

---

## 三、影响域

### 3.1 长程任务

≥100k 上下文时单轮模型调用数上限为 3：

| 任务形态 | 所需调用 | 结果 |
|---|---|---|
| 读文件 → 改 → 跑测试 → 修 | 4 | 第 4 步失败 |
| 多文件重构（每文件 1 轮） | ≥ 5 | 第 4 轮失败 |
| 排障（读日志 → 加日志 → 复现 → 定位 → 修） | ≥ 5 | 第 4 轮失败 |
| 任意 `maxTurns > 3` | N | 第 4 轮失败 |

本轮终止后需用户重新提问；新用户轮会 reset，但会话仍在 100k 以上，**下一轮在同一位置复现**。会话实质不可用，`/compact` 或新会话是唯一出口。

### 3.2 多 Agent

`reset` 的唯一调用点在 `query.ts:482`，而 `query()` 有 7 个入口，全部经 `query.ts:331` 的 `yield* queryLoop(...)`，共用同一个模块级 `state`：

| # | 入口 | 场景 |
|---|---|---|
| 1 | `QueryEngine.ts:688` | 主会话 |
| 2 | `screens/REPL.tsx:3517` | REPL |
| 3 | `tasks/LocalMainSessionTask.ts:386` | 后台主会话 |
| 4 | `utils/forkedAgent.ts:564` | 所有 fork |
| 5 | `utils/hooks/execAgentHook.ts:190` | hook agent |
| 6 | `packages/builtin-tools/.../AgentTool/runAgent.ts:776` | AgentTool 子 agent |
| 7 | `utils/swarm/inProcessRunner.ts:1199` | swarm teammate |

10 类 `runForkedAgent` 调用者全部命中：`compact.ts:1703`、`agentSummary.ts`、`promptSuggestion.ts:321`、`sessionMemory.ts:325/427`、`extractMemories.ts:412`、`autoDream.ts:225`、`generateRecap.ts:66`、`sideQuestion.ts:80`。

压缩 fork 是最确定的污染路径：`compact.ts:1670-1672` 的 `promptCacheSharingEnabled` 默认 `true`，fork 发送 identical cache-key params，`estimatedInput` 与主线程基本一致 → ≥100k 必 arm。其 `query()` 会命中 `query.ts:482` 的 reset，清零主循环累计值，再从同一池消耗。

后果是双向的：

```
主循环 used=2 → fork reset(&used=0) → fork 消耗 1 → 主循环恢复后 used=1  → 主循环获得额外配额
主循环 used=3 → fork reset(&used=0) → fork 消耗 2 → 主循环恢复后 used=2  → 主循环下一步即耗尽
```

同一机制既能放宽也能误杀，取决于交错顺序。swarm 场景下多个 teammate 在同进程并发 `query()`，各自 reset 同一 `state`，leader 与 teammate 互相清零。

### 3.3 与 vLLM 排队显示（范围②）的关系

**结论：无代码耦合；存在两处运行期交叉。**

无耦合的依据：`longContext.ts` 不含任何 `vllm` / `isPrivate` 符号，不 import `vllmQueue/*`；`withQueueHints()` 在 `maxWaitMs` 到期时只 `stop()` 轮询定时器，不 abort、不重试、不发请求。排队不产生 dispatch，排队时长不计数。

交叉一：`client.ts:401` 把 gate 接在 Anthropic 通道的 fetch 层（调用时未传 `channel`，`opts.channel !== undefined` 判断被跳过，anthropic 通道同样激活）。`attachQueueDisposeToBody`（`client.ts:458`）对 Response 执行：

```ts
Object.defineProperty(res, 'body', { value: wrapped })
Object.defineProperty(res, 'text' / 'json', { value: readAllText })
```

该实现的代码注释记录了 2026-12-09 的故障：「400/413 错误体全部无法解析，PTL 识别与 413 分类失效」。机制为：错误体解析失败 → `prompt_too_long` 识别失败 → 不走 reactive compact → 直接重试 → 每次重试 `consume()` 一次 → 更快耗尽预算。`85cb292b` 修复了解析，`client.ts:524` 的 reader lock 竞争仍在。

交叉二：两套自建端点判据。

| 用途 | 判据 | 覆盖范围 |
|---|---|---|
| 排队显示 | `isPrivateVllmCapableBaseUrl()`（`probe.ts:143`） | localhost + RFC1918 + 169.254 |
| 预算 armed | `!isFirstPartyAnthropicBaseUrl()` | 任意非官方端点 |

公网域名或反代访问的自建 vLLM 不显示排队行，但仍受预算限制。

### 3.4 分级

| 影响 | 机制 | 级别 |
|---|---|---|
| 长会话单轮硬限 3 次，长程任务必中断且不可自愈 | 重置作用域 + arm 幂等 | **S1** |
| 预算语义错误：合法请求被计为失败 | 设计层面 | **S1** |
| 预算作用域随 fork/并发漂移 | 模块级单例 + 7 入口 | **S2** |
| 压缩 fork 必然清零/消耗主轮计数 | `promptCacheSharingEnabled` 默认 true | **S2** |
| swarm leader/teammate 互相清零 | 同进程并发 `query()` | **S2** |
| 子 agent 因主循环已用满而失败 | 共享同一池 | **S2** |
| 报错文案无法区分两种失败 | `lastError ?? ...` | **S3** |

### 3.5 现场判据

| 信号 | 含义 |
|---|---|
| `long-context dispatch budget exhausted (3/3 …)` | 命中本缺陷 |
| 报错前有 3 次成功的模型调用，第 4 次无 outgoing request | 与「3 次重试全失败」区分 |
| 日志 `surfacing the last error` 且 `lastError` 为空 | 合法请求被拒 |
| `Body already used` / `[vllmQueue] poll tick failed` | 3.3 交叉一被触发 |
| `Streaming idle timeout` | 长时间无产出后 abort，触发重试并消耗预算 |

---

## 四、根治方案

目标语义：**预算是「单个逻辑请求（一次 `queryModel` 调用，含其全部重试与非流式回退）的发送次数上限」，计数随请求建立、随请求结束，不跨请求累计。**

修复边界：**保留既有机制，在其内部修正语义**。机制的存在、计数口径与触发判据均不取消；可改文件范围由 4.8 限定。

### 4.1 修复 1：arm 语义归位

`arm` 已经在 per-request 的正确位置（`claude.ts:1716`，每次 `queryModel` 一次），只需让每次 arm 重新计数。

```ts
// src/services/api/longContext.ts:238
export function armLongContextDispatchBudget(options: {
  estimatedInput: number
  isSelfHosted: boolean
  env?: NodeJS.ProcessEnv
}): void {
  const isLong = noteDispatchInput(options.estimatedInput)
  if (!options.isSelfHosted) return
  if (!isLong) return
  state.armed = true
  state.used = 0          // 每次新请求重新计数
  state.max = resolveMaxDispatches(options.env)
}
```

效果：

- 同一请求内的重试（attempt 2..N）不重新 arm → `used` 持续累加 → 重试放大仍受限
- 非流式回退（`claude.ts:882` 的独立 `withRetry`）在同一 `queryModel` 内，不重新 arm → 与流式共享同一上限
- 每个工具回环是新的 `queryModel` → 重新 arm → 独立预算

`query.ts:482` 的 `reset` 保留（用户轮开始清 `armed`），此后为冗余但无害。

### 4.2 修复 2：`state` 脱离模块级单例

修复 1 之后 `state` 仍是文件级全局，并发时一个请求的 arm 会覆写另一个请求的 `currentIsLong`（`noteDispatchInput`，`:225`）。根治方式二选一：

- `AsyncLocalStorage` 承载 `DispatchState`，随异步调用链隔离；
- 将 `DispatchState` 作为 `withRetry` 的 `options` 随 `QueryParams` 传递。

修复 1 与修复 2 同批发布：仅修复 1 时污染方向从「误杀合法请求」变为「多给配额」，不产生硬中断，但并发下预算上限仍随交错顺序漂移；修复 2 消除该漂移。

### 4.3 修复 3：计数口径

`estimatedInput` 区分「消息主体」与「system + tools schema 固定开销」，避免固定开销把轻量回环判为 long。该改动影响 `getRequestBudget` 的调用方，独立于修复 1/2 提交。

### 4.4 修复 4：报错文案

`longContext.ts:180` 按实际路径生成：

| 条件 | 文案 |
|---|---|
| `lastError` 存在 | `Retry budget exhausted after N attempts; surfacing: <err>` |
| `lastError` 为空 | `Request reached the self-hosted dispatch ceiling (N). Raise CLAUDE_CODE_LONG_CONTEXT_MAX_DISPATCHES or /compact.` |

### 4.5 修复 5：排队 `Response` 侵入（范围② 整改项）

与本缺陷无代码耦合，但同属影响域：

- 不复写 `Response.body` / `text` / `json`；改为对 `res.clone()` 做只读探测，或在 SSE 解析侧旁路观察；
- 若保留包装，修 `client.ts:524` 的 reader lock 竞争；
- 排队与预算共用同一个 `isSelfHostedEndpoint()` 判据。

### 4.6 测试改造

`tests/smoke/long-context-dispatch.test.ts` 现有断言与新语义冲突，必须同步修改：

| 用例 | 当前断言 | 新断言 |
|---|---|---|
| `:148 self-hosted long requests share one ceiling per turn` | 连续 4 次 `consume()` 第 4 次为 `false` | 同一请求的 N 次重试共享上限 |
| `:191 arming is idempotent within a turn` | 重复 arm 不重置 `used` | 重复 arm 归零；另断言同一请求 attempt 2..N 不重新 arm |
| `:176 a new user turn re-arms` | 新用户轮重置 | 保留 |
| `:204 small follow-up sends do not consume` | <100k 不消耗 | 保留 |

新增用例：

- 同一用户轮内连续 4 次 `estimatedInput = 150_000` 的 `queryModel` 调用（每次 attempt 1），第 4 次正常发出
- 同一请求 `attempt > max` 时抛 `CannotRetryError` 且携带真实 `lastError`
- compact fork 调用 `query()` 后，主轮下一个请求重新 arm 并取得完整预算

### 4.7 验收

- [ ] 同一用户轮内 4 次 `estimatedInput = 150_000` 的 `queryModel` 调用（每次 attempt 1）全部发出，不抛 `LongContextDispatchExhaustedError`
- [ ] 同一请求 `attempt > max` 时抛 `CannotRetryError`，携带真实 `lastError`
- [ ] compact fork 结束后，主轮下一请求取得完整预算
- [ ] `:148` / `:191` 按新语义重写并通过
- [ ] 真机：自建端点 + ≥100k 上下文，≥6 轮工具回环全程无 `dispatch budget exhausted`
- [ ] 日志中不再出现「surfacing the last error」且 `lastError` 为空的组合

### 4.8 PR 边界与发布

| 项 | 规定 |
|---|---|
| 修复 1 + 4 允许改动 | `src/services/api/longContext.ts`、`tests/smoke/long-context-dispatch.test.ts`、`withRetry.ts`（仅文案分支） |
| 修复 2 允许改动 | `longContext.ts`、`withRetry.ts`、`claude.ts`（传参） |
| 修复 3 允许改动 | `utils/context.ts`、`claude.ts`、`openai/index.ts` |
| 不得改动 | `query.ts`、`compact.ts`、`vllmQueue/*`（修复 5 除外，单独 PR） |
| 发布 | 0.1.1 patch；env 默认值文档同步 |
| 撤销 | 修复 1~4 均为纯逻辑改动，无 schema 与存储变更，撤销补丁即恢复当前行为 |

### 4.9 非根治手段

| 手段 | 非根治原因 |
|---|---|
| 调大 `CLAUDE_CODE_LONG_CONTEXT_MAX_DISPATCHES` | 只抬高上限，per-turn 累计与单例污染不变；第 N+1 次仍拒发。该 env 保留为可调参数，不作为修复 |
| 手动 `/compact` 刷新计数 | 依赖 3.2 的 fork 污染，属利用缺陷 |

---

## 五、范围归因

约定：`dev` 及其 fork 只应修改 ① 自定义最大上下文窗口（非 200k）② vLLM 排队显示 ③ auto 模式安全增强。

### 5.1 四象限

| 象限 | 提交数 | 插入行 | 判定 |
|---|---|---|---|
| 范围① 自定义上下文窗口 | 1 + 部分 | ≈ +702 | 合规 |
| 范围② vLLM 排队显示 | 9 | ≈ +4182 | 合规 |
| 范围③ auto 模式安全增强 | 3 | ≈ +1376 | 合规 |
| 第四主题：上下文预算 / 压缩重构 | 22 | ≈ +7120 | 越界，规模超过三个允许范围之和 |
| 杂项（chore / docs / workspace / 测试基建） | 13 | — | 中性 |
| 合计 | 48 | +14497 | |

### 5.2 越界项

| 级别 | 项 | 处置 |
|---|---|---|
| 零耦合 | 派发预算、自建端点超时 300s→600s、stop reason 归一、`commit.ts`、`blockingRecovery.ts`、`force` 选项 | 派发预算按第四章根治；其余拆独立 PR 评审 |
| 有耦合 | `tool_result` 剥离（`compact.ts:274-360`）、`query.ts` 编排重构（+270/−44）、嵌套压缩防护、fallback 闸门（`compact.ts:1753-1790`） | 保留，补观测性：剥离时发独立 log event（当前 `tengu_compact_input_truncated_for_budget` 记 `droppedMessages: 0`，线上无法定位摘要质量下降） |
| 有缺陷 | 见第六章 | 逐项修 |

### 5.3 流程约束

1. 一个提交只做一件事：`7c93ebad` 的 P1-7 与 P2-5/P1-6 无技术关联，打包后 review 无法分离。
2. PR 模板声明所属允许范围；CI 对 `src/services/api/longContext.ts`、`src/services/compact/*` 等范围外路径要求额外审批。
3. 第四主题（22 提交 +7120 行）独立立项，不混在 `dev` 推进。

---

## 六、遗留缺陷（本缺陷修复后仍存在）

| 编号 | 位置 | 问题 | 影响 |
|---|---|---|---|
| P1-1 | `compact.ts:872` | `compactInputBudget` 循环外只算一次 | 压缩中学到的更低窗口不重算预算 → 二次 413 |
| P1-2 | `utils/context.ts:125-147` | `CLAUDE_CODE_MAX_CONTEXT_TOKENS` 在第 0 步返回，压过 observed | 413 自学习与 `/context clear-observed` 在设 env 时失效 |
| P2-3 | `compact.ts:274-360` | 正常压缩路径静默剥离工具输出，日志记 `droppedMessages: 0` | 摘要质量下降无法定位 |
| P3-1 | `compact.ts:1753-1790` | `COMPACT_FALLBACK_PAYLOAD_RESERVE_TOKENS = 2048` 偏小 | 大 system/tools 场景仍 413 |
| P3-3 | `client.ts:524` | `readAllText()` 的 `wrapped.getReader()` 在 try 外 | 调用方先取原生 reader 时抛 `Body already used`，错误体解析失败 |
| P3-4-1 | `query.ts:864/996` | `payloadTokenEstimate` 只算一次 | 预测式压缩沿用上一次的估计值，与实际输入不符 |
| P4-1 | `query.ts:882`、`query.ts:976-978`、`inProcessRunner.ts:1098`、`TokenWarning.tsx:70/107`、`Notifications.tsx:80`、`attachments.ts:3897/4030` | 阈值仍用会话模型键 | OpenAI 通道 + 别名映射时按 200k 计算 |
| P4-2 | `tests/smoke/compact-budget-cjk.test.ts` | 未清理 `CLAUDE_CODE_USE_OPENAI` | 测试间污染 |

---

## 七、附录

### 7.1 代码位置

路径：`longContext.ts`、`withRetry.ts`、`claude.ts`、`client.ts` 位于 `src/services/api/`；`compact.ts` 位于 `src/services/compact/`；`query.ts` 位于 `src/`。

| 符号 | 位置 |
|---|---|
| `LONG_CONTEXT_INPUT_THRESHOLD = 100_000` | `longContext.ts:18` |
| `DEFAULT_LONG_CONTEXT_MAX_DISPATCHES = 3` | `longContext.ts:19` |
| 自建端点超时 / watchdog | `longContext.ts:42-127` |
| stop reason 归一 | `longContext.ts:129-172` |
| `LongContextDispatchExhaustedError` | `longContext.ts:174-184` |
| 模块级单例 `const state` | `longContext.ts:199` |
| `resetLongContextDispatchBudget()` | `longContext.ts:214` |
| `noteDispatchInput()`（无条件覆写 `currentIsLong`） | `longContext.ts:225` |
| `armLongContextDispatchBudget()` | `longContext.ts:238` |
| `state.used = 0`（仅首次 arm 生效） | `longContext.ts:250` |
| `consumeLongContextDispatch()` | `longContext.ts:259` |
| `withRetry` for 循环 / 消耗点 / `try` 起始 | `withRetry.ts:194` / `:204` / `:226` |
| `lastError ?? new LongContextDispatchExhaustedError(...)` | `withRetry.ts:211` |
| `arm` 调用点 | `claude.ts:1716` |
| `getRequestBudget()` 调用点 | `claude.ts:1704` |
| `executeNonStreamingRequest()`（回退） | `claude.ts:857`（`withRetry` 在 `:882`） |
| `query()` / `queryLoop()` | `query.ts:287` / `:404` |
| `reset`（唯一调用点） | `query.ts:482` |
| `while (true)` | `query.ts:485` |
| 工具回环 `next_turn` | `query.ts:2279` |
| `getRequestBudget()` 定义 | `utils/context.ts:365` |
| `estimateTokensFromPayload()` | `utils/context.ts:242` |
| `getUpstreamModelName()` | `utils/model/upstreamModel.ts` |
| `promptCacheSharingEnabled`（默认 `true`） | `compact.ts:1670-1672` |
| compact fork | `compact.ts:1703` |
| `isTruncatedSummaryResponse()` | `compact.ts:572`（调用点 `:902`、`:1359`） |
| fork `query()` | `forkedAgent.ts:564` |
| AgentTool 子 agent `query()` | `packages/builtin-tools/.../AgentTool/runAgent.ts:776` |
| swarm teammate | `swarm/inProcessRunner.ts:1199` |
| `SUMMARY_INTERVAL_MS = 30_000` | `AgentSummary/agentSummary.ts:30` |
| 排队 gate（Anthropic 通道） | `client.ts:401` |
| `attachQueueDisposeToBody()` | `client.ts:458` |
| `readAllText()` reader lock | `client.ts:524` |
| 排队自建端点判据 | `vllmQueue/probe.ts:143` |
| 固化缺陷的用例 | `tests/smoke/long-context-dispatch.test.ts:148` / `:191` |

### 7.2 核对命令

```bash
git merge-base 81bded38 origin/dev                    # 81bded38
git rev-list --count 81bded38..origin/dev             # 48
git diff --stat 81bded38 origin/dev                   # 101 files, +14497/-273
git log --diff-filter=A --oneline -- src/services/api/longContext.ts   # 7c93ebad
git merge-base --is-ancestor 7c93ebad 9019e130        # 成立（在 dev 上，早于 fork 点）
git grep LongContextDispatch origin/main              # 无命中
grep -rn "resetLongContextDispatchBudget()" src/      # 仅 query.ts:482
grep -rn "armLongContextDispatchBudget(" src/         # 仅 claude.ts:1716
grep -rn "runForkedAgent(" src/ --include=*.ts --include=*.tsx | grep -v "export "
```
