# 0–260K 压缩点完全单调重构计划（以 `34b3dc99` 为原始基准）

> **仓库**：`dreandnought/claude-code`  
> **原始基准**：`34b3dc99bf40c57c0b78f3b5b1d70471ebc2d06d`（`chore: v2.8.4`，2026-07-21；已用 `git merge-base` 确认是 `origin/dev` 的直接祖先）  
> **目标基线分支**：`origin/dev`（`f588b18b` / `2.8.5-dev0.1.1`）；当前本地分支 `dev-fix0.1.2` 上的 40K 改动视为被本方案替代的过渡方案  
> **计划日期**：2026-12-31  
> **硬约束**：影响范围仅限「自定义设置上下文」与「自动压缩」；**vLLM 排队机制、排队指标/文案/位次账本/测试，以及发往服务端的 `max_tokens` 数值计算链不可被影响**  
> **优先级**：第一优先级保证 **0–260K 上下文内压缩点曲线单调**（连续公式严格递增、整数实现单调不减且单步不跳变），其次补齐预算闭环，再收敛其他历史策略分歧

---

## 0. 结论摘要

建议**推倒 `dev` 上「双自动压缩阈值 + `force` 后门」的触发策略，保留 `34b3dc99` 的单一有效窗口骨架与 `dev` 已验证的执行层成果**，重建为：

1. **一条统一主触发曲线 `P`（直接定义压缩点锚点，不再维护 `GROWTH_MID_TOKENS`）**
   - 在有效输入预算 `E`（已扣输出预留 `r`）轴上直接插值压缩点，而非先插值 `G` 再求差。
   - 连续曲线所有分段斜率均在 **0.5～1** 之间（全 `> 0`），无任何平台段、无锚点跳变、无下折。
   - 整数实现只对最终 `P` 取一次 `Math.floor`（不取整中间量 `G`），由斜率 `≤ 1` 可证：任意相邻 1 token 步长满足 `0 ≤ P_int(W+1) − P_int(W) ≤ 1`。
   - 全定义域恒有 `P(E) < AC(E)`（E>0 严格成立），因此名义预测点与真机首压点一致，不再是两条曲线互相拦截的 `min(P, AC)`。
2. **统一自动压缩判定入口**
   - 主循环只跑一次统一自动压缩检查，删除生产路径上的 `{ force: true }` 后门、AC 内部二次门拦截以及 `query.ts` 中三套阈值各用不同模型键的分裂写法。
   - 自动压缩关闭（`isAutoCompactEnabled() === false`）时，所有自动压缩路径（含 budget_starved 自动恢复）一律关闭，回到 `34b3dc99` 的「关闭自动压缩则不自动压、阻塞线提示手动 `/compact`」语义。
3. **执行层保留 `dev` 的正确成果，只补预算闭环**
   - 保留：`commitCompaction`（`commit.ts`）及提交后上下文持久更新、PTL 有界缩减循环（`MAX_PTL_RETRIES = 3`）、`0.7^n` 比例缩减、`stripToolResultsToBudget` 单轮结果剥离、3 连败熔断。
   - 修复：摘要请求用现成的 `getRequestBudget` 纯函数**在本地预检**（与真实门禁同一把尺，不改预算门本身）；`budget_starved` 作为结构化结果进入有界缩减循环，每次以 token 估算严格下降作为重试条件；压缩查询（`isCompactionQuery`）不再触发嵌套自动压缩。
4. **vLLM 排队隔离方式：物理隔离，不靠运行时小心**
   - 本方案**不需要修改 `src/services/api/` 下任何文件**（`vllmQueue/`、`client.ts`、`claude.ts` 请求参数段、`openai/index.ts` 预算门与 queue 挂点、`longContext.ts` 全部 0 diff）。
   - 主请求发给 vLLM 的 `max_tokens`、8K `tengu_otk_slot_v1` 槽位预留上限、窗口钳制公式完全不变。
   - 所有 7 个 `tests/smoke/vllm-queue-*.test.ts` **原样不改、全量跑通**，另加「本地预算拒发/本地预检拦截时 queue 账本零读写」的守护断言。

---

## 1. 基线审计：`34b3dc99` → `origin/dev` 改了什么、哪些合理

`34b3dc99` 是 `v2.8.4` tag 提交，经核实 `git merge-base 34b3dc99 origin/dev = 34b3dc99`。从它到 `origin/dev` 共 131 个文件变更（约 +15,446 / −387 行），其中与上下文/压缩相关的主线脉络如下：

| 提交线 | 内容 | 本方案处置 |
|---|---|---|
| 基线 `34b3dc99` 已有 | `getEffectiveContextWindowSize = 窗口 − min(maxOutput, 20K)`；AC buffer 三档 13K/30K/50K（E=400K/800K 分界）；`TOOL_RESULT_GROWTH_ESTIMATE = 15K`；名义预测线 `P = E − r − 15K`；预测调用**不带 force**，实际被 AC 二次门拦成普通 AC 触发 | 作为窗口骨架与 AC 兜底基准 |
| `5e20fdd7` | **自定义上下文窗口**：`modelContextWindows`、`maxContextTokens`、非 ant 用户开放 `CLAUDE_CODE_MAX_CONTEXT_TOKENS`、`observed` 自学习窗口、默认开启 `REACTIVE_COMPACT` | 自定义窗口解析保留；`REACTIVE_COMPACT` 保留为 413 兜底；`observed` 的临时试探下调与主阈值解耦（见 §5） |
| `7c6abb0e` ~ `e7b1c61f` 等 | **vLLM 排队提示**（`vllmQueue/*`、`client.ts`/`openai/index.ts` 的 `withQueueHints`、REPL spinner、7 个 smoke 测试） | **完全在范围外，0 修改** |
| `0f521704` / `68a50528` | 预发送预算闸门（4,096 输出下限、3% 安全余量、512 硬下限、`budget_starved`/`output_window_limited` 分类）、CJK 估算 `tokenRatio.ts` | 预算门与 `max_tokens` 数值公式**不改**；CJK 估算保留；修复与压缩触发/摘要预算的衔接 |
| `92f37a68` / `dce22f34` / `f3d91738` | G6 工具增长 15K/60K/90K 阶梯 → 分段线性 `60K` 中点（引入 `GROWTH_MID_TOKENS`），造成 222K–260K 负斜率 | **推倒**，删除 `GROWTH_*` 常量与 `estimateToolResultGrowth` 分段插值，改为直接定义压缩点 `P` 锚点 |
| `08e0c84b` | 给预测调用加 `{ force: true }` 绕过 AC 二次门 | **推倒双门结构**：统一主阈值后不再需要 force 绕过 |
| `e958e4dd` / `c7e28ea8` / `c64577e4` 等 | `commitCompaction` 持久提交修复、摘要 PTL 不嵌套 reactive、按比例缩减、单轮工具结果剥离、`MAX_PTL_RETRIES` | **保留**（已解决真机持久化死锁与摘要截断问题） |
| `9.1` 报告实测暴露的缺口 | ① `budget_starved` 恢复未 force，被 AC 二次门拦回；② 摘要预裁 `estimateMessages` 与门禁 `estimateTokensFromPayload` 不一致；③ `budget_starved` 抛普通异常不进缩减循环 | **本方案 §4 闭环修复** |
| 探针性窗口下调 | `errors.ts` / `openai/index.ts` 在无具体数字的 413 下调用 `recordProvisionalOverflowLimit` 按 `0.8` 比例下调 `provisional-413` 窗口并写缓存（`contextLimitOverride.ts`） | 不改动 `errors.ts` / API 文件；仅在**压缩侧窗口读取处**忽略 `provisional-413` 临时值，避免窗口输入在会话中途漂移 |

