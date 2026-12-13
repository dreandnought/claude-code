# dev0.0.9 · 220k 阶段 A 后续计划（现状 · 检查 · 优化 · 修复）

- 文档日期：2026-12-11
- 代码分支：`fix/dev0.0.9-realtest`（自 `origin/dev` = `9019e130` fork）
- 当前 HEAD：`8bef038b`（已推送 origin）
- 测试树：`/tmp/ccb-a220`；运行目录 `/tmp/ccb-a220-run`；夹具 `/tmp/harness`
- 构建：`/root/.nvm/versions/node/v24.1.0/bin/bun run build.ts` → `dist/cli-bun.js`（bun 1.3.13 / node 24 均可）
- 本轮约束：**不动 main 分支；本文件不伴随任何代码修改与提交**

---

## 一、现状总结

### 1.1 提交链（按时间顺序，均为本分支）

| 提交 | 内容 | 验证 |
|---|---|---|
| `85cb292b` | 非 SSE 错误体通过队列包装读取 | 阶段 A 前序用例 |
| `08e0c84b` | 预测压缩跳过 autoCompact 的 E−buffer 二次闸门 | T11a：175k 触发 `pre_tokens=175722` |
| `c000e080` | dispatch 预算只统计 ≥100k 的长发送 | T7/T8 无异常 |
| `c277ce6c` | `/context` 面板与 auto 阈值改用上游模型键 | T12：220k/env、187k、headroom 6.6k |
| `876bcd9a` | `clear-observed` 使用上游模型键 | T5：clear 后 entries=[]，面板回 220k |
| `c7e28ea8` | 压缩内部不再嵌套压缩（PTL 不再被 compact 查询扣留） | T11b5：169 → 2 请求，14s → 3s |
| `946f8286` | 服务端 gap 可忽略时改为按比例缩容 | T16 第 2 轮由失败转成功（`pre_tokens=171874`） |
| `8bef038b` | summary 回落路径把 PTL 作为摘要结果返回 | `window400` 夹具：从硬中断变为“有界缩容后放弃” |

### 1.2 阶段 A 结论（220k 真机）

- 通过：T1–T15（含 T4 新构建回归、T6 四种 413、T7 110s 首块 hold、T10 starved→220k、T15 压缩召回）。
- 部分通过：T16（真实工具环 + 多次压缩）。
- 已知非缺陷项：T9b 全量 `length` 注入、T13 排队行需 TTY、`[1m]` 在自托管端点被剥离、vLLM 400 文案与 Anthropic 不同。

### 1.3 当前唯一阻塞缺陷（T16）

**现象（可复现，`/tmp/harness/logs-a/T16j-heavy`）**

- 单轮 16 个 45KB Read → 一条 user 消息聚合 793KB（≈198k 本机估算）。
- `autocompact: tokens=216366 threshold=187000` → 触发压缩。
- fork 路径被发送前闸门正确拒发：`API Error: Context is at ~102% … (223460 tokens used, 512 left)`、`apiError=budget_starved`。
- streaming 回落路径**照发** 778KB → 400：`maximum context length is 220000 … contains at least 220001 input tokens`。
- `8bef038b` 生效后：`compact: giving up after 2 inner shrink attempts (prompt too long)` → `reactiveCompact: emergency compaction failed` → 该轮 `Prompt is too long`，共 4 次请求。

**非确定性**：`/tmp/harness/logs-a/T16-diag` 同构建 4 轮全过，出现两次压缩（`pre_tokens=165525`、`194106`），0 个 400。差异取决于模型是否把 16 个 Read 并行成单个 API 回合、以及真实 token 密度。

**根因分层（已确证）**

