# dev0.0.9 阶段 A 修订报告（262k 自托管 vLLM）

- 日期：2026-12-13
- 分支：`fix/dev0.0.9-realtest`（自 `origin/dev` = `9019e130` fork）
- HEAD：`c64577f4`（已推送 origin）
- 上游：`qwen3827`，`max_model_len=262144`，已启用 `--enable-prefix-caching`
- 测试树：`/tmp/ccb-a220`；证据目录：`/tmp/harness/logs-a/`
- 声明窗口：未设 env 时按上游自校准 262144（effective 242144）；本轮 R1 按 262144 测试

---

## 一、结论摘要

1. **核心目标达成**：单个 API 回合聚合 16×45KB 工具结果、整体超窗时，压缩不再以 `Prompt is too long` 结束；R1 三轮均出现 `compact_boundary` 并产出文本。
2. **本轮新增 3 项修复**：env 窗口优先级、单回合 `tool_result` 剥离、回落发送前预算闸门。
3. **每轮仍有 2 次真实 400**：主请求与回落首次请求因本机估算偏低（218k vs 实际 262k+）先超窗，剥离后成功。属效率问题，非正确性问题。
4. **T15 事实召回失败**：摘要模型在 800KB 工具输出下丢掉用户事实，摘要原文明确“未发现用户消息”。非剥离逻辑导致，属摘要质量/模型能力问题。
5. R2–R8 未执行，因此**不能宣称阶段 A 矩阵全绿**；本报告只覆盖已执行的 R1、T15、冒烟与夹具自检。

---

## 二、本轮修复

| 提交 | 内容 | 验证 |
|---|---|---|
| `f1025b27` | `CLAUDE_CODE_MAX_CONTEXT_TOKENS` 优先级高于 settings map 与 `/v1/models` 观测值 | 设 W=220000 时 debug `effectiveWindow=200000`；不设时 242144 |
| `c64577f4` | 单 API 回合无法整轮丢弃时，按“最旧→最新、同消息内大→小”用标记替换 `tool_result`，保留 `tool_use` 配对与最新一条；回落摘要发送前先按预算截断，无法再缩则不发送 | 新增 6 个单测；R1 三轮通过 |

单元测试：新增 6 个全过；`src/services/compact/__tests__/` 69/69 通过。
类型检查：`tsc --noEmit` 零错误。
构建：`dist/cli-bun.js` / `dist/cli-node.js`，版本 `2.8.5-dev0.0.9`。
构建占位（`embeddedRg.ts`、`hunter.js`、`runSkillGenerator.js`、`claude-api/*.md`）保持未跟踪，未提交。

---

## 三、测试结果

### 3.1 R1：3 轮 × 16×45KB（单会话 --resume，W=262144）

| 轮次 | 结果 | 请求数 | boundary | PTL | 真实 400 | maxBody |
|---|---|---|---|---|---|---|
| 第 1 轮 | ✅ rc=0 | 22 | 1 | 0 | 2 | 903,908 B |
| 第 2 轮 | ✅ rc=0 | 27 | 1 | 0 | 2 | 906,299 B |
| 第 3 轮 | ✅ rc=0 | 21 | 1 | 0 | 2 | 961,566 B |

修复前同场景（同一构建链 `8bef038b`）：

| 轮次 | 结果 | 请求数 | boundary | PTL | 真实 400 |
|---|---|---|---|---|---|
| 第 1 轮 | ❌ Prompt is too long | 22 | 0 | 有 | 7 |
| 第 2 轮 | ✅（续接后） | 23 | 2 | 0 | 2 |
| 第 3 轮 | ❌ Prompt is too long | 22 | 0 | 有 | 5 |

### 3.2 T15 事实召回（重负载 + 压缩后追问）

- 两次尝试均失败：压缩后模型回答“没有 launch code”，实际事实 `AURORA-731` 在压缩前的独立用户轮中。
- 摘要原文（session transcript）写明“未发现用户消息，只有 16 个文件读取的工具输出”，说明摘要模型忽略了用户内容。
- T15 首轮：21 请求、boundary=1、PTL=0、2 次真实 400；复测：42 请求、boundary=1、4 次真实 400。
- 判定：非 P1-A 引入（剥离仅改 `tool_result`，用户文本未动）；属摘要模型在重工具输出下的召回退化。

### 3.3 冒烟与夹具自检

- 最小冒烟：`PONG`，`contextWindow=262144`，输入 101KB → 实际 23,761 tokens。
- `window400` 夹具：修复后为“有界缩容后放弃”，确认 P0 行为未回退。
- 多轮 `--resume`、代理故障注入、`/metrics` 探测均正常。