另外审计出基线与 `dev` 共有的两个**小窗口退化问题**（影响 0–260K 下段的单调与可用性）：

- 当自定义窗口很小（如 `W = 32K`、`r = 20K`）时，`E = W − r = 12K`，`AC = E − 13K = −1K` 为负值 → `tokenUsage >= AC` 恒成立，会每个循环都尝试压缩。
- `Blocking = E − 3K` 在 `E` 很小时逼近摘要+附件保留体积本身，压缩后仍高于阈值 → 反复重压缩（recompaction thrash）。

---

## 2. 目标与非目标

### 2.1 必须满足（按优先级排序）

1. **0–260K 压缩点曲线单调**
   - 单调对象定义清楚：对「生效的窗口基准 `W_base`」（用户自定义窗口经硬顶/上限裁剪后的窗口，减去固定输出预留 `r` 得 `E`）单调。
   - **连续定义域严格单调递增**：`W₂ > W₁` 时（未触发外部硬顶改变 `W_base` 自身定义的前提下）`P_cont(W₂) > P_cont(W₁)`，最小斜率 `≥ 0.5`。
   - **整数 token 实现单调不减且无跳变**：逐 token 扫描 `W = 1..260,000` 满足 `P_int(W+1) ≥ P_int(W)`，且 `P_int(W+1) − P_int(W) ≤ 1`。
   - **数学口径说明（鸽巢原理）**：当预留余量随窗口增大而增长时，`P` 的平均斜率 `< 1`，在整数网格上不可能做到「每 +1 token 窗口都严格 +1」（N 个步长总增量不足 N，必有持平步）。本方案保证连续曲线严格递增、整数曲线非减且单步最多 +1，这是与「预留随窗口增长」相容的最强形式，并在测试与文档中固定此定义。
   - **真机首压曲线一致**：默认配置下 `P < AC` 恒成立，实际首压点就是 `P`，不存在名义曲线单调但真实触发点被另一条线截出折角的问题。
2. **范围严格受限**：生产代码改动仅落在 `src/services/compact/`、`src/query.ts` 的自动压缩段落，以及必要时的压缩侧自定义窗口读取（`autoCompact.ts` 内部）；`src/services/api/` 零改动。
3. **vLLM 排队零影响**：模块代码、`withQueueHints` 挂点与顺序、`max_tokens` 计算、排队 schema、7 组 queue 测试全部原样不动且通过；本地拒发请求零触网、零进 queue 账本。
4. **纯函数无状态**：静态阈值 `P` 只由当前参数（模型键解析后的窗口、`r`、显式 env override）决定，不做跨调用「记住上次 P」状态；防抖/防抖动重压缩放在显式 `AutoCompactTrackingState` 字段中管理，不污染全局单例。

### 2.2 非目标（明确不做）

- 不改 `getMaxOutputTokensForModel`、`isMaxTokensCapEnabled`（8K `tengu_otk_slot_v1`）、`clampOutputToWindow`、`getRequestBudget` 的数学公式与 `MIN_USABLE_OUTPUT_TOKENS = 4,096` 下限。
- 不改主请求发出的 `max_tokens`（不改 `claude.ts:1695-1710` 的 `budget.maxOutput` 结果和 `query.ts` 的 maxOutput 升级链），也不改主请求超时、watchdog、重试次数与 `withRetry`。
- 不改 `vllmQueue/`、`longContext.ts`、`client.ts`、`useQueueStatusLine.ts`、`REPL.tsx` 的 queue 状态行接线。
- 不改 `querySource` 字符串取值（摘要请求继续用 `'compact'` / `'session_memory'`），避免改变 `visibility.ts` 的前后台分类。
- 不引入在线学习的 `G` 或会话级跨请求阈值状态曲线；自学习仅保留服务端明确回报的窗口错误解析，不修改其上报格式。

---

## 3. 压缩点曲线重构设计

### 3.1 直接锚定「压缩点 `P`」，废弃 `GROWTH_MID_TOKENS`

横轴采用有效输入预算：

```text
r = min(getMaxOutputTokensForModel(model), 20_000)
W_base = min(getContextWindowForModel(model), CLAUDE_CODE_AUTO_COMPACT_WINDOW[若有效])
E = W_base − r
```

（注意：`getEffectiveContextWindowSize` 现有 `AUTO_COMPACT_WINDOW` 只在压缩侧生效的语义**原样保留**，不把它并入全局 `resolveContextWindow`，以免改变预算门 `getRequestBudget` 的窗口输入从而改变主请求 `max_tokens`。）

**统一压缩触发函数 `estimateCompactionPointFromBudget(E: number): number`**（`autoCompact.ts`）：

连续分段线性曲线，锚点定义在 `P` 上（不再对 `G` 取整，最终只对返回的 `P` 做一次 `Math.floor`）：

| 段 | 区间（tokens） | 起止锚点 `(E, P)` | `dP/dE` | 隐式单轮总预留 `E − P` |
|---|---|---|---:|---:|
| 1 | `E ≤ 60,000` | `(0, 0)` → `(60,000, 30,000)`（线性延至 E≤0） | **0.5** | `0.5E` |
| 2 | `60,000 < E ≤ 200,000` | `(60,000, 30,000)` → `(200,000, 160,000)` | **13/14 ≈ 0.9286** | `E − P` |
| 3 | `200,000 < E ≤ 240,000` | `(200,000, 160,000)` → `(240,000, 180,000)` | **0.5** | 从 40K 线性增至 60K |
| 4 | `240,000 < E ≤ 400,000` | `(240,000, 180,000)` → `(400,000, 305,000)` | **25/32 = 0.78125** | `E − P` |
| 5 | `E > 400,000` | `P = E − 95,000` | **1** | 固定 95K |

函数形式：