1. 一回合内工具结果聚合预算未生效：`tengu_hawthorn_steeple` 默认 false → `provisionContentReplacementState` 返回 undefined → `applyToolResultBudget` 空跑。
2. 压缩缩容粒度为 API 回合：`truncateHeadForPTLRetry` / `truncateHeadToTokenBudget` 在 `groups.length < 2` 返回 null；唯一回合本身 > 窗口时无解。
3. 回落路径绕过发送前预算闸门：同一 payload fork 拒发、fallback 照发。
4. vLLM 文案 `contains at least N input tokens` 不被 `parsePromptTooLongTokenCounts` 解析 → gap 恒为 undefined（`946f8286` 的比例兜底在本场景未触发，只能依赖 `truncateHeadToTokenBudget`，而它被第 2 条挡住）。

### 1.4 main 分支结论（只读评审，不改动）

- 非 200k 兼容工作集中在 `5e20fdd7`（main tip `4e969210` 前 4 个 docs 提交），该提交只改窗口声明/自校准/启用 `REACTIVE_COMPACT`，未触碰 `compact.ts`、`query.ts`、`toolResultStorage.ts`。
- main 上四层缺陷全部存在，且因启用 `REACTIVE_COMPACT`，嵌套压缩递归通道是打开的；main 还缺 `force: true`、boundary 回吐、`truncateHeadToTokenBudget`。
- 结论：main 与 dev 0.0.9 已分叉，不做 cherry-pick；本轮只在本分支修复。

---

## 二、接下来的计划

### P1-A（核心）回合内工具结果剥离

- 目标：单个 API 回合自身超窗时，压缩仍能推进。
- 位置：`src/services/compact/compact.ts`（`truncateHeadForPTLRetry`、`truncateHeadToTokenBudget`），必要时复用 `src/services/compact/grouping.ts`。
- 方案：当可丢回合不足（`groups.length < 2`）或保留回合本身超预算时，进入“回合内剥离”：
  - 仅针对最后一个回合的 `tool_result` 块，按“最旧 → 最新”“最大 → 最小”丢弃，直到估算进入预算；
  - 保留至少一条最新结果，注入 `PTL_RETRY_MARKER` 同类标记，便于后续识别；
  - 不改动纯文本 user 内容与 `tool_use`（保持成对，避免 API 400）。
- 验收：`T16j-heavy` 场景出现 `compact_boundary`，且每次尝试的请求体严格递减；无 400 重发；最终该轮产出文本。
- 风险：丢工具结果会降低摘要召回；需在摘要提示中说明“部分工具输出已省略”，并在 T15 回归里确认关键事实仍可召回。

### P1-B 回落路径发送前预算闸门

- 目标：消除“fork 拒发、fallback 照发”。
- 位置：`src/services/compact/compact.ts`（`streamCompactSummary` 的 streaming 分支）。
- 方案：发送前用与主线程一致的 `getRequestBudget`（`src/utils/context.ts`）判定：
  - 超窗 → 先按 `window − safetyBuffer − summaryReserve` 截断（复用 P1-A 的回合内剥离）；
  - 截断后仍 starved → 直接返回带 PTL 语义的结果，不发请求。
- 验收：`T16j-heavy` 中 fallback 不再出现 778KB 的请求；或出现但 body ≤ 预算。
- 风险：截断会改变 prompt cache 前缀；压缩请求本就独立于主对话缓存，可接受。

### P1-C 每轮聚合工具结果预算（落在客户端能力上）

- 目标：从源头避免“一轮读爆”，对所有端点生效。
- 位置：`src/utils/toolResultStorage.ts`（`provisionContentReplacementState` 开关）、`src/query.ts`（调用点）。
- 方案（二选一，先做评估再定）：
  1. 保持 GrowthBook 语义，但为自托管/离线构建提供显式开关（例如 env 或 settings 项），默认仍关闭；
  2. 改为“窗口感知”的本地兜底：当本轮 `tool_result` 合计估算 > 窗口 × 60% 时，强制把最大块落盘为预览，不依赖远端灰度。