### 3.4 其他回归

- `bun test src/utils/__tests__/ src/services/api/__tests__/`：1701 通过，1 失败（`formatBriefTimestamp` 的 yesterday 用例，容器 locale 依赖，与本次改动无关）。

---

## 四、关键数据

- 估算偏差：消息本机估算 218,444 tokens；服务端 400 原文为 `contains at least 262145 input tokens`，偏差约 20%。
- 窗口与阈值（不设 env）：`effectiveWindow=242144`，`threshold=229144`；预测压缩未触发。
- 设 `CLAUDE_CODE_MAX_CONTEXT_TOKENS=220000`：`effectiveWindow=200000`，`threshold=187000`，预测压缩正常触发。
- 400 文案（vLLM）：
  `This model's maximum context length is 262144 tokens. However, your prompt contains at least 262145 input tokens ... (parameter=input_tokens, value=262145)`
  现有解析器不识别该“contains at least”变体，gap 为空；本次不影响结果（仍走比例缩容）。
- 回落剥离效果：903KB → 801KB → 603KB，先剥 4 个、再剥更多工具结果后成功。

---

## 五、残留问题与风险

1. **每轮 2 次 400**：估算偏低导致预测压缩不触发；P1-A 可兜底。收益取决于端点：当前 vLLM 在预填充前拒绝，单次约 1.3s，代价有限。
2. **摘要召回退化**：重工具输出下用户事实可能丢失；若产品承诺长会话记忆，需要提示词加固或确定性保留最近用户消息。
3. **fork 路径仍会被 starved 拒发**：实际由 streaming 回落完成压缩，属预期备选，但失败原因只有 debug 可见。
4. **P1-C 未做**：`tengu_hawthorn_steeple` 默认关闭，聚合工具结果预算仍不生效；本轮按决定跳过。
5. **估算口径未统一**：预测门与请求构建器仍有差异，未做遥测。

---

## 六、与 main 的差异

- main tip：`4e969210`；非 200k 兼容工作集中在 `5e20fdd7`，只改窗口声明/自校准/启用 `REACTIVE_COMPACT`，未触碰 `compact.ts`、`query.ts`、`toolResultStorage.ts`。
- main 上四层缺陷仍存在，且缺 `force: true`、boundary 回吐、`truncateHeadToTokenBudget`；本次新增的 env 优先级、回合内剥离、回落闸门也不在 main。
- main 与 dev 0.0.9 已分叉，本轮未做 cherry-pick，main 未改动。

---

## 七、未执行项

| 项 | 原因 |
|---|---|
| R2（5 轮 × 8×45KB） | 用户决定收尾，未跑 |
| R3–R8 回归 | 同上 |
| P1-C 聚合工具结果预算 | 用户明确先不做 |
| P2-A gap 解析 / P2-B 校准 / P2-C 遥测 / P3 估算统一 | 用户判断当前端点收益低，跳过 |
| T15 召回加固 | 同上，仅记录风险 |

---

## 八、建议（阶段 B 前置）

1. 若阶段 B 继续使用弱摘要模型 + 大工具输出，优先做“确定性保留最近用户消息/显式记忆”，而不是只改提示词。
2. 若把窗口收紧到 200k 附近或换成拒绝成本更高的端点，再启用 P2-B 校准（先遥测、后系数，只放大估算并设上限）。
3. 补跑 R2/R8，确认多次压缩与中文密集负载；R8 可直接给出校准系数所需证据。
4. P2-A 可顺手补，成本极低，只影响日志可读性。

---

## 九、证据索引

- 修复后 R1：`/tmp/harness/logs-a/T16h-r{1,2,3}/`（`cli.log`、`debug.txt`、`requests-*.jsonl`、`responses-*.jsonl`）
- 修复后 220k 单轮：`/tmp/harness/logs-a/R1c-220k/`
- 修复前 R1：`/tmp/harness/logs-a/R1-run1-r{1,2,3}/`、`R1b-before-fix/`
- T15：`/tmp/harness/logs-a/T15-r{0,1,2}/`；session transcript 在 `/tmp/ccb-a220-run/t15-recall/cfg/`
- 冒烟/夹具：`/tmp/harness/logs-a/smoke-qwen/`、`smoke-window400/`
- 运行脚本：`/tmp/harness/{proxy.ts,run-t.sh,t16-heavy.sh,t15-recall.sh,preflight.sh,analyze.py}`