```ts
export function estimateCompactionPointFromBudget(effectiveBudget: number): number {
  const E = effectiveBudget
  let p: number
  if (E <= 60_000) p = 0.5 * E
  else if (E <= 200_000) p = 30_000 + ((E - 60_000) * 130_000) / 140_000
  else if (E <= 240_000) p = 160_000 + (E - 200_000) * 0.5
  else if (E <= 400_000) p = 180_000 + ((E - 240_000) * 125_000) / 160_000
  else p = E - 95_000
  return Math.floor(p)
}
```

#### 单调性与预算间距证明

1. **连续性**：相邻分段在 `E = 60K / 200K / 240K / 400K` 处的左右极限均为 `30K / 160K / 180K / 305K`，无阶梯跳变。
2. **连续严格单调递增**：所有分段斜率为 `{0.5, 13/14, 0.5, 25/32, 1}`，全部 `> 0`（最低 `0.5`），因此在 0–260K（及全定义域）内连续曲线严格单调递增，没有一处水平平台。
3. **整数非减且单步 `≤ 1`**：所有斜率 `m ≤ 1`。对于斜率 `m ∈ (0, 1]` 的线性函数，相邻整数输入的 `floor` 差必在 `{0, 1}` 内；跨分段连接点处因左右值相等且两侧斜率均 `> 0`，整数步同样落在 `{0, 1}` 内。因此任意 `W` 满足 `P_int(W+1) − P_int(W) ∈ {0, 1}`。
4. **始终早于常规 AC**（`P < AC`）：
   - 常规 AC buffer 在 `E < 52,000` 的小窗口退化区做比例化兜底（见 §3.2），得 `AC(E) = 0.75E`，此时 `P = 0.5E < 0.75E = AC` 对所有 `E > 0` 成立；
   - 在 `52,000 ≤ E < 400,000` 内 `AC = E − 13K`（斜率 1），`P` 各段斜率 `< 1` 且锚点处 `P(60K)=30K < 47K`、`P(200K)=160K < 187K`、`P(240K)=180K < 227K` 全部低于 AC，故整段 `P < AC`；
   - 在 `E = 400K` 与 `E = 800K` 的 AC buffer 跳变点，检查跳后 AC 值：`P(400K)=305K < 370K`（30K buffer 档），`P(800K)=705K < 750K`（50K buffer 档），且各段内两条直线斜率差为正，故全程 `P < AC`。
   - **推论**：由于 `query.ts` 中常规 AC 比预测先执行，保证 `P < AC` 严格成立即可消除「预测区间为空」的死区；统一为单阈值入口后连顺序竞争也一并消除。

#### 整数锚点数值（默认输出 `maxOutput = 32K`，`r = 20K`，无额外 cap）

| 声明/生效窗口 `W_base` | 有效预算 `E = W − 20K` | 新压缩点 `P` | 新 `P / W` | 常规 AC（参考，已不抢先） | `34b3dc99` 实际首压（AC） | `dev` 40K 方案名义 `P` |
|---:|---:|---:|---:|---:|---:|---:|
| 64,000 | 44,000 | **22,000** | 34.4% | 31,000 | 31,000 | 29,000 |
| 128,000 | 108,000 | **74,571** | 58.3% | 95,000 | 95,000 | 73,000 |
| 131,072 | 111,072 | **77,452** | 59.1% | 98,072 | 98,072 | 76,072 |
| 200,000 | 180,000 | **141,428** | 70.7% | 167,000 | 167,000 | 145,000 |
| 220,000 | 200,000 | **160,000** | 72.7% | 187,000 | 187,000 | 165,000 |
| 222,000 | 202,000 | **161,000** | 72.5% | 189,000 | 189,000 | 165,750 |
| 240,000 | 220,000 | **170,000** | 70.8% | 207,000 | 207,000 | 172,500 |
| 260,000 | 240,000 | **180,000** | 69.2% | 227,000 | 227,000 | 180,000 |
| 262,144（参考） | 242,144 | **181,675** | 69.3% | 229,144 | 229,144 | 181,474 |

说明：

- 260K 档（262,144）与当前 40K 方案几乎持平（181,675 vs 181,474，相差仅 201 token），保护了已有真机曲线验收预期的大方向。
- 200K–240K 档相比 40K 方案略提前约 5K，换来全定义域从 `E=0` 起所有段斜率 ≥ 0.5 的统一严格单调结构，并去掉了 `200K` 与 `240K` 两处 `G` 硬拐点思想。
- `r` 的变化（如 slot cap 8K）只平移 `W_base = E + r` 的对应横坐标；在 `E` 轴上 `P < AC` 与 `r` 无关。0–260K 测试必须对多种 `r ∈ {8K, 16K, 20K}` 分别验证。

### 3.2 小窗口 AC buffer 比例化与防重压缩抖动保护

针对 §1 审计出的 `W < ~66K`（`E` 很小时 AC 为负或极小）退化问题：

1. `getAutocompactBufferTokens`（或内部 `getAutocompactBufferFromBudget(E)`）小窗段改为：
   ```text
   E < 52,000 时：buffer(E) = 0.25 × E（E ≤ 0 时 buffer = 0）
   E ≥ 52,000 时：buffer(E) = 原有 13K / 30K / 50K 档位
   ```
   - 在 `E = 52K` 处 `0.25E = 13K`，与 13K 档**无缝连续**，之后仍按原档位走；对 `E ≥ 52K`（绝大多数自定义窗口）常规 AC 数值**零变化**。
   - 对 `E > 0` 任意小值，AC 恒正且 `P = 0.5E < 0.75E = AC`。
2. 防重压缩抖动放在显式 `AutoCompactTrackingState`（新增可选字段 `lastCompactPostTokens?: number`，向后兼容）：
   - 仅当 `currentTokens >= P` **且**（若本轮会话链上次压缩过）`currentTokens ≥ lastCompactPostTokens + max(15_000, 0.15 × E)` 时才触发自动压缩；避免小窗口压缩后摘要+附件已逼近触发线导致每轮空转压缩。
   - 该保护只阻止「压了也没变小的无效重复压缩」，不改变正常长链下的阈值曲线位置，也不写模块级全局变量。

---

## 4. 统一触发状态机与预算闭环

### 4.1 `query.ts` 主循环收敛（只改压缩段落）

当前 `query.ts` 有三处互相穿插的压缩触发：预发送 AC（`:681`）、Blocking（`:871`）、预测 `force`（`:966`），外加流后 budget_starved（`:1623`）。重构为：