- 验收：16×45KB 场景下，单条 user 消息聚合估算 ≤ 50k（或窗口阈值），主请求正常发出并得到回答。
- 风险：落盘替换改变已发送前缀 → 必须沿用 `contentReplacementState` 的“已见即冻结”语义，避免 prompt cache 抖动；需要补 T15 召回回归。

### P2-A vLLM / 更多文案的 gap 解析

- 位置：`src/services/api/errors.ts`（`parsePromptTooLongTokenCounts`）。
- 方案：新增 `contains at least (\d+) input tokens` 与 `maximum context length is N` 组合解析；统一返回 `{actual, limit}`，并在无法得到 actual 时返回 limit。
- 验收：单元矩阵 5 种文案；真机 T16 日志出现非空 gap。

### P2-B 压缩输入预算与校准

- 位置：`src/services/compact/compact.ts`（`getCompactInputBudgetTokens`、`COMPACT_INPUT_SAFETY_BUFFER_TOKENS`）、`src/utils/context.ts`（`getOutputSafetyBufferTokens`）。
- 方案：
  - 对 `env / observed / model-map` 源把固定 1024 改为“3% + 校准余量”；
  - 用最近一次响应的 `usage.input_tokens / 本机估算` 得到比例系数（滑动窗口），修正压缩预算；
  - 保证 summary 请求预算 ≤ `window − 输出余量 − 8192`。
- 验收：T16 中 summary 请求在发出前即被截断到预算内；T2/T10 的钳制数值不发生回归。

### P2-C fork 回落可观测性

- 位置：`src/services/compact/compact.ts`（fork 失败分支）、`src/utils/debug.ts`。
- 方案：记录 `reason`（异常 / 无文本 / 被关闭 / starved）与 payload 估算、窗口源；失败时输出一行可检索的 debug 摘要。
- 验收：任意一次 T16 失败都能从 debug 日志直接读出“为什么走 fallback”。

### P3 估算口径统一

- 位置：`src/query.ts`（预测压缩 `currentTokens`）、`src/utils/context.ts`（`estimateTokensFromPayload`）。
- 方案：预测门统一使用“system + tools + messages”全量估算；给出估算偏差的遥测（每次请求后对比 usage）。
- 验收：同一轮预测门与请求构建器算出的估算差 < 2%。

---

## 三、测试计划

### 3.1 单元测试（bun test）

1. `truncateHeadForPTLRetry` / `truncateHeadToTokenBudget`
   - 只有 1 个 API 回合且超预算 → 返回剥离后的回合（不再 null）；
   - 多回合 → 行为不变（回归）；
   - 剥离后 `tool_use`/`tool_result` 保持成对。
2. `streamCompactSummary`
   - fork 与 fallback 两条路径返回 PTL → 都返回给调用方；
   - fallback 发送前超预算 → 不发请求（可用 stub 计数）；
   - 非 PTL 的 API error → 仍然抛 `ERROR_MESSAGE_COMPACT_API_ERROR`。
3. `parsePromptTooLongTokenCounts`
   - Anthropic / Vertex / OpenAI / vLLM(“at least N input tokens”) / 无数字 → 预期 `{actual,limit,gap}`。
4. `getCompactInputBudgetTokens` + 校准系数
   - `window=220000, source=env` → 预算 ≤ 210784；
   - 估算 194k 时 summary 必须被预截断。

### 3.2 夹具（`/tmp/harness`）

- 已就绪：`pass`、`window400`（vLLM 文案）、`ptl-once/always`、四种 413、`stripusage`、`stripreason/lengthreason`、`hold-first-chunk`、`metrics*`。
- 需新增：
  1. `shape-assert`：在 `TLOG_BODIES=1` 基础上输出 `msgs/msgChars/blocks`，断言“消息数增加但字节不增”不会出现；
  2. `window400-nofallback`：tools ≥ 10 返回 500 强制走 fallback，tools ≤ 1 返回 vLLM 400，用于定点验证 P1-B；
  3. `dupe-read`：同一文件重复读取时记录结果长度，确认模型重读不会造成不可见膨胀。
