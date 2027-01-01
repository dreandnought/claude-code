# dev-fix0.1.2 单调压缩阈值与预算闭环修复：实施与测试报告

## 1. 提交信息

- 分支：`dev-fix0.1.2`（远端实际分支名，对应口头所称 `fixdev0.1.2`）
- 提交：`72778a7f` — `fix(compact): unify monotonic compaction threshold and budget recovery`
- 基线：`49363f1c`（推送前 fetch 确认远端未前进，fast-forward 普通推送，未 force push）
- 工作树：提交后干净；报告仅保存于 `/tmp`，未进 git
- 模型与渠道：TeleAI `Xing4.1-Preview`（Anthropic `/v1/messages` 兼容端点 `https://api-maas.teleai.com.cn`），注入 `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY` 与 `CLAUDE_CODE_MAX_CONTEXT_TOKENS`（另设 `CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT=1`），构建产物 `dist/cli-bun.js` 以 `--bare -p` 真实子进程执行

## 2. 代码改动摘要（9 个文件）

1. **统一压缩触发曲线 `P(E)`**（`E = W − min(maxOutput, 20000)`）：
   - 分段锚点 `(60k→30k)`、`(200k→160k)`、`(240k→180k)`、`(400k→305k)`，各段斜率均在 `(0,1]`，连续曲线严格递增、整数点非减且单步 `≤1`。
   - 220k–262144 原倒挂区间改为 `P = 160000 + (E−200000)×0.5`。
   - 小窗 `AC` buffer 在 `E<52k` 使用 `0.25E`，保证小窗 AC 非负；默认曲线满足 `P < AC`。
2. **自动压缩入口统一（移除 `force`）**：
   - 预发送只保留一次 `deps.autocompact`；删除 predictive 预发送块和 `{force:true}`。
   - `isAutoCompactSuppressed` 统一用户开关、查询来源、reactive-only、context-collapse 守卫；新增 `passesRecompactionSpacing`（基于 `commitCompaction` 写入的 `lastCompactPostTokens`）。
   - `calculateTokenWarningState` 的 warning/error 阈值在 autoCompact 开启时对齐到 `P`（`threshold − 20k`）。
   - 关闭自动压缩时，Blocking 检查直接返回 `PROMPT_TOO_LONG`（`reason: 'blocking_limit'`），不再走旁路自动压缩。
3. **budget-starved 受控恢复与摘要预算闭环**：
   - 流后 budget-starved 每用户轮最多恢复一次，调用 `deps.autocompact(..., { reason: 'budget-starved' })`：跳过 `P` 与 spacing，但保留全部用户开关/查询守卫和 3 连败熔断；成功后统一 `commitCompaction` 并 `continue`。
   - 摘要 fork 与 fallback 发送前均用与真实请求门禁同源的 `getRequestBudget` 做本地预检；starved 时先本地缩减（`fitSummaryPayloadToBudget` / `shrinkSummaryForRetry`），仍不可缩减则返回结构化 `budget_starved` 消息或 `ERROR_MESSAGE_COMPACT_BUDGET_STARVED`，不盲目触网。
   - `compactConversation` / `partialCompactConversation` 将 budget-starved 与 PTL/summaryTruncated 一并纳入 `MAX_PTL_RETRIES=3` 有界重试，每次缩减要求 token 估算严格下降。
4. **范围红线核验**：
   - `src/services/api/`（含全部 `vllmQueue/`）、`src/utils/context.ts`、`src/hooks/useQueueStatusLine.ts`、`src/screens/REPL.tsx` 及 7 个 `vllm-queue-*.test.ts` 均为 **0 diff**。
   - diff 与新文件中无任何 API key 或私有测试脚本路径。

## 3. 本地验证结果