1. **单一预发送入口 `runAutoCompactionCheck`**：
   - 顺序固定为：先算统一阈值 `T = estimateCompactionPointFromBudget(E)`（主模型键统一使用上游解析后的请求模型键，与阈值窗口同源），若 `isAutoCompactEnabled()` 且 `currentTokens - snipTokensFreed >= T`（含 §3.2 抖动保护）且非压缩查询、未被 `reactive-only` / `context-collapse` 抑制 → 调用一次 `autoCompactIfNeeded`（**不传 `force`**，因为 `autoCompactIfNeeded` 的非 force 条件改为与 `T` 比较，不再是另一套 `AC` 二次门）。
   - **删除**生产主循环给预测传 `{ force: true }` 的做法（`autoCompactIfNeeded` 签名保留 `options?: { force?: boolean }` 仅为外部/测试兼容，但生产不再依赖 force 绕过同一阈值）。
   - 压缩成功后统一走 `commitCompaction` 更新 `messagesForQuery`、`tracking`、`snipTokensFreed = 0`；压缩失败只累加 `tracking.consecutiveFailures`（达 3 次熔断跳过），继续后续发送判定，不伪造已提交消息。
2. **`autoCompactIfNeeded` 内部条件统一**：
   - 非 force 路径改为检查同一个 `getCompactionTriggerThreshold(model)`（与外层同一个函数），不再用 `getAutoCompactThreshold`（AC 线）拦截主阈值；`shouldAutoCompact` 保留为对外的状态查询/测试包装，内部委托同一个阈值函数。
   - 所有出口（AC、预测、budget 恢复）共享同一个 `querySource` 守卫、`isAutoCompactEnabled()`、reactive-only / context-collapse 抑制开关与熔断上限——彻底消除 dev 中「force 绕过 reactive-only 抑制、普通路径却检查」的不一致。
3. **`Blocking` 语义回到可预期边界**：
   - 默认 `isAutoCompactEnabled() = true` 时 `P` 恒早于 Blocking（`P < AC = E−13K < E−3K`），Blocking 是永不触发的远端保险丝。
   - 用户显式关闭自动压缩（`isAutoCompactEnabled() = false`）时，回到基线 `34b3dc99` 语义：不做任何自动压缩（含 budget 恢复与 Blocking 恢复压缩）；Blocking 到达时给出明确错误提示引导手动 `/compact`（或 `blocking_limit` 合成 PTL，沿用基线返回类型），不让「禁用自动压缩」被 budget 恢复暗中违背。
   - 压缩查询（`isCompactionQuery`）始终跳过 Blocking 恢复与 budget 自动恢复，把错误原样返回给 `compactConversation` 缩减循环（与现有 `isCompactionQuery && isWithheld413` 分支一致）。
4. **流后预算不足恢复（`isBudgetStarvation`）**：
   - 当 `!budgetLimitedCompactAttempted && isAutoCompactEnabled() && !isCompactionQuery` 时，`budgetLimitedCompactAttempted = true`，调用一次 `autoCompactIfNeeded`（内部默认非 force 但对预算饥饿恢复开一个语义明确的受控参数，如 `options.reason = 'budget-starved'`，**显式跳过 `P` 阈值比较**——因为预算门已经用更保守的 payload 估算证明请求发不出去了，不能再让偏低的 usage 触发计数否决恢复）。
   - 保持每用户轮最多一次预算饥饿恢复、保留 3 连败熔断上限、压缩成功必须走 `commitCompaction` 后 `continue`。

### 4.2 `compact.ts` 摘要预算与缩减闭环（不改预算门公式，不碰 API 文件）

原则：**把预算门当成一个纯函数尺子拿过来本地量摘要，而不是另造一把 `estimateMessages` 尺子。**

1. **统一本地摘要预算预检函数（`compact.ts` 内部）**：
   - 直接复用 `src/utils/context.ts` 现成的纯函数 `getRequestBudget(model, payload, requestedOutput, betas)` 与 `estimateTokensFromPayload(payload)`（0 网络、0 改动 `context.ts`）。
   - 计算摘要请求完整 payload 的输入估算：
     - fork 候选输入：`{ system: cacheSafeParams.systemPrompt, messages: [...truncatedContext, summaryRequest], tools: toolUseContext.options.tools }`（与 fork 实际发送构成对齐）；
     - fallback 候选输入：`{ system: fallbackSystemPrompt, messages: normalizeMessagesForAPI(..., fallbackMessages), tools }`（与实际 `queryModelWithStreaming` 调用同构），`requestedOutput` 用该路径实际会传的输出预算（fork 为主模型 `maxOutput`，fallback 为 `min(COMPACT_MAX_OUTPUT_TOKENS, getMaxOutputTokensForModel(model))`）。
2. **发送前按缺口裁输入（fork 与 fallback 各裁各的真实 payload）**：
   - 目标是门禁 `availableOutput ≥ MIN_USABLE_OUTPUT_TOKENS`（4,096），为摘要质量更优的理想目标是预留 `min(期望摘要输出, MIN_COMPACT_SUMMARY_TOKENS = 8,192)` 可用输出，但硬底线为 `4,096`（只要达到 4,096 门禁就不拒发）。
   - 若预检 `budget.starved` 或理想输出不足：
     - 计算缺口 `gap = minTargetOutput − budget.availableOutput`（正数表示还需释放多少输入 token）；
     - 以 `estimateTokensFromPayload` 作为统一的估算度量，把完整 API round 按从最旧到最新裁掉，直到 payload 门禁估算 `estimatedInput ≤ 目标上限`，并调用现有 `truncateHeadToTokenBudget` / `stripToolResultsToBudget` 处理单轮过大或剩余尾部超限；
     - **每次重算完整 payload 的 `estimateTokensFromPayload` 并断言 `newEst < prevEst`**，替代原来 `compact.ts:924` 的「数组引用不等」判据（修掉 `stripToolResultsToBudget` 返回新数组但 token 未降的假进度）；
     - 若 `messages` 裁剪到最小保留量（至少保留 1 个完整 API round + 固定 system/tools/summaryRequest）后估算仍超门禁，**不发送这次摘要请求**（0 网络、0 queue 账本污染），直接返回结构化 `budget_starved` 结果交给外层判断，避免向 vLLM 投递一个本地已知必被拒发的摘要负载。
3. **fork 预检不过不盲发**：
   - 当前 dev 在 fork 返回非 PTL API 错误（含 `budget_starved`）时先落一次 `no_text_response` fallback，若此时 fallback 也没裁输入就原样撞墙。
   - 新逻辑：先对 fork 做本地预检，若本地放不下，直接跳过 fork 网络请求进入精简后的 fallback；若 fork 发出后返回 `budget_starved` 结构化消息（或 `prompt_too_long`），按明确通道透传给外层缩减循环，不当作模糊 `no_text_response` 掩盖信号。
   - **不并发发多个摘要请求**（fork → fallback 保持严格串行、互斥），避免瞬间向本机 vLLM 多塞一条排队请求影响位次观感。