- 断言脚本：每次尝试的 POST body 严格递减、总请求数 ≤ `MAX_PTL_RETRIES + 3`、出现 `compact_boundary`。

### 3.3 真机矩阵

| 编号 | 场景 | 判据 |
|---|---|---|
| R1 | T16 heavy：3 轮 × 16×45KB（单会话 `--resume`） | 至少 1 次 boundary；每轮请求体递减；无 400 重发；产出文本 |
| R2 | T16 长链：5 轮 × 8×45KB | 2 次 boundary；第 4/5 轮不出现 PTL 失败 |
| R3 | 回归 T1/T2：120k 不压缩、150k 边界、162k 钳制 | 数值与阶段 A 一致（±1k） |
| R4 | 回归 T10：默认 200k 拒发文案 + 220k 同负载成功 | 文案完整、零 POST |
| R5 | 回归 T15：3 轮事实召回 | AURORA-731 / NOVA-9 仍正确 |
| R6 | 回归 T4：OpenAI PTL-once | 3 请求、PONG |
| R7 | 回归 T6/T7：413 四态、110s hold | 与阶段 A 一致 |
| R8 | 新：中文密集中文负载 150k | 估算偏差记录，不出现“估算通过但服务端 400” |

### 3.4 每次修复后的固定动作

1. `bunx tsc --noEmit` 零错误；
2. `bun test src/services/compact/__tests__/` 与新增用例；
3. `bun run build.ts` 重建；
4. R1 + 受影响回归；
5. 提交（Conventional Commits）并推送本分支。

---

## 四、执行顺序与检查点

1. **检查点 A（P1-A + P1-B）**：`T16j-heavy` 由失败转为“压缩成功 + 产出文本”；请求体严格递减。
2. **检查点 B（P1-C）**：同一场景在未触发压缩前就把聚合工具结果压到预算内（主请求直接成功）。
3. **检查点 C（P2-A/B）**：日志出现非空 gap；summary 请求在发出前被截断；T2/T10 数值无回归。
4. **检查点 D（P2-C/P3）**：失败可归因（debug 一行）；预测估算与请求估算差 < 2%。
5. **阶段收尾**：R1–R8 全绿后，输出阶段 A 修订报告，并给出与 main 的差异说明（不改 main）。

---

## 五、待确认清单

1. `tengu_hawthorn_steeple` 在官方客户端的线上状态（本仓库 GrowthBook 为空实现，无法确认）；决定 P1-C 走“显式开关”还是“本地窗口感知兜底”。
2. T16 失败时 fork 走 fallback 的确切原因：已知是 `budget_starved`（发送前闸门），但需确认是否还有其他触发（异常/无文本）。
3. 自托管端点的真实 token 密度分布（英文/中文/代码各一组标定），用于 P2-B 的校准系数。
4. 是否接受“压缩时丢弃部分工具结果”的产品语义（影响摘要召回），需要与阶段 B 的召回判据对齐。

---

## 六、证据索引

- 阶段 A 报告：`/tmp/harness/STAGE-A-REPORT.md`
- 关键用例：
  - `/tmp/harness/logs-a/T16j-heavy`（P0 后仍失败，含 body 形状）
  - `/tmp/harness/logs-a/T16-diag`（同构建成功、两次压缩）
  - `/tmp/harness/logs-a/Tp0-window400`（vLLM 文案 400，有界）
  - `/tmp/harness/logs-a/T11b3-ptl-always-bodies`（修复前 169 请求）
  - `/tmp/harness/logs-a/T11b5-ptl-always-fixed`（修复后 2 请求）
  - `/tmp/harness/logs-a/T15-recall`、`T16h-multiturn`、`T10c/T10d`
- debug 日志：`/tmp/ccb-a220-cfg/debug/<session>.txt`（含 `autocompact: tokens=…`、`Compact cache sharing: no text…`、`compact: giving up after …`）