- `bun run typecheck`（tsc strict）：**0 错误**
- `bun run lint`（biome 3376 文件）：**通过**
- `bun test tests/smoke`：**357 pass / 0 fail**（含新增单调曲线整数扫描 1..450k、多窗口矩阵、文档数值一致性、真实 `getRequestBudget` 驱动的摘要预算预检与缩减测试）
- 7 组 `vllm-queue-*.test.ts` + 压缩相关 smoke（11 文件）：**130 pass / 0 fail**
- `src/services/compact` 单测：**71 pass / 0 fail**
- 全量 `bun test` 与基线对照：修改版 `6384 pass / 22 skip / 22 fail`（基线规范化后 32 fail）；修改版唯一比基线多出的失败项为计时 flake `goalState.test.ts` 的 pause/resume 计时断言，单独运行该文件 **28/28 通过**；基线独有的 9 个旧 40K 断言失败已随本次测试同步消除。

## 4. TeleAI 云端真实场景测试（全部严格串行执行）

测试任务：链式读取 24 个约 42.8KB（约 1.1 万 token）的文件（每步按文件尾部 `NEXT=` 读取下一个，禁止并行和猜测），触发多轮真实工具回环与自动压缩。

| 声明窗口 W | 计算阈值 P(E) | 首次压缩前 token（首值） | 压缩次数 | 读取完成 | result / is_error |
|---:|---:|---:|---:|---:|---|
| 40000 | 10000 | 15145 | 20 | 24/24（精确 DONE 列表） | success / false |
| 64000 | 22000 | 24178 | 12 | 24/24（精确 DONE 列表） | success / false |
| 128000 | 74571 | 78664 | 3 | 24/24（精确 DONE 列表） | success / false |
| 200000 | 141428 | 142020 | 1 | 24/24 | success / false |
| 220000 | 160000 | 160179 | 1 | 24/24 | success / false |
| 222000 | 161000 | 169315 | 1 | 24/24 | success / false |
| 240000 | 170000 | 178335 | 1 | 24/24（精确 DONE 列表） | success / false |
| 260000 | 180000 | 187606 | 1 | 24/24（精确 DONE 列表） | success / false |
| 262144 | 181675 | 187346（多 Agent 轮为 188905） | 1 | 24/24（精确 DONE 列表） | success / false |

说明：
- **触发阈值严格单调递增**：相邻窗口 P 分别严格上升，彻底消除了旧版 220k–262144 区间不升反降的问题。实测首次压缩 pre_tokens 存在单次工具结果约 9k token 的步进量化（例如 260k 的 187606 与 262144 的 187346 相差 260 token，约 0.14%），不是阈值倒挂。
- **多 Agent + 压缩场景（W=262144）**：
  - 主代理真实调用 `Agent(general-purpose)` 读取 `f01.txt`，子代理返回 `ORION-4417`；
  - 主链完整读取 24/24 个 step 文件，中途压缩一次（pre=188905）后正常继续；
  - 最终回复精确为：`DONE: step01,…,step12 | ORION-4417 | step13,…,step24`，`is_error=false`。
- **小窗表现说明（非阻塞异常）**：40k/64k 窗口在预留 20k 输出后 `E` 分别为 20k/44k，`P` 分别为 10k/22k，低于压缩后系统提示+摘要+下一轮工具的固有上下文地板（约 16.5k），叠加单文件高达 ~11k token，因此出现“每读 1 个文件就压缩一次”的高频压缩（40k 20 次、64k 12 次），但每次压缩都伴随实际推进，无空转死锁、无预算拒绝、最终全部完成任务。spacing 守卫中 `lastCompactPostTokens` 取的是消息粗略估算（不含系统提示和工具定义），与实际全量 `tokenCount` 口径不完全一致，在极小窗口下间隔效果有限；本次未改动该语义以保持计划范围。
- **预算与排队核验**：所有 9 组云端运行的 debug 日志中 `budget_starved` 出现次数均为 **0**，未发生不可恢复的压缩失败或嵌套异常；`vllmQueue` 出现次数均为 **0**，确认公网云端路径零排队机制介入，代码 diff 也确认 vLLM 排队实现零改动。