4. **`budget_starved` 进入有界缩减循环（`shrinkForRetry` 扩展）**：
   - `streamCompactSummary` 在 fallback 收到 `response.apiError === 'budget_starved'` 时返回该结构化消息（与现有 `PROMPT_TOO_LONG` 透传分支并列），不再抛 `ERROR_MESSAGE_COMPACT_API_ERROR`；fork 收到 `budget_starved` 同理显式透传或转 fallback。
   - `compactConversation` 与 `partialCompactConversation` 循环条件增加 `isBudgetStarvedMessage(summaryMsg)`（用 `src/utils/outputBudget.ts` 现成的纯函数类型守卫）：
     - 与 PTL 共用 `MAX_PTL_RETRIES = 3` 上限和 3 连败外层熔断；
     - 每轮目标预算优先按门禁实际缺口 `estimatedInput − targetEstimatedInput` 计算（缺口小于估算的 2% 时按比例保底），调用带严格进度保证的缩减函数；若缩减后 `estimateTokensFromPayload` 未严格下降则主动丢弃一个最老完整 API round（保证 `newEst < oldEst`），无法保证下降时返回 null 停止重试；
     - 每次重试都同时重算完整 payload（system + tools + 新 messages + summaryRequest）再过 `getRequestBudget` 本地预检，只有本地预检通过才发出网络请求。
5. **明确不改的边界**：主请求（非摘要）在压缩失败后会照常进入 `deps.callModel` 的预算门；若预算门仍判 `starved`，走 §4.1 第 4 条的每轮一次受控预算恢复，仍失败则把原 `budget_starved` 错误如实抛出终止本轮，不掩盖、不死循环。

---

## 5. 自定义设置上下文收敛（只动压缩侧读取，不碰预算门窗口）

1. **窗口设置优先级与基线一致化**（保持 `src/utils/context.ts` 的 `resolveContextWindow` 现状，预算门照常用它）：
   - `CLAUDE_CODE_MAX_CONTEXT_TOKENS`（env，dev 已开放给所有用户，保留）与 `settings.maxContextTokens`（全局硬顶）继续按现有规则约束窗口；`modelContextWindows[model]` 与 `observed` 取最保守 `min` 的逻辑不变。
   - 压缩侧的 `getEffectiveContextWindowSize` 继续额外叠加 `CLAUDE_CODE_AUTO_COMPACT_WINDOW` 下限（基线 `34b3dc99` 已有行为）。
2. **压缩侧忽略 `provisional-413` 临时窗口下调**：
   - 在 `autoCompact.ts` 的压缩窗口计算处（不修改全局 `getObservedContextLimit`，因此 `context.ts` 的预算门窗口和 `max_tokens` 完全不变）过滤 `source === 'provisional-413'` 的记录，只采用服务端明确给出上限数字的 `error-limit` / 用户配置 / 环境变量。
   - 如果 `getObservedContextLimit` 当前不暴露 `source`，在 `contextLimitOverride.ts` 新增一个只读函数（例如 `getConfirmedObservedContextLimit(model)`）供 `autoCompact.ts` 调用；原有 `getObservedContextLimit` 行为不变 → `openai-overflow-learning.test.ts`、`context-limit-scope.test.ts` 等针对记录函数的既有测试**无需修改**。
   - 这样避免了无数字 413 把窗口按 `0.8` 悄悄改写后压缩点曲线横坐标在会话中途平移（曲线在固定生效窗口下保持单调，窗口本身若因确认的真实上限改变而降低则按新窗口安全触发）。
3. **模型键统一在 `autoCompact.ts` 内部完成**：
   - `getUpstreamModelName` 生产调用点只有 `autoCompact.ts` 与 `compact.ts`（已 grep 核实），阈值解析统一经 `getUpstreamModelName`（OpenAI 映射键）解析；`query.ts` 中 `calculateTokenWarningState` / `deps.autocompact` 不再一个传 `mainLoopModel` 别名、另一个内部换 upstream 键，统一从 `autoCompact` 导出同一个阈值入口内部解析。
   - Anthropic 协议自托管别名匹配继续由 `context.ts` 现有 `matchModelKey`（大小写/canonical/子串匹配）完成，不改全局模型映射行为。
4. **UI 百分比与实际触发点对齐**：
   - `calculateTokenWarningState` 中用于展示自动压缩进度的阈值对齐到统一压缩触发点 `P`（当 `isAutoCompactEnabled()` 为真时），消除「面板显示还剩 20% 却突然压缩」的错觉；`percentLeft` 仍做 `Math.max(0, ...)` 保护。
   - 不改动 `analyzeContext.ts` 的 `budget` 部分（它继续调用原样保留的 `getRequestBudget` 显示预算门数据），只检查引用编译类型通过。
5. **`settings.json` 原样复用承诺（向后兼容，无迁移）**：
   - `modelContextWindows`（int 或数字字符串经 `z.coerce` 转换，范围 `4,096–10,000,000`，大小写无关 + 最长子串匹配）与 `maxContextTokens`（同范围硬顶、只向下夹）的 schema、`sanitizeContextWindowSettings` 单条坏值剔除但保留其余配置的容错、优先级顺序全部不变；`queueDisplay` / `vllmQueueHints` 也不动。
   - 不新增 `settings.json` 键。变化只在「同一窗口值映射到哪个自动压缩触发点」：压缩点改由新单调曲线 `P` 决定；`maxContextTokens` cap、env 优先级以及 `max_tokens` 预算门行为均保持原样。
   - 自学习窗口文件 `context-limits.json`（位于日志缓存目录，非 `settings.json`）格式与读写照旧；仅压缩侧读取忽略 `provisional-413` 临时下调条目，`error-limit` 确认值继续生效。

---

## 6. vLLM 排队专项隔离清单（红线验收）

### 6.1 必须零 diff 的文件与代码段

| 类别 | 具体对象 | 验证方式 |
|---|---|---|
| vLLM 排队模块 | `src/services/api/vllmQueue/**` 全部 10 个文件 | `git diff` 为空 |
| 排队接线 | `src/services/api/client.ts`（`buildFetch` / `withQueueHints`）、`src/services/api/openai/index.ts`（`:407` 预算拒发门与 `:451` queue 挂点及之后释放逻辑）、`src/hooks/useQueueStatusLine.ts`、`src/screens/REPL.tsx` | 本方案生产文件白名单中不含它们；`git diff` 为空 |
| vLLM 相关设置 schema | `src/utils/settings/types.ts` 中 `queueDisplay`、`vllmQueueHints` | `git diff` 为空 |
| 长上下文超时/watchdog | `src/services/api/longContext.ts`（`compact.ts` 仅只读 import `isTruncatedStopReason`） | `git diff` 为空 |
| 槽位预留与 `max_tokens` 链 | `getMaxOutputTokensForModel`、`isMaxTokensCapEnabled`（`tengu_otk_slot_v1` 8K cap）、`clampOutputToWindow`、`getRequestBudget`、`getRequestBudgetForEstimate`、`getOutputSafetyBufferTokens`、`claude.ts:1695-1710` 与 `:1850-1876`、`openai/index.ts` 的 `budget.maxOutput` 使用处 | 不改 `src/services/api/claude.ts` 与 `src/services/api/openai/index.ts`；`context.ts` 上述函数 0 diff |
| 7 组排队测试 | `tests/smoke/vllm-queue-acceptance.test.ts`、`vllm-queue-anthropic.test.ts`、`vllm-queue-dispose-timing.test.ts`、`vllm-queue-gate.test.ts`、`vllm-queue-metrics.test.ts`、`vllm-queue-model.test.ts`、`vllm-queue-probe.test.ts` | 原样不修改，`bun test tests/smoke/vllm-queue-*.test.ts` 全绿 |

### 6.2 运行时行为不污染排队的论证与守护测试

1. **排队账本入口只可能在真正 fetch 时触发**：已核实 OpenAI 路径 `:407` 预算拒发在 `:451` `withQueueHints` 之前，`client.ts` 的 `withQueueHints` 位于 fetch 包装器内；本方案所有新增摘要预检全部在本地纯函数完成、不过才不发请求 → **本地拒发/本地拦截的摘要请求不会调用 `withQueueHints`、不会 `enqueue`、不会拉 `/metrics`**。
2. **排队可见性来源不变**：压缩摘要继续用 `querySource: 'compact'`（前后台分类维持现有前台规则），不新增自定义 source 字符串，不触发 `visibility.ts` 的「表外默认后台 + warning」路径。
3. **前台摘要数量不被无界放大**：所有摘要缩减都在本地预算通过后最多按既有 `MAX_PTL_RETRIES = 3` 上限触网，且 `isCompactionQuery` 阻止压缩内部嵌套自动压缩；不会为修压缩而引入疯狂重发摘要挤占 vLLM 队列的副作用。
4. **新增静态契约守护测试**（放在压缩测试文件里，只读 import / mock 计数，不改 queue 文件）：
   - 用例 A：模拟 `querySource: 'compact'` 的摘要因本地 `getRequestBudget` 预检 `starved` 且无法缩减 → 断言摘要触网函数调用次数为 **0**。
   - 用例 B：静态读取/检查依赖边界断言 `src/services/api/vllmQueue/` 无本 PR diff（CI 命令直接校验，见 §8.4）。

---

## 7. 测试计划与具体修改清单

### 7.1 新增 `tests/smoke/compact-monotonic-threshold.test.ts`

纯函数为主，不 mock 纯函数模块；只 mock 必需的副作用链（按仓库规范复用 `tests/mocks/log.ts`、`tests/mocks/debug.ts`）。

1. **0–260K 逐 token 全量单调扫描（快速断言模式）**
   - 不要在循环里写几十万次 `expect`（现有测试 2.8M 次 `expect` 很慢）。改为纯循环收集前 10 个违例记录到数组，循环结束后一次性 `expect(violations).toEqual([])`。
   - 扫描 `W` 从 `1` 到 `260,000`（另补 `260,001..450,000` 大步长或逐 token 验证衔接段），参数矩阵：
     - 默认输出 `maxOutput = 32K`（`r = 20K`）；
     - slot cap 8K（`r = 8K`）；
     - `CLAUDE_CODE_MAX_OUTPUT_TOKENS = 16000`（`r = 16K`）；
     - `CLAUDE_CODE_MAX_OUTPUT_TOKENS = 64000`（`r = 20K`）；
     - 自定义 `modelContextWindows` 输入 / `CLAUDE_CODE_MAX_CONTEXT_TOKENS` 输入两种窗口来源（`window` 来源不影响 `P` 在 `E` 轴上的斜率，但覆盖模型解析链）。
   - 断言三组性质：
     - `0 ≤ P(W+1) − P(W) ≤ 1`（整数非减、无跳变）；
     - 连续浮点内核 `P_cont(E + 0.25) > P_cont(E)`（可用斜率闭式检查或直接调用未取整内部函数，证明连续严格递增、无水平平台）；
     - `P(W) < AC(W)`（`E > 0` 时严格成立；覆盖小窗口比例 buffer 段）。
   - **锚点/步长上限护栏**：
     - 单轮总预留 `E − P(E)` 满足精确下界 `E − P(E) ≥ min(0.5E, 30_000)`（`E ≥ 0` 时：首段预留为 `0.5E`，其后各段预留单调增至 `30K` 及以上）；
     - 给定 `W=220K`（`r=20K`）`P = 160,000`、`W=260,000` `P = 180,000`、`W=262,144` `P = 181,675` 锁定基准数值。
2. **配置语义测试**
   - `isAutoCompactEnabled() = false`（分别通过 `DISABLE_COMPACT`、`DISABLE_AUTO_COMPACT`、用户 config `autoCompactEnabled: false` 三种方式）→ 主循环不触发任何自动压缩（mock `deps.autocompact` 断言调用次数为 0，或内部守卫返回 false）。
   - `reactive-only`（`tengu_cobalt_raccoon`）与 `context-collapse` 开启时，预测/预算自动恢复同样不偷跑（统一守卫一致生效）。
   - `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` 开启时取 `min` 语义保持（并注明测试 override 下曲线由显式百分比决定，单调契约针对默认曲线）。
   - 同一窗口下 `mainLoopModel` 别名与 OpenAI 映射 upstream 键给出一致阈值；切换 modelContextWindows 后缓存正确失效。
3. **小窗口与防抖动保护测试**
   - `W = 32K / 40K / 64K` 下 `AC` 均为正值，不会出现负阈值恒触发。
   - 压缩刚完成且 `currentTokens` 仅比 `lastCompactPostTokens` 多几千 token 时不重复压缩；增长到超过保护间距后正常触发；成功压缩后该状态字段被正确更新/清理。

### 7.2 新增 `tests/smoke/compact-budget-closure.test.ts`

针对报告 §9 的两个死锁场景做确定性集成测试（mock 副作用 API/stream 层，测试 `query.ts` + `compact.ts` 的真实控制流，不 mock 被测的纯阈值与预算函数）：

1. **220K 口径分歧恢复闭环**（对应报告 `tokens=153,212` / `estInput=216,479`）：
   - 门禁 payload 估算高于 AC 线、触发侧 usage 计数低于 AC 线、预算门返回 `budget_starved`；
   - 旧行为断言不再保留；新行为断言：**自动压缩被尝试一次**（即使触发侧计数低于 `P` 和 AC）、压缩成功后 `commitCompaction` 提交、新一轮请求真实缩短并发出；本轮不再重复 budget 恢复第二次。
2. **262,144 摘要超门禁本地预检 + 缩减闭环**（`tokens=181,862` / `estInput≈255,836`）：
   - 预测触发后，mock 出「不裁输入时 fork 与 fallback 摘要都会被门禁判 starved」的上下文；
   - 断言**不会原样向网络层发出超预算摘要请求**（预检拦截 → 缩减输入 → 本地 `getRequestBudget` 复检通过后触网）；
   - 最终产生并提交 `compact_boundary`，用户消息链可继续；全程触网的摘要请求次数 `≤ 1 + MAX_PTL_RETRIES`（无并发重复发送）。
3. **缩减进度严格下降断言**
   - 构造固定 system/tools 占比极大、`0.7^n` 目标大于当前 `estimateMessages`（旧代码引用相等即放弃）的场景；
   - 断言缩减循环确实裁掉了至少一个完整 API round 或 elide 了工具结果，每次候选请求的 `estimateTokensFromPayload` 严格下降；若触及最小保留下限仍 starved，在不超过 3 次内明确失败，不循环、不伪造摘要提交。
4. **预算饥饿恢复尊重用户开关与熔断**
   - `DISABLE_AUTO_COMPACT=1` 时预算门 `budget_starved` 直接报错，不自动压缩；连续失败达 3 次后熔断不再重试。

### 7.3 需要同步更新的既有测试（明确契约迁移，不偷偷删用例）

| 文件 | 需要调整的内容 |
|---|---|
| `tests/smoke/context-window-tuning.test.ts` | 移除 `60K` / `60,402` 等旧 `G` 锚点硬预期，改为 §3.1 新曲线锚点与单调性测试；或并入 §7.1 新测试文件后保留 G8/G9 配置警告原有测试部分 |
| `tests/smoke/context-window-docs.test.ts` | 同步 `ROWS` 中 `262144` 两行的 `growth` / `predictive`（注意 `estimateToolResultGrowth` 若删除则改为测新的统一压缩点导出函数，并更新文档对应字段公式与数值） |
| `tests/smoke/compaction-recovery.test.ts` | `BlockingRecoveryCoordinator` 若保留则测试保留；更新单轮恢复计数与统一提交断言（若 Blocking 收敛改为主阈值路径则更新对应 case 描述与行为断言） |
| `tests/smoke/context-window.test.ts` | 检查小窗口 AC buffer 比例化是否影响 `131072` 等用例（`E = 111,072 > 52K` 不受影响；若有 `<72K` 小窗口用例需更新 AC 预期） |
| `tests/smoke/context-window-docs.test.ts` 等文档一致性用例 | 更新 `docs/features/custom-context-window.md` 的公式段与 worked examples 使文档测试通过 |

明确不改的测试：`tests/smoke/vllm-queue-*.test.ts`（7 个）、`openai-overflow-learning.test.ts`、`context-limit-scope.test.ts`（若只对压缩侧读取新增过滤而保留 `getObservedContextLimit` 原行为，这些原测试应原样通过；如有个别直接断言「压缩阈值也吃到 provisional-413 窗口」的用例，单独列出并改写该一条断言为「压缩使用确认窗口」）。

---

## 8. 实施步骤与分 PR 切分

### 8.0 前置准备

- 当前工作区有 3 个未提交的旧 40K 测试/文档改动（`docs/features/custom-context-window.md`、`tests/smoke/context-window-docs.test.ts`、`tests/smoke/context-window-tuning.test.ts`）。本方案将替换 `P` 数值体系，先在切新分支前把它们 `git stash` 或单独归档，不带入新分支硬编码旧数。
- 建议从 `origin/dev`（`f588b18b`）切新分支 `fix/compact-monotonic-unified`（若决定基于当前 `dev-fix0.1.2` 继续，也建议第一 PR 先移除 `3c7f2a9b` 的 `40_000` 过渡常量再由本方案替代，避免历史里两次改同一魔数）。本计划按 **基于 `origin/dev` 干净基线实施** 编写，数值测试断言均不依赖 40K 过渡状态。
- 环境注意：当前会话 shell 中 `bun` 不在 PATH 且常见安装目录未找到（前次 review 已确认），`bun run typecheck` / `bun test` 需在装有 Bun 1.3+ 的环境执行；本机可用 `node node_modules/typescript/bin/tsc --noEmit` 先做类型零错误预检（已验证该方式当前 0 错误）。执行实施前先把 Bun 配入 PATH，不得以 `tsc` 代替测试验收。

### PR-1：统一压缩点曲线与窗口阈值纯函数（不接行为面大改）

- **文件范围**：`src/services/compact/autoCompact.ts`、（可选新增只读函数）`src/utils/contextLimitOverride.ts`、新增 `tests/smoke/compact-monotonic-threshold.test.ts`、同步 `tests/smoke/context-window-tuning.test.ts` 中 `G` 相关断言。
- **改动内容**：
  1. 实现 `estimateCompactionPointFromBudget(E)` 与模型级 `getCompactionTriggerThreshold(model)`；
  2. `getAutocompactBufferTokens` 小窗比例段（`E < 52K`）与内部一致化；
  3. `autoCompactIfNeeded` / `shouldAutoCompact` 的非 force 判断统一委托 `getCompactionTriggerThreshold`；保留 `options.force` 兼容字段但不再作为生产绕过 AC 门的依赖；
  4. 删除 `GROWTH_BASE_TOKENS` / `GROWTH_MID_TOKENS` / `GROWTH_MAX_TOKENS` 与分段 `estimateToolResultGrowth`（若无外部调用方可移除导出；`estimateMaxTurnGrowth` 改为 `E − P(E)` 或移除并让测试直接测 `P`）。
- **验收**：§7.1 纯函数测试全过；`bun run typecheck` 0 错误；vLLM 隔离 diff 检查为空。

### PR-2：`query.ts` 单入口触发与预算饥饿受控恢复

- **文件范围**：`src/query.ts`（仅 `:470` 附近 tracking 字段透传、`:680-695` pre-send、`:815-1015` blocking/predictive 收敛、`:1623-1691` budget 恢复段）、`src/services/compact/autoCompact.ts`（导出/选项微调）、`src/services/compact/commit.ts`（如无需改动则 0 diff，优先 0 diff）、`tests/smoke/compaction-recovery.test.ts`、`tests/smoke/context-window.test.ts`。
- **改动内容**：
  - 用单一 `runAutoCompactionCheck` 替代 pre-send AC + predictive 双触发；`commitCompaction` 统一提交并更新 `snipTokensFreed = 0` 与 `lastCompactPostTokens`；
  - 自动压缩关闭时所有自动路径关闭（含 budget 恢复），Blocking 回到基线清晰语义；
  - `budget_starved` 恢复每用户轮一次、支持跳过阈值但保留熔断与用户开关；压缩查询（`isCompactionQuery`）不触发自动恢复。
- **验收**：`compaction-recovery.test.ts` 与新增 budget 恢复分支用例通过；主循环 `force` 调用清零。

### PR-3：摘要门禁同源预检与 `budget_starved` 有界缩减

- **文件范围**：`src/services/compact/compact.ts`、新增 `tests/smoke/compact-budget-closure.test.ts`（`query.ts` 如需仅微调错误透传则严格限于 `isCompactionQuery` 分支）。
- **改动内容**：§4.2 全部 5 条；直接 import 复用 `getRequestBudget` / `getRequestBudgetForEstimate` / `estimateTokensFromPayload` 纯函数，不改 `context.ts` 这些函数的实现。
- **验收**：§7.2 四个场景全过；原 `truncateRetry` 相关测试（`src/services/compact/__tests__/truncateRetry.test.ts`、`tests/smoke/compaction-recovery.test.ts` 中 PTL 用例）同步通过；7 组 vLLM 测试原样通过。

### PR-4：文档、可视化同步与真机验收

- **文件范围**：`docs/features/custom-context-window.md`、`docs/context/context-compaction-explorer.html`（**已预置四方案曲线对比与判定链对比**：新统一方案、40K 过渡方案、旧 dev 60K 方案、2.8.4 原版；PR-4 随实施结果复核公式与数值）、`tests/smoke/context-window-docs.test.ts`、本计划状态勾选。
- **旧计划处理**：在 `docs/plan-predictive-compact-monotonic-growth.md` 顶部状态行加一行「已被 `docs/plan-monotonic-compact-from-34b3dc99.md` 统一曲线方案替代，40K 仅为历史过渡」，不改写其历史验证数据。

### 8.4 每 PR 必跑的隔离与回归门禁

```bash
# 1. 类型与单元/smoke（需 Bun 在 PATH）
bun run typecheck
bun test tests/smoke

# 2. vLLM 排队专项原样测试（不修改这 7 个文件）
bun test tests/smoke/vllm-queue-*.test.ts

# 3. 范围白名单硬校验（PR diff 不得出现白名单外的生产文件）
git diff --name-only origin/dev...HEAD -- src/
# 允许出现的生产文件仅限：
#   src/services/compact/autoCompact.ts
#   src/services/compact/compact.ts
#   src/query.ts
#   src/utils/contextLimitOverride.ts   （仅当新增只读过滤函数时）
# 另校验关键禁区显式无 diff：
git diff --exit-code origin/dev...HEAD -- \
  src/services/api/ \
  src/utils/context.ts \
  src/hooks/useQueueStatusLine.ts \
  src/screens/REPL.tsx \
  tests/smoke/vllm-queue-acceptance.test.ts \
  tests/smoke/vllm-queue-anthropic.test.ts \
  tests/smoke/vllm-queue-dispose-timing.test.ts \
  tests/smoke/vllm-queue-gate.test.ts \
  tests/smoke/vllm-queue-metrics.test.ts \
  tests/smoke/vllm-queue-model.test.ts \
  tests/smoke/vllm-queue-probe.test.ts
```

（若 `compact.ts` 确需 `context.ts` 类型签名变化才允许例外评审；本设计刻意做到 `src/utils/context.ts` 与 `src/services/api/` 整体零 diff。）

---

## 9. 真机验收方案（固定语料 A/B，不复用上次的变量夹具）

1. **环境**：独立 `/tmp` worktree 构建 + 独立 `CLAUDE_CONFIG_DIR`（`0600` 环境文件注入密钥），固定同一模型、同一 `CLAUDE_CODE_MAX_OUTPUT_TOKENS`、固定 prompt、固定工具白名单、固定 22 个内容逐字节一致的夹具文件（中文与代码/JSON 混合，避免纯重复英文接口变慢）。
2. **对照组**：
   - 基准组：`34b3dc99`（原始基线，实际首压 = AC 线）；
   - 对照组：`origin/dev`（60K 中点 + force 的旧 dev）；
   - 实验组：本方案分支。
3. **窗口档位矩阵**：`128,000`、`200,000`、`220,000`、`222,000`、`240,000`、`260,000`、`262,144`（7 档），每档至少重复 2 次（控制服务端波动）。
4. **每轮记录（观测指标，不改生产链路）**：
   - 请求预算门 `estInput` / `maxOutput` / `window` 来源与 `safetyBuffer`；
   - 触发侧 `currentTokens`、计算出的统一阈值 `T`；
   - 每次自动压缩发起原因（主阈值 / 每轮一次预算饥饿恢复）、成功/失败、是否提交 `compact_boundary`、摘要触网次数与重试缩减比例；
   - 成功响应的服务端 usage（含 cache_read/cache_creation），被拒请求只记本地估算不伪造 usage。
5. **通过标准**：
   - 0–260K 所有档位不再出现 `budget_starved` 后无恢复直接终止，也不再出现预测已启动但 fork/fallback 双双被本地门拒发后无缩减重试；
   - 同一配置重复运行首压位置稳定；相邻递增窗口档位的实测首次压缩触发位置无倒挂；
   - 压缩后链能继续完成指定任务，抽查摘要保留关键路径、当前进度和未完成事项；
   - **vLLM 排队核验**：打开 `queueDisplay: "vllm"`，在本地 vLLM（或本机 mock `/metrics`）下跑同一脚本，确认排队提示文案、前后台分类（title/hook 等后台仍零提示、`compact` 摘要仍按原前台分类）、请求准入后首块释放时序行为与基线一致，且本地拒发请求不产生任何排队行。

---

## 10. 风险与回滚

| 风险 | 缓解 |
|---|---|
| `E` 轴定义 `P` 后，不同 `r` 下隐式工具增长 `G = E − r − P` 随 `r` 略变 | 在 `r ∈ [8K, 20K]` 区间隐式 `G` 始终处于正值合理区间（可用测试断言 `G_implied > 0` 且分段斜率 `< 1`），且 `P < AC` 与 `P` 单调在 `E` 轴上与 `r` 无关 |
| 新曲线在 `E=200K` 处 `P=160K` 比 40K 方案 `165K` 提前 5K | 属于有意的小幅平滑调整（用 5K 换取起点斜率统一 ≥0.5 的全段严格递增与结构简化），在 PR 描述与文档数值表中显式列出 |
| 收敛统一阈值后影响 `StatusLine` / `TokenWarning` 显示百分比 | 属于自动压缩一致性的预期收益（百分比与实际触发点一致），相关组件不改代码，仅跑类型检查与快照/冒烟测试 |
| 忽略 `provisional-413` 后，遇到无数字 413 的真实小窗口端点少了一次自动降窗保护 | 由现有的 `reactiveCompact`（真实 413 时按服务端错误反应式压缩）兜底，不依赖试探性 `0.8` 永久缩窗 |
| 回滚方式 | 三个代码 PR 各自独立可 revert；曲线纯函数改动不涉及 settings schema 新字段、不涉及持久化格式变更（`lastCompactPostTokens` 为内存 tracking 可选字段，不落盘），回滚无数据迁移负担 |
