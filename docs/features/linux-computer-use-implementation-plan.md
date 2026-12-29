# Linux Computer Use 横向对比与能力实现 / 修复方案

> **存放分支**：`docs/linux-computer-use-plan`（从 `dev` 切出，基点提交 `f588b18b18a52d4739e2b0230ff9a6d9b23a151a`）
> **本仓库审计基线**：`claude-code-best/claude-code` 本地 HEAD `f588b18b`（经逐文件比对，核心 Computer Use 文件与上游 `claude-code-best/claude-code` 最新 `main` 完全一致）
> **外部调研基准**（2026-12-29 核查）：
> - `openai/codex` @ `cfbdbdc`（2026-12-28）
> - `xai-org/grok-build` main @ `2bdd1d6`
> - `deepseek-ai/deepseek-harness` @ `c66d0951`（npm `@deepseek-ai/dsh@0.4.0-rc.2`）
> - `MoonshotAI/kimi-code` v2.11.1（旧 Python `MoonshotAI/kimi-cli` 已归档）
> - `trycua/cua`、`anthropics/anthropic-quickstarts`、`bytedance/UI-TARS-desktop`、`simular-ai/Agent-S`、`xlang-ai/OSWorld`

---

## 1. 结论摘要

1. **横向结论：Codex、Grok Build、DeepSeek Harness、Kimi Code 这四家主流编码 Agent，官方核心都没有完整实现 Linux 端桌面 Computer Use。** 它们的官方桌面操控全部只做 **macOS + Windows**（个别还只把原生 GUI 放在闭源 Desktop 守护进程里），Linux 上要么明确不支持/隐藏能力入口，要么 CLI 直接静默忽略配置，实际只能靠**通用 MCP 客户端外接第三方驱动**。
2. **真正完整支持 Linux（含 X11，Wayland 分合成器部分支持）的是专门的桌面驱动项目，首选参考是 `trycua/cua` 的 Rust 驱动 `cua-driver`。** 它已经实现了 X11（`x11rb` MIT-SHM + XTEST/XInput2）、Wayland（XDG Portal ScreenCast/RemoteDesktop/libei、PipeWire、wlroots/KWin/合成器原生协议）和 AT-SPI 无障碍树（纯 Rust `atspi` + `zbus`），并返回帧级坐标映射与 `capture_id`。**DeepSeek Harness 官方实验包已经示范了把它以 `cua-driver mcp`（stdio MCP）或 UniFFI 原生模块桥接进宿主的两种做法。**
3. **主流 Agent 在 macOS/Windows 上高度趋同的架构**是：*独立原生守护进程 + MCP/REPL 桥 + 无障碍树与截图双模态 + 应用身份白名单 + 确认策略与敏感动作硬标志 + 生命周期 hook 强制清理输入状态*。本仓库已有的 `mcp__computer-use__*` 管线（`request_access` 弹窗、`tier` 分级、`wrapper.tsx` `.call()` 覆盖、文件锁、`cleanup.ts`）天然契合这套范式，**不需要推倒重做，问题在于 Linux 门控被跳过、跨平台执行器半成品、Linux 后端停留在未实测原型**。
4. **针对本仓库推荐“宿主权限编排保留 + Linux 可插拔后端”方案**：
   - **宿主层（保留并加固）**：继续使用现有 24 个细粒度 `mcp__computer-use__*` 工具、`wrapper.tsx`、`bindSessionContext`、`toolCalls.ts`、`ComputerUseApproval` 弹窗、文件锁和 `cleanup.ts`。绝不用外部 MCP 原始工具直接替换给模型，也不外包权限决定给驱动默认配置。
   - **Linux 后端（可插拔，双实现）**：
     - **主实现 `cua-driver` 内部桥接后端**：由宿主在进程内部通过 MCP `Client` + `StdioClientTransport` 拉起并管理 `cua-driver mcp` 子进程（**不注册进用户 MCP 列表、不向模型暴露其工具名**），强制 `bounded` 权限模式与白名单 env，映射其帧坐标与 AT-SPI 能力。用于 X11 增强与 Wayland 主力路径。
     - **兜底/零大二进制实现 `local-x11` 纯 TS 内嵌后端**：重写 `src/utils/computerUse/platforms/linux.ts`，去掉全部 `Bun.spawn*`/`Bun.file` 依赖（Node `ccb` 与 Bun `ccb-bun` 双运行时都能跑），用 `child_process`/`execa` argv 调用 `xdotool`/`xrandr`/`xprop`/`scrot`/`xclip` + `sharp` 预缩放，X11 完整可用，也是 Xvfb 沙箱模式的执行内核。
   - **落地顺序**：先做 **M0 紧急止血与开关治理**、**M1 安全门控与跨运行时底座修复**（堵住拒绝后仍可点击输入的漏洞），再做 **M2 X11 全量重构与 `cua-driver` 桥接**，最后做 **M3 Wayland 支持矩阵 / AT-SPI 语义操作 / 沙箱隔离**与 **M4 清理、双运行时验证与上游回馈**。

---

## 2. 横向对比：主流编码 Agent 的 Computer Use 实现与 Linux 支持

### 2.1 总览矩阵

先明确四种容易混淆的“支持 Computer Use”形态：

- **A. 原生内置 GUI 工具**：CLI/Core 自己实现截屏、键鼠执行器（不需要外部桌面宿主或第三方驱动）。
- **B. 官方外置守护进程 + 官方 MCP/REPL 桥**：核心闭源原生服务随官方 Desktop/daemon 或官方插件分发，CLI 通过 MCP 调用；有些在插件层提供 `js` 代码执行（CodeAct）工具。
- **C. 官方适配第三方开源驱动**：核心通过官方适配包桥接外部开源 Computer Use 驱动。
- **D. 仅通用 MCP 客户端**：CLI 只提供标准 MCP 客户端能力，用户自行安装第三方 computer-use MCP server 才能用。

| 项目 | 官方形态归类 | 官方 macOS 实现 | 官方 Windows 实现 | 官方原生 Linux 实现 | 官方 Linux Wayland 实现 | Linux 上实际可用路径 | 权限 / 审批要点 |
|---|---|---|---|---|---|---|---|
| **OpenAI Codex** (`openai/codex`) | B（CLI 外接原生 helper + Node REPL MCP）；Linux 上退化为 D | `Codex Computer Use.app` 原生服务（ScreenCaptureKit `SCStream` + AX 树/坐标动作）+ `@oai/cua-repl` 的 `js` CodeAct 调 `@oai/cua/tinyskyAlt` | `codex-computer-use.exe`（命名管道 IPC，UIA 树 + 前台键鼠接管 + 蓝色 overlay）+ REPL | **无**。配置 schema `deny_unknown_fields` 不含 `linux`；Linux 开源 CLI 开启 `[computer_use]` **静默忽略**（不报 OS 不支持） | **无**（Linux 官方文档写未来版本才支持） | 通用 MCP 外接第三方服务（已有社区 XDG Portal MCP 跑通的 issue 案例 #52654）。MCP 调用**不进** Landlock/seccomp shell 沙箱 | 应用白名单（bundle ID / AUMID / 签名 exe）；`_meta` confirmation policies 四档；`codex_sensitive_action=true` 强制同步审查**不被 Full Access 跳过**；`codex_requires_user_input` 强制人工输入；物理 Esc 硬停止；`Stop`/`Interrupt` hook 调 `turn_ended` |
| **Kimi Code** (`MoonshotAI/kimi-code`) | B（官方闭源插件 MCP + launchd/管道守护进程）；Linux 上退化为 D | 官方插件 `kimi-cu`：`KimiCU.app`（launchd 服务）`mcp --surface codeact`，暴露 `js`/`js_reset`；AX 树 + 截图，后台 AX 动作不移动真实光标 | 官方插件 `kimi-cu-win`：自带 `node-repl.exe` 经命名管道连闭源 `kimi-cu.exe`（UIA + 截图 + 真实键鼠，短暂抢占键鼠，限 Win10 1903+ x64） | **无，且显式双层拦截**：`kimiCu.ts:292` 非 darwin 拒绝、`:516` 抛仅支持 macOS；Win 限 `win32&&x64`；插件市场 `platforms` 在 Linux 隐藏条目 | **无**（`wayland` 在仓库里只用于终端剪贴板读取） | 通用 MCP（stdio/http/sse）外接第三方；官方 WebBridge（Linux amd64/arm64 daemon + Chrome 扩展 CDP）只能控**网页**，不能控桌面应用 | 权限模式 `manual`/`yolo`/`auto` + Plan；策略链短路（deny > 会话批准 > auto > ...）；MCP 工具统一走 `mcp__<server>__<tool>` 审批；但只暴露 `js` 导致一次批准可做多步动作，审批粒度粗；无 Landlock/seatbelt shell 沙箱 |
| **DeepSeek Harness** (`deepseek-ai/deepseek-harness`) | 核心 A（自研 `cua_run_code`）+ **C（官方实验包桥接 `cua-driver`）**；纯 Linux 上核心不启用，靠 C 或 D | `dsh-cua-macos`（Swift + AX），挂进 `ctx.computerUse` 与 `dsh-cua` App/Window 对象模型（`cua_run_code`） | `dsh-cua-windows`（C# + UIA）；`cua-windows/src/windows-host.ts:23` 对普通 Linux 显式抛错（WSL 下是操控 Windows 桌面） | **官方核心无**：`cua.patch.yml` 在非 darwin/win32 禁用 `ui-cua`；`docs/subsystems/computer-use.md` 明写仅 macOS/Windows。`xdotool`/`pyautogui` 全仓 0 命中 | **官方核心无**；但官方实验包桥接的 **`cua-driver`** 实现了 Wayland（X11+Wayland，分合成器矩阵） | ① 官方实验包 `@deepseek-ai/dsh-experimental-computer-use-cua-driver-mcp`（拉起 `cua-driver mcp`）或 `-native`（UniFFI `@trycua/cua-driver`），默认关闭；② 第三方插件（纯 Linux 插件多为 0–2★） | `dsh-cua` 用 `ctx.userQuestions` 做按应用授权卡；对外 `dsh-cua-mcp` 用 MCP form elicitation 或环境变量放行。**注意坑**：DSH 普通 MCP 工具桥本身**默认不弹审批**（`tools/pre-execute` 默认 `allow`，需策略监听器改 `ask` 才审批）——与本仓库把 CU 放 `allowedTools` 类似，权限要靠上层补 |
| **Grok Build** (`xai-org/grok-build`) | CLI 为 D（仅通用 MCP）；官方 `computer_use` 属闭源 Grok Desktop/daemon 托管的 stdio MCP helper（近似 B，但宿主不是 CLI） | 不在 CLI 仓内。由 Grok Desktop 的 daemon 管理闭源 helper，仓内 `_meta` 测试证据全为 `com.apple.TextEdit` bundle ID | 同上，闭源 daemon 托管，仓内无可核实 Windows 执行实现 | **CLI 无内置 GUI 工具**（三端均无）。官方闭源 helper 是否支持 Linux **无任何开源证据** | **无任何证据** | 通用 MCP（stdio/HTTP/OAuth），经内置 `search_tool`/`use_tool` 调用。官方插件市场 37 个插件只有浏览器类（`chrome-devtools`、`browser-use`、`skyvern` 等），无桌面插件 | 按 `MCPTool(computer_use__*)` 规则匹配；`use_tool` 会解包真实目标工具名鉴权；`auto` 模式非白名单 MCP 转询问。**坑**：`PreToolUse` hook 崩溃/超时 **fail-open**；**Plan 模式只拦文件编辑，不拦 MCP/Bash**；宿主退出即停 helper 释放 remote-control lease |
| **本项目当前状态** (`claude-code-best/claude-code`) | A 形态名义（内置 MCP 管线 + `wrapper.tsx` 绑定），底层为 X11 CLI 拼装原型 | 走 `@ant` Swift/原生（无 `.node` 时 JXA 回退） | 走跨平台执行器 + Win32 窗口绑定/UIA/PowerShell | **仅有未实测的原型**（`xdotool`/`scrot`/`xrandr`/`xclip`），存在 P0 授权绕过与多处假成功 | **无**（无 `grim`/`ydotool`/portal 代码分支） | 本仓库自带，无需外接 | `CHICAGO_MCP` 编译开启后默认 `enabled: true` 且工具进入 `allowedTools` 免常规确认；但 Linux 门控被 `screenshotFiltering === 'none'` 整体跳过（详见第 4 节） |

### 2.2 关键平台证据索引（便于复核）

- **Codex（`openai/codex`，路径相对 `codex-rs/`）**：
  - 配置：`config/src/computer_use.rs` 的 `ComputerUseConfigToml { default_app_access, macos, windows }` 带 `#[schemars(deny_unknown_fields)]`，`macos.bundle_ids`、`windows.aumids`、`windows.exes`（按 `publisher_name`/`product_name`/`binary_name` 签名身份）；无 `linux` 字段。协议镜像 `app-server-protocol/src/protocol/v2/computer_use_config.rs`。
  - Core 不执行桌面操作：`core/src/config/mod.rs` 直接 `computer_use: _` 丢弃；requirements 仅经 `app-server` 的 `config_processor.rs` 映射给宿主读取。`features/src/lib.rs` 的 `Feature::ComputerUse`（默认 true）注释写明是 requirements-only gate，在 core 中无执行引用。
  - Linux 静默忽略为反面教材：Linux CLI 开启配置不报错也无工具；官方兼容性文档 `https://learn.chatgpt.com/docs/linux/linux-app#compatibility-and-limitations` 说明 Linux 后续版本支持（issues #68349、#42846、#71516）。
  - REPL 与执行：`@oai/cua-repl` 插件启动配置 `enabled_tools: ["js","js_reset","turn_ended"]`、env `CUA_REPL_ENABLED_SURFACES="browser,computer"`；JS 中 `import("@oai/cua/tinyskyAlt")` 调 `cua.getApp(...)`、`app.getAXState(...)`、`app.getScreenshot()`、`app.click(...)`、`app.pressKey(...)`。
  - 安全：`_meta["openai/confirmation_policies"]`（`core/src/mcp_tool_call.rs`），`core/src/session/mcp.rs` 中 `codex_sensitive_action` / `codex_requires_user_input` 逻辑；物理 Esc 返回 `"Computer Use was stopped by the user with the physical Escape key."` 并要求本轮停止调用（issue #60301）；`plugin/src/bundled_hooks.rs` 在 `Stop`/`Interrupt`/`SubagentStop` 调 `turn_ended`。MCP RPC 直连见 `core/src/tools/handlers/mcp.rs`；审批默认看 `ToolAnnotations` 的 `destructive_hint`/`open_world_hint`（`mcp_tool_call.rs`）；`codex-mcp/src/sandbox_metadata.rs` 可向声明 `codex/sandbox-state` 的 MCP 透传沙箱状态。

- **Kimi Code（`MoonshotAI/kimi-code`）**：
  - 新仓为 TypeScript/pnpm monorepo（Node ≥ 24），`fork: false` 重写而非旧 Python `kimi-cli` 的 fork；旧 `kimi-cli` 已归档且只有 Shell/文件/Web/Todo/Plan 等工具，无 GUI 工具。
  - 工具契约在 `packages/agent-core-v2`（下文 `A/`）：`A/tool/toolContract.ts`，基础 6 工具在 `A/app/composition/builtinTools.ts`，能力入口 `A/app/capability/entries/kimiCu.ts`（`:292` `if (ctx.platform !== 'darwin') return { code: 'macos' }`、`:516` 抛 `kimi-cu is only supported on macOS`、`:640`/`:744` 限 Win `x64`），`marketplace.ts:103-111` 按市场 `platforms` 数组在 Linux 隐藏插件。
  - 插件包实测：macOS `kimi-cu` v0.7.15 官方 zip 内 `bin/kimi-cu-mcp` 拉起 `KimiCU.app/Contents/MacOS/kimi-cu mcp --surface codeact`（launchd `ai.kimi.cu.service`）；Windows `kimi-cu-win` v0.3.20 拉起自带 `node-repl.exe` 连接 `kimi-cu.exe`。坐标 `x/y` 使用截图坐标，后端处理 Retina/DPI，元素 `index` 绑定 `snapshot_id`（插件 `skills/kimi-cu/SKILL.md`）。
  - 浏览器工具：`A/app/capability/entries/kimiWebbridge.ts`（Linux daemon `127.0.0.1:10086` + 浏览器扩展 CDP）仅控网页；`mcp__desktop_browser__run` 仅属 Electron 桌面 App。API 协议层 `packages/core/src/llm/builtin/provider/kimi/protocol.ts` 与 `anthropic/lower.ts` 无 `computer_*` 原生工具透传。

- **DeepSeek Harness（`deepseek-ai/deepseek-harness`）**：
  - `packages/computer-use/`：`dsh-computer-use`（`ctx.computerUse` 独占槽）、`dsh-cua`（App/Window 与 `ctx.cuaAccess`）、`dsh-tool-cua`（`cua_run_code`）、`dsh-cua-macos`、`dsh-cua-windows`、`dsh-cua-mcp`（stdio MCP）。
  - Linux 拒绝：`packages/bundle/web-app/cua.patch.yml`、`packages/computer-use/cua-windows/src/windows-host.ts:23`（`Windows Computer Use requires native Windows or WSL; ordinary Linux is unsupported`）。
  - 官方实验桥：`packages/experimental/computer-use-cua-driver-mcp`（stdio 拉起 `cua-driver mcp`，工具前缀 `mcp__cua-driver-mcp__`）与 `packages/experimental/computer-use-cua-driver-native`（依赖 `@trycua/cua-driver` UniFFI；其 `optionalDependencies` 含 `@trycua/cua-driver-linux-x64-gnu` 和 `linux-arm64-gnu`，均为 **glibc/gnu** 预编译包）。
  - 第三方 Linux 插件观察：
    - `mutucun/dsh-Linux-Computer-Use`（npm `dsh-linux-computer-use`，调研时 2★）：自动在 niri/Sway/Hyprland、GNOME/KDE Portal、通用 Wayland、X11 间选路；用 `grim`/wlroots、ImageMagick `import`、ScreenCast+PipeWire+GStreamer、`xdotool`、`wtype`/libei、`python-gobject` AT-SPI；**挂进官方 `dsh-cua` 对象模型复用 `ctx.userQuestions` 授权**，默认 `readOnly: true`、写前要求新鲜截图 + 单次有效 `snapshotId`；README 自承 Portal 真实授权弹窗仍需人工验收。
    - `sorchk/dsh-linux-desktop-use`（调研时 2★）：仅 X11/XTEST，`scrot`/`ffmpeg` + `xdotool`/`wmctrl` + `lib/atspi.py`，自调 `ctx.approval.request`（只认 `'allowed-once'`）。
  - MCP 审批默认不弹：`packages/core/tools/src/pipeline.ts`（`tools/pre-execute` 默认 `{kind:'allow'}`），需策略监听返回 `ask` 才调 `ctx.approval.request`。

- **Grok Build（`xai-org/grok-build`）**：
  - Rust 工程：内置工具表 `crates/codegen/xai-grok-tools/src/registry/types.rs`（`ToolRegistryBuilder`），`ToolKind`（`types/tool.rs`）无 computer/browser 枚举。仓内三个“computer”命名均非 GUI：`xai-grok-tools/src/computer/` 是文件/终端执行后端 `AsyncFileSystem`；`grok-computer` 预设（`xai-grok-agent/src/config.rs`）只有 bash/文件工具；`xai-computer-hub-*` 是工具路由 Hub 与 MCP 桥。
  - 零原生 GUI 后端：全仓含 `Cargo.lock` 搜 `xdotool`/`pyautogui`/`enigo`/`grim`/`scrot` 均为 0；`wayland-client`/`x11rb` 仅由剪贴板库 `arboard`/`wl-clipboard-rs` 引入。
  - 闭源 helper 痕迹：`crates/codegen/xai-grok-workspace/src/mcp.rs`（Grok Desktop 退出时停止 helper、`remote-control lease`、`_meta` 带 `app_name`/`bundle_id`）、工具名测试值 `computer_use__computer_click`、`computer_check_permissions`；指向 daemon `computer_use.rs` 的文件不在开源仓中，无法核实 Linux 后端。在线 `docs.x.ai` 在调研网络下 TLS 被重置，已核对随包 `guide/` 用户指南，无 computer-use 章节。
  - 权限与沙箱：`guide/22-permissions-and-safety.md`（模式与链，`PreToolUse` hook 崩溃 fail-open，`disable_bypass_permissions_mode`）；`guide/19-plan-mode.md`（Plan 只拦文件编辑，MCP/Bash 仍执行）；`xai-grok-tools/src/permission_access.rs`（`use_tool` 解包真实目标工具名鉴权）；`xai-grok-sandbox/src/runtime_sockets.rs`（bwrap 屏蔽会话 D-Bus socket，会顺带阻断沙箱内 Portal GUI 自动化）；`permission/hub_gate.rs`（远调 workspace 工具审批 `Off` 的 pre-release stopgap，属反面警示）。

### 2.3 横向结论：为什么四家都没把 Linux 做好？

对比可见，macOS 与 Windows 上有**统一、稳定的系统级身份与权限原语**，而 Linux 有两个结构性难题：

1. **应用身份没有统一标准**：macOS 有 `CFBundleIdentifier`，Windows 有 AUMID / 包签名 publisher。Linux 的 `.desktop` ID（如 `firefox`）、`StartupWMClass`（如 `firefox` 与 `Firefox` 变体）、`/proc/<pid>/exe` 路径（如 `/usr/lib/firefox/firefox`）、Flatpak ID（如 `org.mozilla.firefox`）、Snap 包装脚本之间经常不一致。本仓库在 #98 里被 CodeRabbit 指出的“`listInstalled` 与 `getFrontmost` ID 口径不一致”正是这一难题的直接体现。
2. **Wayland 安全模型刻意禁止无授权全局截屏与全局输入注入**：不能简单照搬 `xdotool` + `scrot`。必须通过合成器原生协议或 XDG Desktop Portal（ScreenCast + PipeWire 取图，RemoteDesktop/libei 或 `Notify*` 注入），并处理各合成器（GNOME/Mutter、KDE/KWin、Sway/wlroots、niri、Hyprland）能力不一致的问题。
3. **因此主流厂商选择了“能闭源原生就绑 Desktop 守护进程，不能做就退通用 MCP”**：Codex 和 Kimi 甚至在 Linux 上把官方能力藏起来。对我们来说，**接入成熟的开源 Linux 驱动（`cua-driver`）比自己从零写全 Wayland 各合成器适配更现实**；同时 Linux 的应用身份映射和权限门控必须由宿主自己补齐，这正是本方案的核心投入点。

---

## 3. 已支持 Linux 的开源实现与 Node/Bun 技术可行性核查

### 3.1 `trycua/cua` 的 `cua-driver`（重点参考对象）

仓库：`https://github.com/trycua/cua`（MIT，Rust 核心 `libs/cua-driver`）。

- **Linux 实现栈**（`libs/cua-driver/rust/crates/platform-linux`）：
  - **X11**：`x11rb` MIT-SHM 截图（fallback `XGetImage` / `import`），输入走 XTEST / XInput2（含 MPX）及可选 `/dev/uinput`。
  - **Wayland 截图**：原生 `wayland-client` 协议（`ext-image-copy-capture-v1`、`wlr-screencopy`）、GNOME Shell 窗口截图/WinRects 助手、KWin `ScreenShot2`，以及 XDG Portal ScreenCast + PipeWire 视频流；支持 `restore_token` 持久化授权减少重复弹窗。
  - **Wayland 输入**：`ashpd`（`zbus`）RemoteDesktop `ConnectToEIS` + 纯 Rust `reis`（libei）注入；wlroots 合成器也有对应协议路径；另有虚拟键盘 keymap 处理 Unicode 字符及可选 `evdev`/uinput 兜底。
  - **无障碍（AT-SPI）**：纯 Rust `atspi` + `zbus` 直接走 D-Bus（不依赖 Python/pyatspi），优先元素级后台动作（`element_token`），像素级前台点击兜底。
- **平台支持真相（重要，不要过度承诺）**：
  - 官方矩阵（`docs/content/docs/cua-driver/concepts/platform-support.mdx`）将 **X11 标为 Supported**，**Wayland 为有限/分桌面支持**：Sway、niri（≥25.08）、GNOME 46+ 相对较好（GNOME 的窗口矩形/后台窗口能力需要配合其 WinRects Shell 扩展助手）；KWin、Hyprland 的部分路径仍标 Experimental；其余环境可能退回 XWayland。
  - `action-support.md` 注明：GNOME 需要 WinRects 助手并重启 Shell 才能提供完整窗口矩形；KWin 原始键鼠绑定到焦点窗口；niri 没有 libei 后台输入，后台原始输入不可用时驱动会拒绝；Sway 遮挡窗口的后台输入会被拒绝。
  - **对本方案的直接启示**：Wayland 下“全局后台随意点击任意窗口”在任何主流驱动里都不成立。必须区分**前台窗口输入**与**AT-SPI 语义后台操作**，做不到时精确报错，不能乱发全局事件。
- **坐标与缩放契约（非常值得对齐）**：
  - 截图默认缩到长边 ≤ 1568 且 ≤ 1.15MP（桌面默认长边约 1366），支持 PNG（默认）或 `--image-format jpeg`。
  - 返回里区分屏幕坐标 `frame` 与图像坐标 `screenshot_frame` / `frame_scale`，内部回算屏幕坐标；支持调用方传 `coordinate_space: { width, height }` 告诉驱动“我宿主把图二次缩放成了这个尺寸”，驱动把模型在该图上的像素坐标精确映射回原图/屏幕坐标（见 `cua-driver-core/src/coordinate_space.rs`）。
  - 通过 `capture_id` 绑定某一次具体截图，防止拿过期画面坐标乱点。
- **权限模式陷阱（必须改默认值）**：
  - `cua-driver` 默认权限模式 `standard` **允许对所有应用发送输入**！`unrestricted`（需 `--dangerously-bypass-approvals`）更危险。
  - 宿主桥接时**必须强制设为 `bounded`**，传入 capability manifest（支持 YAML / Rego 规则，按工具、应用、时限约束）和 approve 环境变量，默认拒绝未列明动作，且这些环境变量由宿主注入、模型无法篡改。
  - 驱动自带 polkit/pinentry 密码窗口和锁屏拦截；但其文档明确指出 **GNOME 内置系统密码弹窗存在检测盲区**，需要宿主侧再做一层前台窗口/AT-SPI 弹窗识别兜底（见 M2.4）。
- **接入方式**：
  - 官方推荐给编码 Agent 的方式是独立二进制 `cua-driver mcp`（stdio MCP）。官方文档示例直接 `claude mcp add cua-driver -- cua-driver mcp`。
  - **本方案不直接把这个 MCP 暴露给模型**（原因见 5.2），而是在宿主内部作为私有传输层调用。
  - **不要再用旧的 Python `computer-server`**（PyPI `cua-computer-server`，源码已从 main 移除）：其 Linux 无障碍实现曾返回写死的 `1920x1080` 假树，且基于 `pynput`（X11），仅旧 VNC 模式有工具白名单。

### 3.2 Anthropic 官方参考实现（沙箱 / Xvfb 模式参考）

仓库：`anthropics/anthropic-quickstarts`（`computer-use-demo/` 与 `computer-toolset/typescript/vnc-computer.ts`）。

- **Xvfb 容器模式（适合高风险任务隔离与 CI 自动化测试）**：
  - 环境：Ubuntu 22.04 容器，apt 安装 `xvfb xterm xdotool scrot imagemagick mutter x11vnc tint2`（另加 noVNC/websockify 供人观看），非 root 用户。
  - 显示：默认 `1024x768`（`DISPLAY_NUM=1`，`Xvfb -screen 0 WxHx24 -dpi 96`）+ mutter + tint2 + x11vnc。
  - 执行：不走 pyautogui，直接 `xdotool`（`type` 按约 50 字符分块），截图优先 `gnome-screenshot -f`、回退 `scrot -p`，`convert` 缩放；动作后固定 sleep（demo 用 2s，生产实现应改为按窗口状态/画面稳定轮询或更短的 settle 时间，避免每个动作都盲等 2s）。
  - 坐标：从预设分辨率（1024×768、1280×800、1366×768 等，与原屏宽高比差 < 0.02）选一个目标分辨率告诉模型，坐标乘 `原宽/缩后宽` 映射回物理屏。
- **纯 TS 远程桌面客户端参考**：`computer-toolset/typescript/vnc-computer.ts` 用 `node:net` 实现 RFB 协议 + `pngjs` 解码，不拼 shell，限制分辨率（>1920×1200 拒绝）。这证明在 TS 中直接对接容器 VNC/RFB 是轻量可行的，可作为沙箱模式下零外部执行器依赖的可选客户端。
- **反面教材（严禁照抄）**：demo 的 `run.py` 把 `key` 的 `text` 用 shell 字符串拼进命令执行，存在 shell 注入；其 `scale_coordinates` 越界校验误用原屏宽高而不是缩放后的模型图宽高。本方案所有外部命令一律走 argv 数组、禁用 shell。

### 3.3 其他开源项目的局部经验与避坑

- **`bytedance/UI-TARS-desktop`**：本地 operator（`packages/ui-tars/operators/nut-js`）用 `@computer-use/nut-js` + `jimp`，仅 X11、无权限门控、横向滚动未实现、非 ASCII 不走剪贴板；`actionParser.ts` 在同一对象里混放 0..1 归一化 `start_box` 和物理像素 `start_coords` 两套坐标。**不借鉴其坐标结构，也不使用其依赖的 nut-js 包。**
- **`simular-ai/Agent-S`**：`gui_agents/s1/aci/LinuxOSACI.py` 用 `pyatspi` 过滤 `visible && showing` 节点并取 `getExtents(XY_SCREEN)`（屏幕绝对坐标 bounds），非 ASCII 文本用 `pyperclip` 复制再粘贴——这两点证明 **AT-SPI 屏幕绝对 bounds + 剪贴板中文输入** 在 Linux 非常有效。但其输入用 pyautogui（走 XTEST，打不到 Wayland 原生窗口），AT-SPI 依赖系统 Python（venv/conda 会找不到 `pyatspi`）且只支持单屏；画框坐标与点击质心用了不同缩放源容易漂移；确认弹窗用 `os.system` 拼接 `zenity --text="..."` 可被 `$()`/反引号注入绕过确认（**安全反例**）。
- **`xlang-ai/OSWorld`**：guest server（`desktop_env/server/main.py`）在 VM 内用 `pyautogui`/`pyxcursor`/`pyatspi`（限深 50）+ `wmctrl` 激活窗口，执行后 sleep 截图；VM 安装 `wmctrl xdotool xclip python3-pyatspi at-spi2-core`。最值得借鉴的是 **`RELEASE_ALL_INPUT`：每次执行前/异常后主动释放所有鼠标按键并通过 keymap 查询释放所有处于按下状态的键**，彻底杜绝卡修饰键/卡鼠标键。其反例是部分实现中 `hold_key` 只按不放。

### 3.4 Node / Bun 双运行时技术选型核查（已解包 npm 包验证）

本仓库发布产物有 `dist/cli-node.js`（`ccb` 命令，Node 运行）和 `dist/cli-bun.js`（`ccb-bun` 命令，Bun 运行）两个入口（`package.json` `bin` 字段）。而当前 `platforms/linux.ts` 直接调用全局 `Bun.spawnSync`/`Bun.spawn`/`Bun.file`，实测在 Node 24 下抛 `ReferenceError: Bun is not defined`，截图静默返回空 base64。**修复后 Linux 路径必须两个运行时都能跑。**

| 技术 / 包 | Linux 支持真相 | Node 与 Bun 双运行时 | 本方案结论 |
|---|---|---|---|
| **`sharp`** | 自带 x64/arm64（含 musl）libvips 预编译 | 官方同时支持 Node 和 Bun | **采用**：解码截图、读取真实宽高、按目标尺寸缩放、JPEG 编码。通过项目现成的 `getImageProcessor()` 加载 |
| **`node:child_process` / `execa`** | 纯 JS / 标准库，无原生 ABI 问题 | 两者均原生支持（`execa` ^9.6.1 已是项目依赖） | **采用**：替代全部 `Bun.spawn*`。二进制 stdout 用 `spawn` 收集 `Buffer` |
| **`nut.js` / `libnut`**（`@nut-tree/nut-js`、`nut.js`、`libnut`） | 多数包 registry 已 404；`@computer-use/nut-js` 停在 2025-01 且仅 X11，其 `libnut-linux` 标 arm64 实际装的是 **x86-64** `.node` | 原生 addon 维护断裂 | **排除**，不得引入 |
| **`screenshot-desktop`** | Linux 只用 `xrandr` + `import`/`scrot`，不支持 Wayland | 纯 JS 可跑 | 不作为主后端，截图直接自己封装更可控 |
| **`robotjs`**（`robotjs@0.9.1` 等） | 仅 X11，同步阻塞事件循环 | 有 glibc N-API prebuild（无 musl），编译需 X11 头文件 | **不采用** |
| **纯 JS `x11` 包（X11 协议 + XTEST over socket）** | 仅 X11 / XWayland（社区已有带 `test:bun` 的实现与参考项目） | 纯 JS 可跑 | 可作为后续减少 `xdotool` 子进程开销的优化备选；首期优先 argv 调用 CLI（简单可控、易审计） |
| **纯 TS XDG Portal `Notify*` 输入**（`dbus-next` 或纯 TS D-Bus 客户端，参考 `wayland-input`、`@intentic/desktop-automation`） | 支持 GNOME 41+ / KDE 6.1+；走 Portal 授权会话，输入投递到已共享/焦点范围；不支持 wlroots 无 Portal 环境；与 libei EIS 互斥（连 EIS 后须停用 `Notify*`） | 纯 TS 可跑（注意 `dbus-next` 需确保纯 JS 路径不触发原生 `usocket`） | 可作为无 `cua-driver` 时的受限补充；**首期不作为主线**，Wayland 优先走 `cua-driver` |
| **纯 JS 调 libei EIS（`ConnectToEIS`）** | **不可行**：D-Bus 通过 `SCM_RIGHTS` 返回文件描述符 FD，Node `net.Socket` 会丢弃 FD，`dbus-next` 需原生 `usocket` 才能收 FD，`dbus-native` 不支持 | 纯 JS 无法可靠完成 | **不在宿主内自研 libei**；需要 libei 就交给 `cua-driver` 等原生驱动进程 |
| **纯 TS 读 AT-SPI（D-Bus）** | 跨 X11/Wayland 可读应用无障碍树；系统需运行 `at-spi2-core` 并开启辅助功能（Electron 常需 `--force-renderer-accessibility`） | 纯 TS D-Bus 可行 | 首期优先复用 `cua-driver` 内置 AT-SPI；后续纯 TS 直连时注意**先读 `AT_SPI_BUS_ADDRESS` 环境变量，再调 `org.a11y.Bus.GetAddress`**（顺序反了会连到没有应用注册的总线导致超时） |

---

## 4. 本仓库现状根因与差距映射

### 4.1 真实调用链（避免再改到旁路死代码）

```text
模型工具调用 mcp__computer-use__*
  └─ src/services/mcp/client.ts（识别保留名 computer-use，连 in-process ListTools；
       给工具 spread getComputerUseMCPToolOverrides(toolName) 覆盖 .call()）
       └─ src/utils/computerUse/wrapper.tsx（.call() -> bindSessionContext.dispatch）
            └─ packages/@ant/computer-use-mcp/src/mcpServer.ts（bindSessionContext：锁检查、构造 overrides）
                 └─ packages/@ant/computer-use-mcp/src/toolCalls.ts（handleToolCall：kill switch / TCC / 锁 / dispatchAction）
                      └─ src/utils/computerUse/hostAdapter.ts（getComputerUseHostAdapter().executor）
                           └─ src/utils/computerUse/executor.ts（createCliExecutor）
                                ├─ darwin：@ant/computer-use-input + @ant/computer-use-swift 原生路径
                                └─ linux / win32：src/utils/computerUse/executorCrossPlatform.ts
                                      └─ src/utils/computerUse/platforms/index.ts（loadPlatform）
                                           └─ src/utils/computerUse/platforms/linux.ts  ← Linux 真实生效的代码
```

旁路事实：

- `packages/@ant/computer-use-input/src/backends/linux.ts` 和 `packages/@ant/computer-use-swift/src/backends/linux.ts` **不会被上述 CLI 流程执行**。它们来自已合并的 [PR #98](https://github.com/claude-code-best/claude-code/pull/98)，[PR #137](https://github.com/claude-code-best/claude-code/pull/137) 把 Linux 执行移到了 `platforms/`，随后 [PR #145](https://github.com/claude-code-best/claude-code/pull/145) 又把 `@ant` 包的 linux loader 加回来，造成两套并存。
- `src/entrypoints/cli.tsx` 的 `--computer-use-mcp` 独立 stdio 子进程模式调用 `runComputerUseMcpServer`（`src/utils/computerUse/mcpServer.ts`），创建 server 时没有传 session `context`，所以 `ListTools` 返回 24 个工具，但 `CallTool` 全部落入 `packages/@ant/computer-use-mcp/src/mcpServer.ts` 的未绑定 stub，恒返回 `"This computer-use server instance is not wired to a session..."`。同时 `computer-use` 是保留 MCP 名（`main.tsx` 禁止用户手动配置同名 server）。

### 4.2 根因清单（比单个 bug 更重要的是结构性原因）

| 编号 | 根因 | 代码证据（本地路径） | 直接后果 |
|---|---|---|---|
| R1 | **`screenshotFiltering` 字段被错误复用为“跳过输入安全门控”开关** | `packages/@ant/computer-use-mcp/src/toolCalls.ts:475-477`（`runInputActionGates` 早退）、`:611-613`（`runHitTestGate` 早退）；`src/utils/computerUse/common.ts:54-63` 在 Linux 把 `screenshotFiltering` 设为 `'none'` | 非 macOS 且截图不过滤时，应用白名单、权限 `tier`（浏览器只读、终端禁键盘）和输入链路的 `clipboardGuard` 全部跳过。工具又在 `allowedTools` 里免常规确认。**实测 `allowedApps: []`（用户拒绝授权）下 `left_click`/`type`/`key` 均真实调用执行器并返回成功**；只授予只读 Firefox 时 `type` 也执行。CodeRabbit 在 #137 已指出该 Critical 未修 |
| R2 | **非空白名单与平台权限门控缺失** | `toolCalls.ts:2097-2103`（`allowedApps.length === 0` 只检查 `screenshot`）、`dispatchAction`（`toolCalls.ts:4041` 起）无统一非空检查；`handleClickElement`/`handleTypeIntoElement`（`:3315-3375`）连 `overrides` 参数都没接收、无任何门控 | 未授权任何应用也能调用全部输入工具；Windows 绑定窗口类工具同样存在绕过审批/快捷键黑名单的问题（CodeRabbit 在 #137 也报过） |
| R3 | **平台类型与快捷键黑名单写错平台** | `packages/@ant/computer-use-mcp/src/executor.ts:50-54` `ComputerExecutorCapabilities.platform` 类型仅 `'darwin'\|'win32'`；`common.ts` 用 `as any` 绕过；`keyBlocklist.ts:124-129` 非 darwin 用 `BLOCKED_WIN32` | Linux 运行时被当成 Windows 检查快捷键：实测 `isSystemKeyCombo('meta+q', 'linux')` 为 `false`（`super+q` 漏拦判断与 Linux 实际键位不符），Linux 锁屏/切换桌面等组合没有专门策略；类型靠 `as any` 掩盖 |
| R4 | **`InputPlatform` 抽象太薄 + 跨平台执行器内联 Win32 实现** | `src/utils/computerUse/platforms/types.ts:59-83` 无 `mouseButton`/`mouseDown`/`mouseUp`，`click` 无 `modifiers`；`executorCrossPlatform.ts:389-455` 只写 Win32 分支；`:363-387` 忽略 `_modifiers`；`:501-509` 忽略 `_x,_y`；`:315-317` 忽略 `viaClipboard`；`:524-529` `appUnderPoint` 恒 `null` | Linux `left_mouse_down`/`left_mouse_up` 是空操作却返回成功并改 `mouseButtonHeld` 标志；`left_click_drag` 只移动光标不按键；修饰键点击失效；`scroll` 在当前光标处滚而不是传入坐标；多行 `viaClipboard` 名义走剪贴板实际逐行回车（终端/聊天里提前提交） |
| R5 | **图像预缩放契约被跨平台执行器破坏** | `packages/@ant/computer-use-mcp/src/imageResize.ts:21-30`（API 目标 ≤1568px 且 ≤1568 tokens）；`executor.ts:468-492` macOS 做了 `computeTargetDims` 预缩放；`executorCrossPlatform.ts:167-193`、`:254-292` 直接返回原图宽高；`wrapper.tsx:296-319` 不缩放；`scaleCoord` 在 `toolCalls.ts:275-284` 用 `displayWidth/width` 换算 | 1920×1080、2560×1440 等常见分辨率超过 API 转码阈值，服务端把图缩小给模型看，但宿主记录的 `width/height` 仍是原图尺寸，比例算成 `1920/1920 = 1`，**模型坐标映射到屏幕时系统性偏向左上角**；`zoom` 区域也跟着偏。另外像素级校验 `pixelValidation` 因 `hostAdapter.ts:115` `cropRawPatch: () => null`（sharp 是异步而契约要求同步）实际被跳过 |
| R6 | **底层 shell 封装吞错、固定 `/tmp` 文件名、污染运行时** | `platforms/linux.ts:31-50`（`run`/`runAsync` 不检查 `exitCode`/`stderr`）、`:223-277`（固定 `/tmp/cu-screenshot-tmp.png` 等路径，失败读旧文件或返回空 `base64`）、`toolCalls.ts:2118-2215`（默认 `autoTargetDisplay` 路径只 warn，空 base64 仍作为 image block 返回）；`executorCrossPlatform.ts:319-355` 剪贴板忽略 code 且读时 `.trim()` | 缺工具、无 `DISPLAY`、Wayland 下 `scrot` 失败时静默返回空图或**上一次成功截图的旧画面**，模型基于假画面盲点；`Node` 入口直接 `Bun is not defined` |
| R7 | **Linux 应用身份、窗口命中与提示词列表全部 macOS 化** | `platforms/linux.ts:407-491`（`listInstalled` 的 `id` 用 `.desktop` 名、`path` 用 Exec 路径；`getFrontmostApp` 的 `id` 用 exe 路径）；`executorCrossPlatform.ts:524-529`（`appUnderPoint` null）；`src/utils/computerUse/appNames.ts:33-36,112-121`（只认 `/Applications/`）；`sentinelApps.ts`（只有 macOS bundle ID） | CodeRabbit 在 #98 指出的 ID 不一致未修；一旦补回前台门控会因 ID 不同误拒全部操作。实测 `filterAppsForDescription` 对 Linux 应用返回 `[]`，`request_access` 描述里没有可用应用列表；`sentinelApps` 对 Linux 终端/文件管理器/系统设置没有警示 |
| R8 | **打开应用、应用枚举性能与 `.desktop` 支持残缺** | `platforms/linux.ts:407-464`（每次循环 spawn `cat` 读文件、只扫 3 个目录、`find -maxdepth`；`open` 有 `gtk-launch` 时不管 exitCode 直接 return，fallback `xdg-open <裸ID>`） | 扫 200 个 `.desktop` 同步阻塞 spawn 200 次 `cat`；Flatpak/Snap 应用漏扫；`open_application` 不先把已运行窗口带到前台（与工具描述 "Bring an application to the front" 不符），无 `gtk-launch` 时 `xdg-open firefox` 当路径/URL 处理失败 |
| R9 | **生命周期清理不完整 + 宿主剪贴板暂存未接线 + 用户开关缺失** | `wrapper.tsx` 未提供 `getClipboardStash`/`onClipboardStashChanged`（接口在 `packages/@ant/computer-use-mcp/src/types.ts:333-335`），`src/state/AppStateStore.ts:266` `computerUseMcpState` 无 `clipboardStash` 字段；`cleanup.ts:30-86` 只处理 macOS unhide 和文件锁；`gates.ts` 读 GrowthBook 覆盖但 `src/services/analytics/growthbook.ts:173,212` 的 env/config 覆盖**仅限 `USER_TYPE === 'ant'`** | 点击分级应用时剪贴板被清空但暂存值无处保存、无法恢复；turn 结束/中断不释放已按住的键或鼠标按钮；外部普通用户没有任何环境变量或设置项能可靠关闭 Computer Use（编译进 `CHICAGO_MCP` 后连 `FEATURE_CHICAGO_MCP=0` 都关不掉） |
| R10 | **计划模式（Plan Mode）与工具元数据未约束 CU** | 工具在 `main.tsx` 被 push 到 `allowedTools`；`toolCalls.ts` 不检查当前权限模式；`tools.ts` 工具字面量未带 `annotations` | 与 Grok Build 的 Plan 模式漏洞同型：用户以为处于只规划不改状态的模式，模型调用 `left_click`/`type` 却会实际改变桌面状态。缺乏 `readOnlyHint`/`destructiveHint` 元数据也让任何未走 wrapper 的路径无法按注解正确审批 |

### 4.3 工程环境前置事实

- `package.json` `engines` 要求 `bun >= 1.3.0`（当前审计容器为 Bun 1.2.14，实施前需升级并执行 `bun install`）。
- 实际可用的检查/测试脚本以 `package.json` 为准：`bun run typecheck`（`tsc --noEmit`）、`bun run lint`（`biome lint .`）、`bun test`、`bun test <路径>`、`bun run build`、`bun run build:vite`。AGENTS.md 提到的 `bun run test:all` 在当前 `package.json` 中并不存在，执行验证时不要引用它（M4 顺手修正文档）。

---

## 5. 目标架构与技术路线决策

### 5.1 核心设计原则

1. **宿主权限编排不外包**：模型只看到 `mcp__computer-use__*` 细粒度工具；应用授权（`request_access` + Ink 弹窗）、`tier`、锁、审批策略、`computer_batch` 逐动作检查都由宿主 `toolCalls.ts` 决定。底层驱动的权限只做第二道防线，不替代宿主授权。
2. **门控逻辑与截图过滤能力解耦**：`screenshotFiltering` 只决定截图描述里怎么说（是否过滤了非授权应用），绝不决定输入权限是否检查。是否跳过前台/命中检查只看“输入是否定向到已绑定隔离窗口（Windows HWND-bound）”。
3. **双运行时零 `Bun.*` 硬依赖**：`src/utils/computerUse/` 下跨平台及 Linux 执行代码只使用 Node 标准 API（`node:child_process`、`node:fs/promises` 等）和纯 JS 库（`execa`、`sharp`），保证 `ccb`（Node）与 `ccb-bun`（Bun）一致可用。
4. **单一 Frame 帧坐标契约**：每张截图生成唯一的 `FrameContext`（记录显示区域屏幕坐标 `originX/originY`、逻辑宽高 `displayWidth/displayHeight`、实际编码像素宽高 `imageWidth/imageHeight`、时间戳、后端帧句柄）。模型看到的像素尺寸必须等于宿主记录尺寸（用 `targetImageSize` 预缩放），后端坐标回算只在 executor 边界做一次。
5. **Linux 应用身份四处统一**：`.desktop` ID（无桌面文件但有窗口的用稳定 `exe:<realpath>` ID）作为唯一 `bundleId`，在 `listInstalledApps`、`getFrontmostApp`、`appUnderPoint`、`openApp` 四个接口返回完全一致。
6. **能力诚实、失败显式**：缺依赖、无权限、Wayland 合成器不支持、驱动不支持后台投递时，返回带原因和可操作指引的错误（或预检后明确报 `environment_not_ready`）；绝不返回空图片、旧截图或空操作后的“Clicked./Dragged.”假成功。也不学 Codex CLI 那样在配置开启时静默吞掉。
7. **语义（无障碍）优先，像素坐标兜底**：能用 AT-SPI 定位元素并设值/触发动作时，避免移动真实光标和易错的像素点击；必须像素点击时先过前台与命中测试、校验帧新鲜度。
8. **纵深防御敏感窗口与密钥**：对 polkit/pinentry/系统锁屏/系统鉴权弹窗拒绝自动输入并提示用户亲手操作；所有外部子进程使用**环境变量白名单**（剔除 `ANTHROPIC_API_KEY`、`OPENAI_API_KEY` 等密钥）和 argv 参数数组（禁 shell）。

### 5.2 三条候选路线对比与最终选择

| 路线 | 做法 | 优点 | 缺点 / 风险 | 结论 |
|---|---|---|---|---|
| **路线 A：纯 TS 自研全部 Linux 后端（X11 + Wayland）** | 在 `platforms/linux.ts` 内用 `child_process`/`sharp` + 纯 TS D-Bus Portal `Notify*` + AT-SPI | 零大二进制依赖、部署简单、完全可控 | Wayland 的 libei EIS（`ConnectToEIS`）涉及 `SCM_RIGHTS` FD 传递，纯 JS D-Bus 收不到 FD，做不了完整后台/合成器级输入；只能局限在 `Notify*` 焦点范围，且各合成器窗口矩形、多屏缩放、焦点规则都要自己实现 | **不作为 Wayland 主路线**；只取其 **X11 部分**作为内置 `local-x11` 后端 |
| **路线 B：把第三方 Computer Use MCP（如 `cua-driver mcp`）直接配置给模型调用** | 用户或初始化脚本执行类似 `claude mcp add cua-driver -- cua-driver mcp` | 接入最快、无需写驱动适配层 | 工具变成 `mcp__cua-driver-mcp__*`，**完全绕过 `wrapper.tsx`、`request_access`、`ComputerUseApproval`、`tier` 和 CU 文件锁**；`cua-driver` 默认 `standard` 模式允许所有应用输入；权限只能靠通用 MCP 审批（且本项目 MCP `tools/pre-execute`/审批链对 MCP 的默认策略还需逐一核对），与应用级粒度不匹配 | **不采用直接透传方式**，也不作为面向普通用户的默认形态（高级用户自行外接非保留名 MCP 属于用户自主选择） |
| **路线 C（推荐）：宿主门控保留 + Linux 可插拔双后端** | 宿主内部桥接 `cua-driver`（主，X11/Wayland/AT-SPI）+ 纯 TS `local-x11`（内置兜底、零大二进制、沙箱内核） | 保留并强化现有全部权限模型与 TUI 体验；直接获得成熟 Rust 驱动的 Wayland Portal/libei、AT-SPI、HiDPI 与密码框保护；无 `cua-driver` 时 X11 仍可用纯 TS 后端开箱工作；规避原生 `.node` UniFFI 在 Bun/Node 间的 ABI 风险 | 需要开发一层内部 `cua-driver` MCP 客户端适配器，并维护外部二进制的版本区间与生命周期 | **采用为总体架构** |

**为什么不把 `@trycua/cua-driver`（UniFFI 原生 `.node`）作为首选嵌入方式？**
DSH 官方实验包里 native 嵌入确实是其中一种方式，但本项目有明确教训：`hostAdapter.ts` 当前 macOS 就因缺少原生 `.node` 而回退到 JXA。引入 UniFFI 原生库需要同时验证 Bun 1.3+ 与 Node 24 对对应 N-API/UniFFI 绑定的加载兼容、打包分发时 `.node` 文件复制（当前 `build.ts`/`scripts/post-build.ts` 只复制了 `audio-capture` 等固定 vendor 目录）以及 glibc/musl 差异。而 **`cua-driver mcp` stdio 子进程桥接没有 Node addon ABI 问题**，进程崩溃也不会直接拖垮 CLI 主进程，与 Codex/Kimi/DSH 主选的“外部原生进程 + stdio”思路一致。因此首期选 stdio 子进程，native 绑定留作后续可选优化。

### 5.3 推荐目标架构图

```text
模型（Anthropic 视觉模型 / 兼容模型）
   │  调用 24 个细粒度 mcp__computer-use__* 工具（schema 保持兼容，补齐 annotations）
   ▼
src/services/mcp/client.ts（保留名 computer-use：in-process ListTools + wrapper .call() 覆盖）
   ▼
src/utils/computerUse/wrapper.tsx
   │  绑定 AppState、abortController、当前权限模式（toolPermissionContext.mode）、Ink 审批弹窗
   ▼
bindSessionContext ──► toolCalls.ts（统一强制门控，任何执行后端都不可绕过）
   │                    ├─ Kill switch（支持非 ant 用户的环境变量与 settings 开关）
   │                    ├─ Linux 环境/后端 readiness 预检（替代写死 macOS TCC 的报错）
   │                    ├─ Plan 模式副作用拦截（bypassPermissions 也不放行 Plan 副作用）
   │                    ├─ 全局文件锁 computer-use.lock（跨会话互斥）
   │                    ├─ 非空 allowedApps + 应用白名单 + tier + 前台窗/命中测试（含桌面/弹窗归属）
   │                    ├─ systemKeyCombos（含 Linux 黑名单）+ 点击 text 仅允许修饰键
   │                    ├─ clipboardGuard（stash → 清空 → 离开/turn 结束恢复）
   │                    ├─ 系统鉴权/锁屏窗口硬拦截（requires_user_input）
   │                    └─ Frame 坐标边界校验 + 帧新鲜度校验
   ▼
ComputerExecutor（createCliExecutor → 跨平台薄适配器，管 pressed 集合、viaClipboard、动画、预缩放）
   ▼
Linux 后端路由（platforms/linux/，按会话类型 X11/Wayland + 配置选择，输出所选后端名到调试信息）
   ├─ CuaDriverBackend（X11 增强 & Wayland 主力）
   │    └─ 宿主内部私有 MCP Client + StdioClientTransport 拉起 cua-driver mcp 子进程
   │         （env 白名单 + 强制 bounded manifest；frame/capture_id/coordinate_space 映射；AT-SPI）
   └─ LocalX11Backend（纯 TS 内嵌 X11，零 Bun.*；用于无 cua-driver 的 X11 环境 & Xvfb 沙箱）
        └─ node:child_process / execa（argv 数组、--clearmodifiers、-- 防 flag 注入、exitCode 强校验）
           + sharp（真实尺寸校验与 targetImageSize 预缩放）+ xdotool/xrandr/xprop/scrot/xclip/gtk-launch

沙箱隔离模式（M3 可选运行形态，面向不可信网页/应用或 CI）：
   同一套 local-x11 / FrameContext 后端连接独立 Xvfb 显示（Docker 容器内 Xvfb + mutter/openbox + at-spi2-core）
   或外部沙箱（如 cua 的 Docker+gVisor/QEMU sandbox），与用户真实桌面 DISPLAY 隔离。
```

---

## 6. 分阶段详细实施与修复方案

以下每个阶段都可以独立评审、独立回滚。**M0 + M1 不依赖 `cua-driver` 是否存在，是必须先落地的安全底线。**

### 阶段 M0：紧急止血与运行时开关治理（最高优先级小改动）

**目标**：在完整后端尚未修好前，不让存在授权绕过的 Linux CU 默认暴露在用户桌面上；给所有用户提供可靠的关闭开关；消除 `--computer-use-mcp` 的假可用。

1. **新增所有用户可用的运行时关闭开关（不再仅限 `USER_TYPE === 'ant'`）**：
   - 修改 `src/utils/computerUse/gates.ts` 的 `getChicagoEnabled()`：
     - 最先检查环境变量 `CLAUDE_CODE_COMPUTER_USE_ENABLED`：若显式为 `'0'`/`'false'`/`'no'`（用现有 `isEnvTruthy` / `isEnvFalsy` 语义）直接返回 `false`。
     - 增加 settings.json 配置项（在 `src/utils/settings/types.ts`、`schemaOutput.ts` 等 schema 定义处按现有模式增加 `computerUse?: { enabled?: boolean; linuxEnabled?: boolean; linuxBackend?: 'auto' | 'cua-driver' | 'local-x11'; allowWsl?: boolean }`），`computerUse.enabled === false` 时返回 `false`。
     - 保留现有 GrowthBook `tengu_malort_pedway` 读取逻辑作为远端默认，但本地显式关闭优先级最高。
2. **Linux 与 WSL 在 M1/M2 完成前默认不自动挂载（默认关闭、显式开启）**：
   - 在 `getChicagoEnabled()` 或 `setup.ts`/`main.tsx` 挂载条件中：当 `process.platform === 'linux'` 时，除非 `settings.computerUse.linuxEnabled === true` 或环境变量 `CLAUDE_CODE_COMPUTER_USE_LINUX=1` 显式开启，否则不注入 `setupComputerUseMCP()`。
   - WSL（`getPlatform() === 'wsl'`）额外要求 `settings.computerUse.allowWsl === true` 或 `CLAUDE_CODE_COMPUTER_USE_WSL=1`（对应 CodeRabbit 在 #145 对 WSL 默认放行的警告，以及 Codex 在 WSL 远程项目不提供 CUA 的处理）。
   - 到 M1 + M2 全部验收通过后，再通过单独小改动把 Linux 默认值打开。
3. **`--computer-use-mcp` 独立子进程消除 stub 假可用**：
   - 修改 `src/utils/computerUse/mcpServer.ts` 的 `runComputerUseMcpServer`：在未提供 session 上下文（无宿主 `wrapper.tsx` 绑定）时，不再启动一个能 ListTools 却全部 CallTool 报错的 server。改为在 stderr 明确输出“`--computer-use-mcp` 仅作为内部诊断入口，不支持独立会话授权；请通过交互式 CLI 会话使用内置 Computer Use”，并以非 0 退出（或返回空 `tools: []` 并在 stderr 说明；推荐直接退出非 0，避免外部 MCP 客户端误判已连接可用）。
   - 同步修正文档 `docs/extensibility/mcp-protocol.mdx`（其中第 50 行仍写 `GrowthBook gate + macOS + interactive`）与 `docs/features/computer-use.md` 的自相矛盾描述。

**M0 验收**：`CLAUDE_CODE_COMPUTER_USE_ENABLED=0 bun run dev` 下不存在 `mcp__computer-use__*` 工具；Linux 默认启动不挂载 CU；单独运行 `... --computer-use-mcp` 明确报错退出而非列出 24 个假工具。

---

### 阶段 M1：安全门控、权限契约与跨运行时底座修复

**目标**：任何执行后端（Linux、Windows、macOS）都不能绕过白名单、`tier`、系统快捷键限制或剪贴板保护；清理类型与接口债；消除共享层的 `Bun.*` 依赖。本阶段大量逻辑可在纯单测（无 X Server）中验证。

#### M1.1 能力结构与平台类型修正

文件：`packages/@ant/computer-use-mcp/src/executor.ts`、`src/utils/computerUse/common.ts`、`src/utils/computerUse/executorCrossPlatform.ts`。

- `ComputerExecutorCapabilities`：
  - `platform` 类型改为 `'darwin' | 'win32' | 'linux'`。
  - 新增 `inputIsolation?: 'window_bound' | 'global_desktop'`（必填更好，同步补三平台构造处）：
    - Linux 恒为 `'global_desktop'`；
    - macOS 为 `'global_desktop'`；
    - Windows 为 `'global_desktop'`（当 `hasBoundWindow()` 为 true 时输入走绑定窗口投递，由门控直接查 `await adapter.executor.hasBoundWindow?.()` 判断，不必静态写死）。
  - `screenshotFiltering` 保留原含义：只描述截图是否按白名单过滤窗口，以及返回给模型看的中文/英文提示文案。
- `src/utils/computerUse/common.ts`：去掉 `as any`，把 `CLI_CU_CAPABILITIES` 改为 `as const` 并用精确联合类型（参照 #1433 中的写法思路：`screenshotFiltering: process.platform === 'darwin' ? ('native' as const) : ('none' as const)`，`platform` 同理返回窄化字面量）。

#### M1.2 `toolCalls.ts` 门控重写与 Plan 模式拦截

文件：`packages/@ant/computer-use-mcp/src/toolCalls.ts`、`src/utils/computerUse/wrapper.tsx`。

1. **统一非空授权检查**：
   - 在 `dispatchAction` 或 `handleToolCall` 分发输入/截屏工具前做统一检查：以下只读/会话管理工具允许在 `allowedApps` 为空时调用：`request_access`、`list_granted_applications`、`wait`、`cursor_position`（只读光标位置，不触发动作；也可选择要求授权，团队统一后写进工具描述）。其余所有截图、缩放、点击、键盘、滚动、拖拽、剪贴板读写、打开应用、批处理工具在 `overrides.allowedApps.length === 0` 时一律返回 `errorResult('No applications are granted...', 'allowlist_empty')`，且**不调用任何 executor 输入方法**。
2. **`runInputActionGates` 重写**：
   - 保留 `hideBeforeAction` 调 `prepareForAction`（Linux 实现返回 `[]` 即可）。
   - **删除** `if (adapter.executor.capabilities.screenshotFiltering === 'none') return null`。
   - 先算 `const boundWindow = (await adapter.executor.hasBoundWindow?.()) === true`：
     - 若 `boundWindow` 为 true（目前仅 Windows HWND 绑定模式可能为 true）：输入通过窗口定向消息/PrintWindow 隔离投递，按现有绑定窗口语义处理（同时检查该绑定窗口本身已被授权，见 M1.3 第 5 点）。
     - 否则（所有 Linux 输入、macOS 输入、Windows 未绑定全局输入）：**强制执行**前台应用获取（`getFrontmostApp()`）→ 按 `tierByBundleId` 判断 `tierSatisfies(frontmostTier, actionKind)` → `clipboardGuard` 触发 `syncClipboardStash`。非白名单前台窗口返回 `app_not_granted`（保留现有提示“先点击把目标应用带到前台”的引导）。桌面 sentinel（如点击桌面本身）按桌面豁免处理（见 M2 桌面 ID）。
3. **`runHitTestGate` 重写**：
   - 仅在 `boundWindow === true` 时跳过命中测试；其余情况调用 `adapter.executor.appUnderPoint(x, y)`。
   - 明确 `null` 契约：`appUnderPoint` 只有在确认该点属于桌面空白/根窗口背景时才返回桌面 sentinel；后端查询失败（命令超时、X11 连接断开）必须 throw，由 `handleToolCall` 外层 catch 转成 `executor_threw` 错误，**fail-closed**，绝不因返回 `null` 放行。
   - 引入与平台无关的桌面标识：例如导出 `DESKTOP_BUNDLE_ID = 'com.anthropic.computer-use.desktop-surface'`，在 `toolCalls.ts` 把现有 `FINDER_BUNDLE_ID` 豁免点扩展为“macOS Finder 或 `DESKTOP_BUNDLE_ID`”（保留 macOS Finder 兼容）。
4. **坐标越界拒绝（防误点到预期外区域）**：
   - 在 `scaleCoord` 或各调用点前置校验：`coordinateMode === 'pixels'` 且有 `lastScreenshot` 时，若 `rawX < 0 || rawY < 0 || rawX > lastScreenshot.width || rawY > lastScreenshot.height`，返回 `bad_args`（提示坐标超出上次截图 `WxH` 范围，请重新截图），不做隐式 clamp 到边缘（clamp 容易误点屏幕边缘按钮）。
5. **点击 `text` 修饰键参数严格校验**：
   - `handleClickVariant` 中 `args.text` 目前经 `parseKeyChord` 后传给 `withModifiers` 逐键按下。如果模型传 `text: "alt+f4"` 或 `"cmd+q"`，非修饰键 `f4`/`q` 也会在点击前被按下。
   - 增加校验：`modifiers` 中每一项必须在修饰键白名单集合内（`shift/lshift/rshift/control/ctrl/lcontrol/rcontrol/alt/option/lalt/ralt/win/meta/command/cmd/super`），出现非修饰键立即返回 `bad_args` 并提示“点击修饰键参数只接受修饰键名称，组合快捷键请用 key 工具”。
6. **Windows 绑定/专属工具补权限门控（顺带修复 CodeRabbit 在 #137 报出的另一个 Critical）**：
   - `handleWindowManagement`、`handleClickElement`、`handleTypeIntoElement`、`handleActivateWindow`、`handlePromptRespond`、`handleVirtualKeyboard`、`handleVirtualMouse`、`handleMouseWheel` 等目前不接 `overrides`、不走门控。
   - 最小安全改法：给这些 handler 传入 `adapter, overrides, subGates`；校验当前存在绑定窗口且绑定窗口对应的授权应用在 `overrides.allowedApps` 内（通过 `executor.getBindingStatus()` 返回的 pid 映射到授权 app，或要求 `bind_window`/`open_application` 绑定动作本身只能绑定 `allowedApps` 中的应用）；对键盘/文本类动作运行 `isSystemKeyCombo` 和 `tierSatisfies(tier, 'keyboard')` 检查。Windows 已绑定窗口模型原本设计较复杂，如果某子项需要更多上下文，**宁可 fail-closed 拒绝未授权绑定目标**，也不要保留无授权直调。
7. **Plan 模式拦截与 `bypassPermissions` 边界**：
   - `ComputerUseSessionContext`（`packages/@ant/computer-use-mcp/src/types.ts`）新增可选 `getPermissionMode?(): string`。
   - `wrapper.tsx` 的 `buildSessionContext` 中实现：`getPermissionMode: () => tuc().getAppState().toolPermissionContext.mode`（已核实字段存在于 `src/state/onChangeAppState.ts` / AppState）。
   - 在 `toolCalls.ts` 入口（`handleToolCall` 早期或 `dispatchAction` 包装）：当 `overrides.permissionMode === 'plan'`（由 `bindSessionContext` 从 `ctx.getPermissionMode?.()` 写入 overrides）时，只允许明确的只读工具（`request_access` 是否允许在 plan 弹窗？为严格避免打扰，Plan 模式下 `request_access` 允许弹窗申请但任何输入/截图写盘动作拒绝；更简单明确：**Plan 模式只放行 `list_granted_applications` 与 `wait`，其余工具提示“Computer Use actions are disabled in plan mode”**——具体白名单选一种并在工具描述与测试中固定。推荐 Plan 模式放行只读 `screenshot` 前须已有非空授权且不改变桌面状态？注意 Linux 截图不过滤且 `prepareForAction` 可能切窗口，故 **Plan 模式最稳妥只放行 `list_granted_applications` 和 `wait`**，其余一律拒绝并提示退出 Plan 模式）。
   - 强调边界：即便会话处于 `bypassPermissions` / `auto` 自动批准模式，**也必须经过 `request_access` 授予的应用白名单、`tier` 和 `systemKeyCombos` 规则**（这些是会话内应用安全契约，不是普通命令确认弹窗）。敏感人工确认硬标志（见 M2.4）同样不可被 `bypassPermissions` 跳过。

#### M1.3 `keyBlocklist.ts` 增加 Linux 规则

文件：`packages/@ant/computer-use-mcp/src/keyBlocklist.ts`。

- `isSystemKeyCombo(seq: string, platform: 'darwin' | 'win32' | 'linux')`。
- `BLOCKED_LINUX`（配合现有 `partitionKeys` 规范化）：如 `alt+f4`（关闭窗口）、`alt+tab`（窗口切换）、`meta+l`（`super+l` 锁屏，canonical 中 `super` → `meta`）、`ctrl+alt+delete`（注销/关机对话框）等。
- 检查 `CANONICAL_MODIFIER` 与 Linux `KEY_MAP` 对齐：Linux 后端把 `command`/`cmd`/`win`/`meta`/`super` 都映射到 `xdotool` 的 `super`（X11 Super 键），在 `keyBlocklist` 中它们也都 canonical 到 `meta`（已有映射覆盖大部分，确认 `windows` 别名保持同步即可）。
- 在工具描述 `tools.ts` 的 `key` 描述里按 `caps.platform` 给平台化示例（Linux 给 `"ctrl+a"`, `"alt+f4"`, `"super"` 组合说明，减少模型对 Linux 发 `cmd+q` 造成按 Super+Q 的困惑）。

#### M1.4 环境/后端预检取代写死的 macOS TCC 报错

现状：`hostAdapter.ts:84-86` 非 darwin `ensureOsPermissions` 恒返回 `{ granted: true }`；而 `toolCalls.ts:4328-4333` 一旦收到 `{ granted: false }` 会返回 `"Accessibility and Screen Recording permissions are required"`（纯 macOS 文案），`ComputerUseApproval` 的 TCC 面板也是纯 macOS 按钮。

方案（干净、不破坏 TCC 类型）：
- **不要**把 Linux 依赖缺失伪装成 `tccState` 塞进 `ensureOsPermissions`。
- 在 `ComputerExecutor` 增加可选方法 `checkReadiness?(): Promise<ReadinessResult>`：

  ```ts
  type ReadinessResult =
    | { ready: true; backend: string; sessionType: 'x11' | 'wayland' | 'unknown' }
    | {
        ready: false
        backend?: string
        sessionType: 'x11' | 'wayland' | 'unknown'
        missingTools?: string[]
        reason: string
        remediation?: string   // 例如精确 apt 安装命令或切换 X11 会话说明
      }
  ```

- 在 `handleToolCall` 的 Gate 2 中：macOS 继续走原 `ensureOsPermissions`；非 macOS 调用 `adapter.executor.checkReadiness?.()`，若未就绪则：
  - 对 `request_access` 和 `request_teach_access`：直接返回 `errorResult`（`error_kind: 'environment_not_ready'`），内容包含 `reason`、`missingTools` 和 `remediation`（模型可以把安装命令告诉用户，用户装好后重试）。不弹 macOS TCC 面板。
  - 对其他工具：同样返回该 `environment_not_ready` 错误（防止未预检先点击）。`request_access` 就绪后才进入应用解析与授权弹窗。
  - 给 `handleToolCall` 的非 macOS TCC 分支兜底文案去掉写死 macOS 字样（防御性清理）。

#### M1.5 剪贴板暂存接线、释放输入与 turn 结束清理

文件：`src/state/AppStateStore.ts`（及 `AppState.tsx` 若同步定义类型处）、`src/utils/computerUse/wrapper.tsx`、`src/utils/computerUse/cleanup.ts`、`packages/@ant/computer-use-mcp/src/toolCalls.ts`（turn 结束恢复约定与现有代码对齐）。

- `computerUseMcpState` 增加会话级可选字段 `clipboardStash?: string`（不写入持久化 session resume，仅内存 store；检查 `AppStateStore` 初始状态与序列化逻辑是否白名单拷贝该对象——目前 `computerUseMcpState` 就是内存对象，按同字段处理即可）。
- `wrapper.tsx` `buildSessionContext` 补：
  - `getClipboardStash: () => tuc().getAppState().computerUseMcpState?.clipboardStash`
  - `onClipboardStashChanged: stash => tuc().setAppState(prev => ({ ...prev, computerUseMcpState: { ...prev.computerUseMcpState, clipboardStash: stash } }))`
- `ComputerExecutor` 增加可选 `releaseAllInput?(): Promise<void>`：
  - crossPlatform 执行器维护 `pressedKeys: Set<string>` 与 `pressedButtons: Set<MouseButton>`（在 `key`/`holdKey`/`mouseDown`/`click` 修饰键按下时登记、释放时移除）；`releaseAllInput` 逆序释放剩余按键与鼠标按钮，单个释放失败也继续尝试其余。
- `cleanup.ts` 的 `cleanupComputerUseAfterTurn` 在释放文件锁之前（只要本进程持有锁或 stash 非空）：
  1. 调用 `executor.releaseAllInput?.()`（带短超时保护，如 2s）；
  2. 若 `clipboardStash !== undefined`，调用 `executor.writeClipboard(clipboardStash)` 恢复用户剪贴板，成功后清空 `clipboardStash`（写失败保留 stash 并在日志告警）；
  3. 再按原逻辑释放文件锁和发送退出通知。
  同时确保 `query.ts` 的 `aborted_streaming`、`aborted_tools` 和 `stopHooks.ts` 原有调用点都会走到这里（已核对 `cleanup.ts` 头注释说明这三处都会调用，实施时跑测试验证三条路径均触发释放与恢复）。
- 复用 `computerUseLock.ts` 已经在用的 `registerCleanup`（`src/utils/cleanupRegistry.ts`）注册进程退出兜底：进程退出前尽力释放输入、恢复剪贴板并释放锁，避免异常退出留下卡住的修饰键。

#### M1.6 工具元数据 `annotations` 补齐

文件：`packages/@ant/computer-use-mcp/src/tools.ts`。

给所有 24 个工具（及 Windows 专属工具）补 MCP `annotations`：
- 只读/无副作用：`screenshot`、`zoom`、`list_granted_applications`、`read_clipboard`、`cursor_position`、`wait` → `{ readOnlyHint: true, destructiveHint: false, openWorldHint: true }`（`wait` 可 `openWorldHint: false`）。
- 有副作用：`left_click`/`type`/`key`/`scroll`/`drag`/`hold_key`/`left_mouse_down`/`left_mouse_up`/`open_application`/`write_clipboard`/`switch_display`/`computer_batch`/`window_management` 等 → `{ readOnlyHint: false, destructiveHint: true, openWorldHint: true }`（纯输入注入也可 `destructiveHint: true` 以触发保守审批）。

---

### 阶段 M2：Linux 执行后端重构（纯 TS X11 全量实现 + `cua-driver` 内部桥接）

#### M2.1 跨平台抽象接口与执行器整理（保持 Windows 不回归）

文件：`src/utils/computerUse/platforms/types.ts`、`src/utils/computerUse/platforms/darwin.ts`、`src/utils/computerUse/platforms/win32.ts`、`src/utils/computerUse/executorCrossPlatform.ts`、`src/utils/computerUse/platforms/linux.ts`。

**接口调整（`InputPlatform` / `AppsPlatform` / `DisplayPlatform` / `ScreenshotPlatform`）**：

```ts
// InputPlatform 增加/调整的关键方法（省略已有项）：
export interface InputPlatform {
  moveMouse(x: number, y: number): Promise<void>
  click(
    x: number,
    y: number,
    button: 'left' | 'right' | 'middle',
    count?: number,               // 新增：默认 1
    modifiers?: string[],         // 新增：修饰键按下/释放括号由平台层原子完成
  ): Promise<void>
  mouseButton?(                 // 新增（Linux/Win32 实现；darwin 也可补委托）
    button: 'left' | 'right' | 'middle',
    action: 'press' | 'release',
  ): Promise<void>
  typeText(text: string): Promise<void>
  key(name: string, action: 'press' | 'release'): Promise<void>
  keys(combo: string[]): Promise<void>
  scroll(amount: number, direction: 'vertical' | 'horizontal'): Promise<void>
  mouseLocation(): Promise<{ x: number; y: number }>
  // 原有可选 sendChar / sendKey / sendClick / sendText（Win32 窗口定向）保留不变
}

export interface DisplayInfo {
  width: number
  height: number
  scaleFactor: number
  displayId: number
  originX?: number                // 新增：在虚拟屏/根窗口中的原点 X
  originY?: number                // 新增
  label?: string                  // 新增：如 DP-1 / HDMI-1
  isPrimary?: boolean             // 新增
}

export interface AppsPlatform {
  // ...原有方法保留
  getAppAtPoint?(x: number, y: number): Promise<FrontmostAppInfo | null> // 新增（不移动鼠标）
}
```

**`executorCrossPlatform.ts` 改为薄编排器**（所有平台分支用多态收口，不在通用层写某 OS 专属大段脚本）：

1. **把 Win32 内联 PowerShell 下沉**：`executorCrossPlatform.ts` 第 389–498 行内联的 Win32 `mouseDown`/`mouseUp`/`drag` PowerShell `SendInput` 代码移入 `platforms/win32.ts` 的 `input.mouseButton`（Win32 `SendInput` 同样适合实现修饰键 `click` 括号），保证 Windows 未绑定模式行为不变。crossPlatform 的 `mouseDown`/`mouseUp` 统一调用 `platform.input.mouseButton?.(...)`；后端不支持 `mouseButton` 时返回 `feature_unavailable` 错误（不许空操作返回成功）。
2. **统一 `click`**：透传 `count` 与 `modifiers` 给 `platform.input.click`（各平台用 `try/finally` 保证修饰键释放；`click` 返回前再兜底清理本次按下修饰键）。删除参数名前无意义的 `_modifiers`。
3. **统一 `drag`**：
   - 若 `from` 指定则先移动并 settle；
   - `mouseButton('left', 'press')` 放入 `try` 前，整个移动过程包在 `try` 中、`finally` 里必执行 `mouseButton('left', 'release')`；
   - 移动过程使用插值轨迹（重新启用参数 `opts.getMouseAnimationEnabled()`，把 `_opts` 改回 `opts`；非动画模式也至少分若干小步或平滑过渡以触发 `dragged` 事件，末尾 settle）。
4. **统一 `scroll`**：先 `platform.input.moveMouse(x, y)` + 约 30–50ms settle，再滚 `dy` 和 `dx`（垂直优先）。
5. **统一 `type` 与剪贴板粘贴**：
   - 把 macOS `executor.ts` 里经过验证的 `typeViaClipboard` 逻辑抽成共享纯函数（参数注入读写剪贴板、按键、sleep、粘贴快捷键），crossPlatform 在 `opts.viaClipboard` 为 true 时执行：
     1. 尝试读原剪贴板保存（失败只记 debug 日志，标记不恢复）；
     2. `writeClipboard(text)`；
     3. 读回校验严格相等（不一致抛错中止，绝不盲目粘贴）；
     4. `input.keys([pasteModifier, 'v'])`（darwin `'command'`，Linux/Win32 `'ctrl'`）；
     5. sleep 约 100ms（或轮询剪贴板/等待输入队列 flush 的窗口稳定）；
     6. `finally` 中若保存过原剪贴板则恢复（恢复失败记 warn 并抛出明确错误，避免悄悄覆盖用户剪贴板——或返回“已粘贴但剪贴板恢复失败”的明确文本）。
   - `platforms/` 各后端的 `readClipboard`/`writeClipboard`（Linux 在 `local-x11` 中实现）**必须检查退出码**，写失败/读失败抛错；读取内容**不要 `.trim()`**（用户剪贴板尾部换行是有效内容）。
6. **统一 `holdKey` 与状态追踪**：press 列表在 `try` 中执行，sleep 可响应中断，`finally` 中逆序释放并清理 `pressedKeys`；中途抛错时也保证已按下键全部释放。
7. **鼠标按下状态与 `computer_batch` 对齐**：修复 `left_mouse_down`/`up` 真实驱动 OS 鼠标后，`toolCalls.ts` 的 `mouseButtonHeld`/`mouseMoved` 状态才与真实 OS 一致；清理钩子直接复用 M1.5 的 `releaseAllInput`。

#### M2.2 截图、缩放与统一 `FrameContext`（所有 Linux 后端共用）

建议在 `src/utils/computerUse/` 新增 `frame.ts`（纯函数/帧管理，易单测）：

- `FrameContext` 字段：
  ```ts
  export interface FrameContext {
    frameId: string                 // 宿主生成的单调 UUID / 序号
    displayId: number
    originX: number                 // 捕获区域左上角在屏幕/根窗口中的 X
    originY: number
    displayWidth: number            // 捕获区域对应的屏幕逻辑/根像素宽
    displayHeight: number           // 捕获区域对应的屏幕逻辑/根像素高
    width: number                   // 编码后 JPEG 的实际像素宽（模型看到的图宽）
    height: number                  // 编码后 JPEG 的实际像素高
    capturedAt: number              // Date.now()
    backendHandle?: string          // 可选：cua-driver capture_id 等后端句柄
  }
  ```
- `encodeScreenshotJpeg(raw: Buffer, logicalW: number, logicalH: number, scaleFactor = 1)` 纯流程（在 `screenshot.ts` 共享模块实现）：
  1. 用 `getImageProcessor()`（sharp）读 `metadata()` 验证图片确实可解码且有宽高，原始像素 `origW/origH` 以解码结果为准（不信任 `xrandr` 口算值）；
  2. 用 `targetImageSize(origW, origH, API_RESIZE_PARAMS)` 算出满足 API 像素/Token 上限的目标宽高 `[tw, th]`（注意如果后端已经返回预缩图，直接基于实际解码尺寸计算，不需要二次缩小到更小）；
  3. `.resize(tw, th, { fit: 'fill' })`（精确到 `tw × th`）→ `.jpeg({ quality: 75 }).toBuffer()`；
  4. 再读一次输出 `metadata()` 或直接用编码时确认的精确尺寸，确保 `ScreenshotResult.width === tw`、`height === th`；
  5. 返回 `base64`、`width/height`（图尺寸）、`displayWidth`（`logicalW`，或按 `origW/scaleFactor` 折算的逻辑宽，保证 `originX + x * displayWidth/width` 正好对应屏幕坐标）、`displayHeight`、`originX`、`originY`、`displayId`。
- **坐标回算一致性**：`scaleCoord` 现有公式 `round(rawX * last.displayWidth / last.width) + last.originX` 在该 `FrameContext` 下严格成立，不再改动 `scaleCoord` 主公式（改动面最小、兼容 `cursor_position` 逆变换）。
- **图像处理加载**：统一通过项目现成的 `getImageProcessor()`（`packages/builtin-tools/src/tools/FileReadTool/imageProcessor.ts`）获取，避免直接静态 `import sharp` 导致 bundle 内联失败。若特殊环境 sharp 加载抛错，给出回退路径：用 ImageMagick `convert` 缩放到 `[tw, th]` 输出 JPEG，并解析 JPEG SOF0/SOF2 段读取真实宽高（参考 #161 的 `readJpegDimensions` 思路），绝不把未缩图原尺寸填进返回值。
- **屏幕稳定等待替代盲等**：动作后需要截图确认时，优先短 settle（50–150ms）+ 若画面仍变化可在固定小预算（如最长 800ms）内轮询到两次截图一致，避免 Anthropic demo 那样每次固定 sleep 2s 拖慢速度。

#### M2.3 Linux 后端路由器与目录结构

目录调整（新建目录，将原单文件 `platforms/linux.ts` 拆分）：

```text
src/utils/computerUse/platforms/linux/
├── index.ts                  # loadLinuxPlatform(opts)：根据会话类型、readiness 与配置返回对应 LinuxBackend
├── types.ts                  # LinuxBackendContext（sessionType、选中的后端名、readiness 信息）
├── exec.ts                   # runText / runBinary / commandExists（零 Bun.*，超时、AbortSignal、stderr 截断、日志脱敏）
├── image.ts                  # 复用 frame/screenshot 编码逻辑（全 Linux 后端共享）
├── appIdentity.ts            # .desktop 扫描解析、WM_CLASS / StartupWMClass / PID / desktop file 匹配、窗口→bundleId 映射
└── x11/
    ├── display.ts            # xrandr --listmonitors / --query 解析
    ├── input.ts              # xdotool 键鼠、mouseButton、修饰键 click、剪贴板 xclip
    ├── screenshot.ts         # 多显示器区域截图 + image.ts 编码
    └── windows.ts            # EWMH 窗口栈、xprop/xwininfo、getFrontmostApp、getAppAtPoint、open/unhide
src/utils/computerUse/drivers/
├── cuaDriverClient.ts        # 内部私有 MCP Client 生命周期、env 白名单、bounded manifest、超时、关闭回收
└── cuaDriverExecutor.ts      # 把 cua-driver MCP 工具结果映射到 ComputerExecutor / Platform 接口
```

**会话检测规则**：
- `process.platform !== 'linux'` 不在本模块处理。
- `sessionType`：`XDG_SESSION_TYPE === 'wayland'`（或 `WAYLAND_DISPLAY` 存在且没有 X11 会话声明）为 `wayland`；`DISPLAY` 非空且 `XDG_SESSION_TYPE` 非 `wayland` 为 `x11`；两者都为空为 `headless`（除非用户显式配置了测试 `DISPLAY`，否则报 `environment_not_ready`）。
- XWayland 场景（Wayland 会话下同时有 `DISPLAY`）：**绝不把 `local-x11` 当成完整 Wayland 桌面后端静默使用**，因为它只能截 Xwayland 子树/根屏且 `xdotool` 无法可靠控制原生 Wayland 窗口。只有用户显式选择 `local-x11` 或处于 WSLg 显式 opt-in 时才允许，并在工具返回中明确说明“仅覆盖 X11/XWayland 窗口”。
- 后端选择（配置 `settings.computerUse.linuxBackend`，默认 `'auto'`）：
  - `auto`：
    - Wayland：若 `cua-driver` 可执行文件存在且 `checkReadiness` 通过 → 用 `cua-driver`；否则不启用 CU 工具返回 `environment_not_ready`（附 `cua-driver` 安装指引，不退回 `local-x11` 截半屏）。
    - X11：若 `cua-driver` 可用且配置优先它，或 X11 基础工具不齐而 `cua-driver` 可用 → 用 `cua-driver`；否则基础 X11 工具（`xdotool`、`xrandr`、`xprop`、`scrot` 或 `import`）齐全时用 `local-x11`；都不齐时返回 `environment_not_ready` 并列出 `missingTools` 和精确 `apt` 安装命令。
  - 显式 `'cua-driver'` 或 `'local-x11'`：强制使用该后端，不就绪则报具体缺什么（方便测试与问题定位）。
- `list_granted_applications` 返回结果中附带非敏感运行信息（`backend`、`sessionType`、`screenshotFiltering` 已有）方便用户/模型知道当前实际模式。

#### M2.4 `local-x11` 纯 TS X11 后端关键实现细节

**(1) `exec.ts`：跨运行时、脱敏、防注入的命令执行器**

- `runText(argv: string[], opts?: { input?: string; timeoutMs?: number; signal?: AbortSignal })`：用 `execa(argv[0], argv.slice(1), { reject: false, timeout: opts?.timeoutMs ?? 5000, cancelSignal: opts?.signal, input: opts?.input, stripFinalNewline: false })`；当 `exitCode !== 0` 时抛 `CommandExecutionError`（消息包含程序名 `argv[0]`、退出码、截断到 300 字符的 stderr）。**日志只打印 `argv[0]` 与参数长度，绝不打印 `type`/`writeClipboard` 的文本内容**（防密码/敏感文本进日志）。
- `commandExists(name)`：用 `node:fs/promises.access` 检查 `process.env.PATH` 各目录下可执行文件（`fs.constants.X_OK`），不 spawn `which`。
- `runBinary(argv, opts)`：用 `node:child_process.spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] })` 收集 `Buffer`，限制最大字节数（如 32MB）防异常撑爆内存，非 0 退出 reject；`opts.signal` 触发时 kill 子进程。用于需要直接拿 stdout 字节流的工具（如 `import`/`convert` 管道输出）。
- 所有含文本或用户字符串的参数前使用 `--`（如 `xdotool type --clearmodifiers --delay 12 -- <text>`），键名经过白名单映射（`KEY_MAP` 只产出固定安全 X11 keysym 名，未知键名若含空白/特殊字符则拒绝并报 `bad_args`，不让奇怪键名破坏 `xdotool key` 参数边界）。

**(2) 显示器与多屏坐标（`x11/display.ts`）**

- 优先解析 `xrandr --listmonitors` 输出（格式如 ` 0: +*DP-1 1920/530x1080/300+0+0  DP-1`、左屏 ` 1: +HDMI-1 1920/530x1080/300-1920+0  HDMI-1` 或 `+-1920+0`）：
  - 正则匹配 `^\s*(\d+):\s+\+(\*)?(\S+)\s+(\d+)\/\d+x(\d+)\/\d+([+-]\d+)([+-]\d+)(?:\s+(\S+))?`；
  - 提取 `width`、`height`、`originX`、`originY`、`isPrimary`（`*`）、`label`（尾部输出名，缺失用第 3 组 monitor 名）；`scaleFactor` 在 X11 无缩放根屏下设 1（若 `xrandr` 使用了 `--scale` transform 导致根像素与逻辑像素不一致，按根捕获图像素宽与 CRTC 逻辑宽之比计算 `scaleFactor`；首期默认标准 X11 1:1 并在多屏缩放 transform 非 1 时如实提示为实验性）。
  - 排序保持稳定，主屏 `isPrimary: true` 排最前，`displayId` 使用数组稳定序号（`0..N-1`）。
- 不支持 `--listmonitors`（老版本 xrandr）回退 `xrandr --query`：正则改为支持 `primary`、带符号偏移 `(\d+)x(\d+)([+-]\d+)([+-]\d+)`。
- `xrandr` 失败或解析为空时**抛出错误**，不再返回伪造的 `1920×1080`。这样上层截图会因 `display.getSize` 抛错而明确返回 `capture_failed`。
- `getSize(displayId)`：指定 `displayId` 时精确匹配；未指定时优先返回主屏（`isPrimary`），找不到主屏再返回第一个。
- `findWindowDisplays`：通过窗口几何矩形与各显示器 `originX..originX+width` 区域计算相交比例或包含中心点，返回真实 `displayIds` 数组（替换恒 `[0]`）。

**(3) 截图与多显示器裁剪（`x11/screenshot.ts`）**

- 流程（无旧图污染）：
  1. 在 `node:os.tmpdir()` 用 `await fs.mkdtemp(join(os.tmpdir(), 'cu-x11-'))` 创建本次专属目录；
  2. 执行 `scrot -o <tmpDir>/raw.png`（全根屏），检查 `runText` exitCode === 0 且 `fs.stat` 大小 > 0；若无 `scrot` 则备选 `import -window root <tmpDir>/raw.png`（`imagemagick`）；
  3. 读取 Buffer，用 `sharp` 解码拿到真实根图像素宽高 `rootW/rootH`，并通过 `xwininfo -root`（或 `xdotool getdisplaygeometry` 加根窗口属性）确认根图像素原点对应的坐标系偏移（标准 X11 根窗口左上角即 `(0,0)`）；
  4. 若截指定显示器，用 `sharp(raw).extract({ left, top, width, height })` 精确裁出目标显示器矩形（坐标为相对根图左上角的非负偏移，通过 `mon.originX - rootOriginX` 计算，彻底避开命令行 crop 字符串处理负号的坑），再进入统一 `image.ts` 的 `targetImageSize` 预缩放 JPEG 编码；
  5. `originX/originY` 填该显示器屏幕原点，`displayWidth/displayHeight` 填显示器逻辑宽高，`width/height` 填编码后图像实际宽高；
  6. `finally` 中 `fs.rm(tmpDir, { recursive: true, force: true })` 清理临时目录。
- `captureRegion`（供 `zoom`）：按 `regionLogical`（相对当前显示器左上角的逻辑坐标）加 `lastDisplay.originX/originY` 得到屏幕坐标，同样可从根截图裁剪或 `scrot -a` 后由 sharp 读取校验尺寸；返回预缩到 API 上限内的清晰 JPEG。由于 `handleZoom` 不更新 `lastScreenshot`，其返回宽高不影响后续点击坐标。
- `save_to_disk`：在 `handleScreenshot`/`handleZoom` 中真正实现（`args.save_to_disk === true` 时用 `node:fs/promises.writeFile` 将 JPEG Buffer 写到唯一路径 `join(tmpdir(), \`computer-use-\${...}.jpg\`)`，并在 content 末尾追加 `{ type: 'text', text: \`Saved screenshot to \${path}\` }`）。

**(4) 鼠标键盘与剪贴板（`x11/input.ts`）**

- `moveMouse`：`xdotool mousemove --sync <round(x)> <round(y)>`（支持负数屏幕坐标，`mouseLocation` 正则用 `x:(-?\d+)`、`y:(-?\d+)` 解析负坐标，失败时检查 exitCode 抛错而不是返回 `{0,0}` 假装在左上角）。
- `mouseButton(button, action)`：`xdotool mousedown <1|2|3>` / `xdotool mouseup <1|2|3>`，真实实现 press/release。
- `click(x, y, button, count = 1, modifiers = [])`：
  - 先 `moveMouse` + 40ms settle；
  - 依次 `key(m, 'press')` 记录到局部 `pressed` 数组；
  - `try` 中执行单次进程 `xdotool click --repeat <count> --delay 80 <btnNum>`（单进程 `--repeat` 保证双击/三击间隔稳定，避免启动两次 xdotool 进程的超时节奏）；
  - `finally` 中逆序 `keyup` 释放所有本次按下的修饰键，清理 `pressedKeys` 状态。
- `key(name, action)` / `keys(parts)`：
  - 修复多非修饰键丢失问题：若 `parts` 有多个非修饰键（例如模型传了多键序列），按 xdotool 序列规则逐段发送 chord（或拒绝并提示用 `key` 的 `repeat`/多次调用，推荐拆成顺序 chord 依次执行，每段 `modifiers+key` 作为一个 `xdotool key --clearmodifiers <chord1> <chord2>` 参数列表一次下发——`xdotool key` 支持一次传多个空格分隔的 key/chord 参数，单进程按序执行！直接 `['xdotool', 'key', '--clearmodifiers', ...chords]` 一次 spawn 完成多键序列）。
  - 处理字面量 `+` 键：`key` 参数若原字符串为 `'+'` 应映射为 keysym `plus` 而不是按 `+` 分隔成空数组（在 `executor.key` 分割前或 `platforms` 层处理 `+`/`plus` 别名）。
- `typeText(text)`：用 `xdotool type --clearmodifiers --delay 12 -- <text>` 一次调用整段文本（不再每字符 spawn 一次！对长文本可分块如每次 50–100 字符减少 argv 压力，参考 Anthropic 50 字分块）。
- 组合优化（`toolCalls.ts` `handleType` 非剪贴板分支）：目前非剪贴板分支对 grapheme 逐个 `sleep(8)` + 调 `executor.type(g)`，在 `platform` 层虽然单次调用快了，但上层循环 spawn N 次 xdotool 仍很慢。调整 `handleType`：把非 `\n`/`\r`/`\t` 的连续普通字符聚合为 chunk（如最多 32–64 字符或 250ms 一批）调用一次 `executor.type(chunk, { viaClipboard: false })`，只在 `\n`、`\t` 处调用 `executor.key('return'/'tab')`；同时保持 `overrides.isAborted?.()` 检查。这样普通英文/ASCII 输入提速十倍以上，且保留换行语义。
- 剪贴板（`xclip`）：
  - `readClipboard`：`runText(['xclip', '-selection', 'clipboard', '-o'], { timeoutMs: 3000 })` 返回 `stdout`（不 trim），非 0 抛错；若 `xclip` 不可用可在预检中给出明确提示。
  - `writeClipboard`：用 `execa` 或 `node:child_process.spawn` 把 text 写入 stdin 并 `end()`，await 退出码为 0（超时 3s）；失败抛错。

**(5) Linux 应用身份统一与无鼠标移动命中测试（`appIdentity.ts` + `x11/windows.ts`，本方案核心难点）**

- **唯一 ID 规则**：
  - 能匹配到 `.desktop` 文件：统一 `bundleId = desktopId`（`.desktop` 文件名去后缀，如 `firefox`、`org.gnome.Terminal`）。
  - 运行中窗口确实不属于任何已扫描 `.desktop`（如部分 AppImage、脚本程序、自绘窗口）：`bundleId = 'exe:' + exeRealpath`（或 `'wid:'` 仅用于无 PID 特殊窗，优先 `exe:` 稳定 ID）。
  - `listInstalledApps()` 返回 **静态 `.desktop` 列表 ∪ 当前正在运行但未被 `.desktop` 覆盖的应用**（按解析后的 `bundleId` 去重），这样任何前台可见窗口都能在 `request_access` 中被解析授权，`bundleId` 四口径一致。
- **`.desktop` 异步扫描与解析**（不再 spawn 子进程）：
  - 扫描目录（按 XDG 覆盖优先级从高到低，先出现者优先）：
    - `${XDG_DATA_HOME:-~/.local/share}/applications`
    - `~/.local/share/applications`
    - `$XDG_DATA_DIRS`（默认 `/usr/local/share:/usr/share`）下的 `applications`
    - Flatpak：`/var/lib/flatpak/exports/share/applications`、`~/.local/share/flatpak/exports/share/applications`
    - Snap：`/var/lib/snapd/desktop/applications`
  - 用 `fs.promises.readdir(dir, { withFileTypes: true })` 列出 `.desktop`（含符号链接解析），用 `fs.promises.readFile` 并发有限（如每次 20 个）读取文本，解析 INI 的 `[Desktop Entry]` 段：
    - 跳过 `Type` 存在且非 `Application` 的项、`NoDisplay=true`、`Hidden=true`；
    - `displayName` 优先取与系统 locale 匹配的 `Name[lang]`，否则 `Name`；
    - `id` 用相对该 applications 根目录的文件名（标准 desktop file ID 规则，子目录用 `-` 替换 `/`），常见顶层文件即 basename 去 `.desktop`；
    - 提取 `StartupWMClass`、`Exec`（保留原始串解析出可执行 basename：处理 `env VAR=...`、`/usr/bin/env` 前缀、去引号、忽略 `sh -c` 特殊情况下的内层命令 basename；剥离 `%f %F %u %U %i %c %k %d %D %n %N %v %m` 字段码）；
    - `InstalledApp.path` 填 `.desktop` 文件绝对路径（对齐 macOS 应用包路径语义，同时方便 `appNames.ts` 路径过滤直接工作）。
  - 缓存结果 30s，按目录 mtime 简单失效即可。
- **窗口 → 应用身份解析函数 `resolveWindowApp(windowId)`**：
  1. 一次 `xprop -id <windowId> _NET_WM_PID WM_CLASS _NET_WM_NAME _NET_WM_WINDOW_TYPE _NET_WM_DESKTOP_FILE _NET_WM_STATE WM_TRANSIENT_FOR _NET_WM_FRAME_EXTENTS`（单次进程拿全部属性，避免每个属性一次 spawn）；
  2. 若 `WM_TRANSIENT_FOR` 指向有效父窗口（模态对话框/子窗口），递归（限深 3）解析父窗口归属——使已授权应用弹出的对话框继承该应用的 `bundleId` 与 tier，不会把点击/输入卡死；
  3. 窗口类型 `_NET_WM_WINDOW_TYPE` 含 `DESKTOP` → 返回桌面 sentinel `{ id: DESKTOP_BUNDLE_ID, appName: 'Desktop' }`；含 `DOCK`/`PANEL`/`NOTIFICATION` 等桌面壳组件时按 shell 策略处理（点击 dock 图标启动应用是常见需求，可返回对应 shell 应用或允许点击不视作敏感窗口，文档固定一种行为：推荐把 dock/panel 归为桌面环境 sentinel，允许纯鼠标点击，但键盘 `type` 仍需前台为授权应用——或者归入桌面豁免后仍受键盘 frontmost 检查保护，测试覆盖）；
  4. `_NET_WM_DESKTOP_FILE` 存在且 basename 命中已安装 desktop → 返回该 `desktopId`；
  5. `WM_CLASS`（格式 `instance, class`，如 `"firefox", "Firefox"`）对照预建的 `StartupWMClass` 小写索引（同时尝试 desktopId 本身的小写匹配），命中返回 `desktopId`；
  6. `_NET_WM_PID` → `node:fs/promises.readlink('/proc/<pid>/exe')` 与 `readFile('/proc/<pid>/cmdline', 'utf8')`：取 exe 真实路径 basename 对照 desktop `Exec` 二进制 basename 索引（解决 `/usr/lib/firefox/firefox` 对应 `firefox.desktop`、`code` 启动器对应 `code.desktop` 的常见映射）；同时处理 Snap/Flatpak 包装进程：沿 `/proc/<pid>/cgroup` 或进程树（限深查父 PID，最多 4 层）查找真实应用 PID（避免所有 Flatpak 窗口 PID 都指向同一个 `bwrap`/`flatpak` 包装器而误匹配）；
  7. 都未命中：返回稳定 fallback `{ id: 'exe:' + exeRealpath, appName: comm 或 WM_CLASS instance }`。
- **`getFrontmostApp()`**：`xdotool getactivewindow` → `resolveWindowApp(windowId)`。若桌面环境没有激活窗口或报错，返回 `null` 时**不要在 Linux 放行输入**（Linux 全局桌面模式下 `runInputActionGates` 对 `frontmost === null` 应该 fail-closed 拒绝并提示激活已授权窗口，而不是像现有 macOS 分支 `if (!frontmost) return null` 那样放行——见 M1.2 注意点：为防桌面无窗口焦点场景全卡死，允许桌面 sentinel，但无焦点 `null` 在 Linux 应拒绝键盘动作或要求先 `open_application` 聚焦目标窗口）。
- **`getAppAtPoint(x, y)`（供 `appUnderPoint`，绝不移动鼠标）**：
  1. 读取 `xprop -root _NET_CLIENT_LIST_STACKING` 获得窗口 ID 列表（EWMH 定义从底到顶排列，反转后从顶到底遍历）；
  2. 批量/逐个过滤：跳过 `_NET_WM_STATE` 含 `HIDDEN`（最小化）、`_NET_WM_WINDOW_TYPE` 为 `TOOLTIP`/`SPLASH`（splash 可跳过避免挡命中）/`DROPDOWN_MENU` 之外的非普通窗，以及非 `IsViewable` 状态窗口；几何用 `xwininfo -id <wid>`（或 `xdotool getwindowgeometry --shell` 配合 frame extents 计算外框绝对矩形）得到左上角绝对屏幕坐标与宽高；
  3. 第一个满足 `originX <= x < originX + w && originY <= y < originY + h` 的顶层窗口即命中窗口：调 `resolveWindowApp` 返回 `{ id, appName }`；若是桌面背景（desktop 窗口矩形）则返回桌面 sentinel；
  4. 整条查询控制在合理超时内（如总预算 300–500ms；对栈序靠前的窗口优先命中即可快速返回，通常查 1–3 个窗口就能命中，很快），超时抛错使门控 fail-closed。
- **`openApp(bundleId)` 与窗口激活**：
  - 先在运行窗口列表中找解析后 `bundleId === target` 的普通窗口：有则直接置前（最小化先 `xdotool windowmap <wid>` 或 `wmctrl -i -b remove,hidden`），再 `xdotool windowactivate --sync <wid>`，立即返回，**不启动第二个实例**。
  - 未运行时按 `desktopId` 找到 `.desktop` 全路径启动：
    1. 优先 `gtk-launch <desktopId 或带 .desktop 的标准 desktop file ID>`（`gtk-launch` 本身接受 desktop file ID），检查退出码为 0 才视为启动成功（失败继续回退，**绝不无条件 return**）；
    2. 备选 `gio launch <desktopFilePath>`（`libglib2.0-bin`，GNOME/Ubuntu 标配）；
    3. 最后兜底解析 `Exec`（用安全的参数分词器处理双引号/转义并剥离字段码，不用 shell 拼接），用 `child_process.spawn(cmd, args, { detached: true, stdio: 'ignore', env: safeGuiEnv }).unref()` 启动，确保应用不会随本次 spawn 退出被带走；
    4. **删除 `xdg-open <裸 bundleId>` 的 fallback**（`xdg-open` 仅保留给真实文件路径或 `https://` URL 场景）；
  - 启动后轮询最多约 3–5s，按 `appIdentity` 查找属于该 `bundleId` 的新映射窗口并 `windowactivate --sync`，找不到则返回明确提示“已发送启动命令但未检测到窗口在前台，请截图确认”（不谎报窗口已在前台）。

**(6) 授权提示、分级与危险标记 Linux 化**

- `src/utils/computerUse/appNames.ts`：
  - `PATH_ALLOWLIST` 按平台动态包含 Linux 应用目录：`/usr/share/applications/`、`/usr/local/share/applications/`、`/var/lib/flatpak/exports/share/applications/`、`/var/lib/snapd/desktop/applications/`，以及 `homeDir` 下的 `.local/share/applications/`（传入 `homeDir` 拼接）和 Flatpak 用户导出目录；
  - `ALWAYS_KEEP_BUNDLE_IDS` 按平台增加 Linux 常见桌面 ID（如 `firefox`、`org.mozilla.firefox`、`google-chrome`、`chromium`、`org.chromium.Chromium`、`code`、`org.gnome.Nautilus`、`nautilus`、`org.kde.dolphin`、`org.gnome.Terminal`、`konsole` 等），避免排序截断导致常用应用不在 `request_access` 描述提示中。
- `packages/@ant/computer-use-mcp/src/deniedApps.ts`：
  - 在 `TERMINAL_BUNDLE_IDS` 中补 Linux 精确桌面 ID（`org.gnome.Terminal`、`gnome-terminal`、`org.kde.konsole`、`konsole`、`org.gnome.Console`、`kgx`、`xfce4-terminal`、`tilix`、`guake`、`xterm` 等）；在 `TERMINAL_NAME_SUBSTRINGS` 中只加**不会误伤普通应用的安全子串**（如 `'konsole'`、`'xfce4-terminal'`、`'lxterminal'`、`'tilix'`、`'guake'`、`'yakuake'`、`'terminator'`、`'xterm'`，不要把 `'st'` 这种两字符放进子串表）。这样 GNOME Terminal 得 `click` tier（禁键盘输入），Konsole/xterm 等不再因缺名字段掉进 `full` tier。
  - 在 `BROWSER_BUNDLE_IDS` 补常见 Linux 浏览器 ID（`firefox`、`google-chrome`、`chromium`、`org.chromium.Chromium`、`brave-browser`、`microsoft-edge` 等），双保险归入 `read` tier。
- `packages/@ant/computer-use-mcp/src/sentinelApps.ts`：
  - 增加 Linux 终端/IDE 桌面 ID（归入 `shell`）、文件管理器（`org.gnome.Nautilus`、`nautilus`、`org.kde.dolphin`、`dolphin`、`thunar` → `filesystem`）、系统设置（`gnome-control-center`、`org.gnome.Settings`、`systemsettings` → `system_settings`），使授权弹窗自动显示 `equivalent to shell access` 等警示。
- **改进 `ComputerUseApproval.tsx` 逐项选择**（基于 Linux 全局真实输入的安全补强）：
  - 当前组件（`src/components/permissions/ComputerUseApproval/ComputerUseApproval.tsx:123-156`）把所有 resolved 应用默认放进 `checked`，只提供 `Allow for this session` / `Deny` 两个选项，用户无法只勾选其中一部分（注释明写 `Per-item toggles are a follow-up`）。
  - 在 Linux 上把整个列表一键全开风险过高。建议本次把逐项勾选做出来（复用项目 `Select` 或 Ink 键盘上下选择 + 空格切换勾选状态，选中 `Allow` 时返回当前 `checked` 集合中的 `granted`），并将 `isSentinel` 或 `tier !== 'full'` 之外的危险/敏感项策略设为：sentinel 项（shell/filesystem/settings）**默认不勾选**，普通应用默认勾选但可单独取消。这样 Linux 用户授权时真正能控制只放行某一个应用，配合 M1 修好的白名单门控才有意义。

#### M2.5 `cua-driver` 内部桥接后端设计（X11 增强 + Wayland 主力）

**(1) 内部私有 MCP 会话（`src/utils/computerUse/drivers/cuaDriverClient.ts`）**

- 复用项目现有依赖 `@modelcontextprotocol/sdk`：
  - `import { Client } from '@modelcontextprotocol/sdk/client/index.js'`
  - `import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'`
  - （这两个导入路径与 `src/services/mcp/client.ts` 第 7、12 行完全一致。）
- **该 client 为宿主私有**，不走 `connectToServer` 的全局 MCP 连接流程、不写入 `AppState.mcpClients`、不向模型注册 `mcp__cua-driver-mcp__*` 工具。所有对 `cua-driver` 的 `callTool` 都由 `cuaDriverExecutor` 内部调用并做参数校验与结果转换。
- **二进制发现与版本兼容**：
  - 查找 `PATH` 中的 `cua-driver`（或 `settings.computerUse.cuaDriverPath` 指定路径）。
  - 执行 `cua-driver --version` 校验版本在已测试兼容区间内（常量化 `SUPPORTED_CUA_DRIVER_RANGE`，如首个适配版本锁定一个明确 minor/patch 区间），版本不兼容报 `driver_incompatible`。
  - 启动内部会话后立即 `listTools()`，校验适配器需要的底层工具名称确实存在；若某版本改名将给出明确不兼容提示而不是运行到一半报未知工具。
  - **不**在运行期静默 `curl ... | bash` 下载执行。用户安装方式写入文档（官方安装脚本或 GitHub Releases 指定版本下载核对 SHA256）；如果后续提供内置安装命令（如 `/computer-use install`），必须由用户显式触发并展示校验和结果。

**(2) 环境变量白名单与强制 `bounded` 权限**

- 子进程 `env` **严禁**简单 `...process.env` 全量继承。只白名单传入：
  `PATH`、`HOME`、`USER`、`LANG`、`LC_ALL`、`TMPDIR`、`DISPLAY`、`XAUTHORITY`、`WAYLAND_DISPLAY`、`XDG_SESSION_TYPE`、`XDG_CURRENT_DESKTOP`、`XDG_RUNTIME_DIR`、`DBUS_SESSION_BUS_ADDRESS`、`XDG_DATA_DIRS`，加上驱动所需的权限配置变量。
  - 明确剔除所有 `*API_KEY*`、`*TOKEN*`（Portal `restore_token` 除外——它由驱动自己存磁盘文件，不走环境变量透传）、`*SECRET*`、`ANTHROPIC_*`、`OPENAI_*` 等敏感变量，防止第三方二进制读取到 API 密钥或云端凭据。
- 强制设置驱动权限模式为 `bounded`（环境变量名以锁定版本 `cua-driver` `guides/permissions.mdx` 为准，文档核对名为 `CUA_DRIVER_PERMISSION_MODE=bounded`）：
  - 根据当前 `allowedApps` 和 `grantFlags` 生成 capability manifest（允许的应用清单、允许的点击/键盘/剪贴板动作类型、时限；manifest 具体 YAML/Rego 字段在实现时对照该锁定版本的 `permissions.mdx` schema 编写并写契约测试，**不凭猜测硬编码字段名**）；
  - manifest 写入 `mkdtemp` 目录下权限为 `0600` 的文件，路径传给驱动，approve 环境变量由宿主注入；
  - 绝不设 `standard` 或 `unrestricted`，也绝不传 `--dangerously-bypass-approvals`。
- **宿主授权与驱动 manifest 联动**：当 `request_access` 批准了新应用或新的剪贴板/系统快捷键 flag（`onAllowedAppsChanged` 触发后比较前后集合）时，标记内部 `cua-driver` 会话需重建；下一次执行动作前销毁旧 `cua-driver` 子进程并按新 manifest 重启（`request_access` 频率低，重启开销只在授权变化时发生一次）。这样即便未来宿主某处 gate 再出回归，底层驱动也会拒绝超出授权清单的应用与操作——**真正的双层纵深防御**。

**(3) 工具与坐标帧映射（`cuaDriverExecutor.ts`）**

实施时先阅读锁定版本 `cua-driver` 的 MCP 工具参考文档（仓库 `docs/content/docs/cua-driver/reference/mcp-tools/` 下 `click-and-type.mdx` 等）锁定参数名。适配映射原则：

- **显示器与截图**：
  - 截图调用底层 screenshot 工具（设置 JPEG 输出、目标尺寸参数），拿到返回的 `base64`（或文件路径转 Buffer）、`frame`（屏幕逻辑坐标区域：x/y/width/height）、`screenshot_frame` / `frame_scale`。
  - 若驱动返回的图已经满足 `API_RESIZE_PARAMS`（其默认桌面图 ≤ 约 1366/≤1568 且 ≤1.15MP，通常已满足），解码校验后直接作为我们的 JPEG 或按需要重编码为统一 JPEG quality，记录编码后真实 `width/height`；若图超出上限则由我们的 `image.ts` 预缩到 `targetImageSize`，同时把新的图宽高记为 `coordinate_space` 参数传给后续点击。
  - 填 `FrameContext`：`originX = frame.x`、`originY = frame.y`、`displayWidth = frame.width`、`displayHeight = frame.height`，`width/height` = 模型实际看到的编码图像素尺寸，`backendHandle` = 返回的 `capture_id`。这样 `scaleCoord` 在宿主侧算出的 `x/y`（屏幕逻辑坐标）天然与驱动的 `frame` 屏幕坐标系一致。
- **点击/移动/滚动/拖拽下发**：
  - 优先下发屏幕坐标系（驱动 `frame` 坐标）或同时传 `coordinate_space`（若传的是宿主图坐标），二者只选一种明确的约定并写注释与单测，**禁止混用两套坐标**。
  - 在单动作调用中带上对应的 `capture_id`（驱动支持时），让驱动拒绝基于陈旧画面的点击。
  - **`computer_batch` 与一次性 `capture_id` 的处理（关键落地细节）**：本仓库 `tools.ts` 明确承诺 `computer_batch` 内后续点击的坐标仍相对 **batch 前的全屏截图**；而 `cua-driver` 的 `capture_id` 若被设计为“每次截图后单次有效”，把 batch 开始时存的同一个 `capture_id` 连续发给第 2、3 个动作会被驱动判过期。适配器必须二选一正确处理：
    - **推荐**：模型侧坐标仍按 `lastScreenshot`（pre-batch 帧）由 `scaleCoord` 换算为屏幕坐标，下发给驱动时走屏幕坐标参数（不依赖单次消费截图句柄）；每次驱动动作后如果需要内部最新 `capture_id` 给驱动做防陈旧校验，由适配器内部刷新获取，但**宿主给模型的 `lastScreenshot` 保持不变**；
    - 同时宿主的逐动作 `runInputActionGates`（前台应用/窗口检查）照常在 batch 每个子动作前运行（这一点我们代码已支持），一旦中途弹出了非白名单窗口，batch 下一个动作在宿主层就被拦停。
- **前台应用与命中测试映射**：用驱动提供的窗口列表/活动窗口/窗口 at 点接口返回的 `pid` / 窗口几何，在宿主侧复用 `appIdentity.ts`（`.desktop` ID 解析逻辑）归一成统一的 `bundleId`。不要让 `cua-driver` 自己的应用标识和我们的 `listInstalledApps` 各自为政。
- **键鼠能力缺口映射**：确认驱动的 mouse down / mouse up / key down / key up / hold 语义是否支持独立按下与释放；若其高层 click/drag 工具不暴露独立 down/up，则映射到其底层输入原语（或该后端下禁用 `left_mouse_down` 等工具并在能力元数据中声明——优先确认驱动原语支持，Rust X11/Wayland 层有完整 press/release 原语，通常上层有对应接口）。**原则：不支持的方法明确报 `feature_unavailable`，绝不空操作假成功。**

**(4) 生命周期、超时与沙箱 env 保护**

- 所有 `client.callTool` 包一层显式超时（如动作 10s、截图 15s），并用宿主 `AbortSignal`（从 `ToolUseContext.abortController` 经由 overrides `isAborted`/signal 传递）联动取消。超时后清理/重启内部 client，最多自动重试一次连接初始化，再失败返回 `driver_unavailable`。
- 子进程关闭流程复用项目 `src/services/mcp/client.ts:1437-1463` 已验证的经验（源码注释指出 `StdioClientTransport.close()` 只发 abort signal，很多 MCP 服务不会自动退出）：获取 `stdioTransport.pid`，先 `SIGINT` → 定时轮询进程存活（总窗口如 1–2s）→ 未退出发 `SIGTERM` → 仍未退出 `SIGKILL`，并 `client.close()` 关闭流防止句柄泄漏。
- 通过 `registerCleanup`（`src/utils/cleanupRegistry.ts`）注册进程退出清理，确保 CLI 正常退出、Ctrl+C 退出时 `cua-driver` 子进程一定被回收。进程退出后它持有的 Portal 会话/远控 lease 也随连接断开由 OS/驱动释放（与 Grok daemon 停 helper 释放 lease 同理）。
- **进程生命周期与输入状态生命周期分离**：`cua-driver` 子进程可以跨 turn 常驻以复用 Portal 授权会话（避免每轮都弹系统 Portal 授权框），但每个 turn 结束时依然要执行 M1.5 的 `releaseAllInput` 与剪贴板恢复。

**(5) 系统密码框 / 鉴权窗口硬保护（补驱动盲区）**

- 在 `toolCalls.ts` 的 `runInputActionGates` 最前面（拿到 frontmost 或即将命中窗口后）增加系统敏感窗拦截（所有平台统一策略，Linux 重点实现）：
  - 检测窗口属性或 AT-SPI 特征是否属于：系统锁屏（screen lock / lock screen）、polkit 鉴权代理（`polkit-gnome-authentication-agent`、`polkit-kde-authentication-agent`）、pinentry、GNOME Shell 模态系统鉴权弹窗（窗口属主进程 `comm` 为 `gnome-shell` 且窗口 `_NET_WM_WINDOW_TYPE` 为 `DIALOG`/`MODAL`，或 AT-SPI `alert`/`dialog` 角色且名称/文本匹配 `Authentication Required`/`需要身份验证`/`密码` 等关键词集合）。
  - 命中时**不执行任何鼠标或键盘事件**，返回 `isError: true`（`error_kind: 'requires_user_input'`）：“检测到系统安全验证/锁屏窗口，为防止截获或注入凭据，Computer Use 已暂停输入。请用户本人完成验证后再继续。”
  - 该拦截不受 `bypassPermissions`、自动批准模式或 `systemKeyCombos` 授予影响（借鉴 Codex `codex_requires_user_input` 不可被 Full Access 跳过的硬标志设计）。

---

### 阶段 M3：Wayland 支持矩阵、AT-SPI 语义操作与沙箱隔离模式

#### M3.1 Wayland 能力矩阵与用户预期管理

**主路径**：`cua-driver`（XDG Portal + PipeWire 截图，Portal RemoteDesktop/libei 或合成器原生协议输入，`restore_token` 持久化）。宿主不重复造 Wayland EIS 轮子。

- **首次授权交互**：Wayland 下第一次建立 Portal ScreenCast/RemoteDesktop 会话时，桌面会弹出系统级“共享屏幕/远程控制”授权对话框（GNOME 的分享弹窗、KDE 的 Portal 授权窗）。我们的工具结果或预检提示应明确告诉模型与用户：*“请在系统弹出的屏幕共享/远程控制对话框中选择要共享的显示器并点击允许”*；同时模型不能在授权未完成的阻塞阶段盲发鼠标键盘（驱动层 `cua-driver` 会阻塞等待 Portal `Start` 返回 `Response`，适配器超时设为 15–30s 并在超时时提示用户检查是否有未点击的系统授权弹窗）。
- **启动预检上报支持级别**：根据 `XDG_CURRENT_DESKTOP` / `XDG_SESSION_DESKTOP` / 桌面版本探测结果，在 `ReadinessResult` 和 `list_granted_applications` 输出中报告能力等级：
  - `full`（当前组合器配置在验收矩阵中通过截屏 + 前台输入 + 坐标换算）
  - `partial`（例如仅焦点窗口输入、或需用户配合开启 GNOME WinRects 扩展才有准确窗口矩形；`reason` 明确写出限制）
  - `unsupported`（未测通或已知不支持的组合，明确拒绝并建议切换到 X11 会话或使用沙箱模式）。
- **初始支持矩阵表（写进 `docs/features/computer-use.md`，实测一行更新一行，严禁未测先标 ✅）**：

| 桌面 / 合成器 | 会话类型 | 底层通道 | 截屏 | 键鼠输入范围 | 窗口几何/多屏 | 状态与前置条件（实施 M3 时逐项实机填写） |
|---|---|---|---|---|---|---|
| 通用 X11 桌面（Xorg / mutter / openbox / KDE X11 等） | X11 | `local-x11`（xdotool/scrot/xprop/xrandr）或 `cua-driver` | 支持 | 全局 X11 输入（受宿主前台/命中门控） | `xrandr --listmonitors` 支持多屏与负偏移 | 本方案 M2 目标完整支持 |
| Ubuntu GNOME 46+（如 Ubuntu 24.04） | Wayland | `cua-driver`（Portal ScreenCast/RemoteDesktop + GNOME 接口） | Portal PipeWire（首次弹窗授权） | 以 Portal 授权会话与 libei 能力为准 | 窗口矩形依赖 GNOME WinRects 助手扩展（按 cua-driver 文档配置） | M3 实机验收后标级；未装 WinRects 时标 `partial` 并写明限制 |
| KDE Plasma 6.1+ / 6.6+ | Wayland | `cua-driver`（Portal + KWin `ScreenShot2` / libei） | Portal / KWin 截图 | libei 焦点/会话内输入（后台无焦点输入受限） | KWin 接口 | M3 实机验收（Plasma 6.1 以下 `Notify*` 兼容性另核） |
| Sway / wlroots 系 | Wayland | `cua-driver`（`wlr-screencopy` / 原生协议） | wlr-screencopy | 合成器协议/虚拟输入，遮挡窗口后台输入被拒 | 合成器 IPC | M3 实测填写 |
| niri | Wayland | `cua-driver`（原生协议 + AT-SPI 兜底） | 原生协议 | niri 无 libei 时后台原始输入拒绝，优先 AT-SPI | niri IPC | 明确标注后台限制，不谎报全后台支持 |
| Hyprland | Wayland | `cua-driver` | 原生/portal | 按当前驱动版本矩阵 | Hyprland IPC | 默认标 `Experimental` 直至矩阵测试通过 |
| WSL（WSLg） | WSL / XWayland | `local-x11`（仅显式 opt-in） | 仅 XWayland 子集 | 仅 XWayland 窗口 | XWayland `xrandr` | 默认关闭，显式 `allowWsl` 后按实验性功能开放 |

- **纯 TS Portal `Notify*` 补充路径（可选、非首期必需）**：如果希望无 `cua-driver` 二进制也能在 GNOME/KDE Wayland 做有限控制，可基于纯 TS D-Bus（参考 `@intentic/desktop-automation` 的零原生 socket D-Bus 客户端实现，避免 `dbus-next` 的原生 `usocket` 依赖与 `Response` 信号竞态——先订阅预测的 `handle` 路径再发方法调用）实现 `RemoteDesktop` `Notify*`。但必须向用户明示“仅支持向已授权会话/焦点窗口投递输入”，不支持 libei EIS 的全部能力。建议作为 M3 之后的增强项，不在首期阻塞交付。

#### M3.2 AT-SPI 语义优先能力开放

**目标**：给模型“按名字/角色点按钮、向输入框设文本”的工具，减少像素坐标漂移，并在 Wayland 下实现免焦点、后台可用的部分操作。

1. **能力声明**：`ComputerExecutorCapabilities` 增加可选 `accessibilityActions?: boolean`；当 Linux 后端确认 AT-SPI 可用（`at-spi2-core` 总线可连且至少能查询桌面应用树）或 `cua-driver` 提供对应 AT-SPI 工具时为 `true`。
2. **工具暴露**：修改 `packages/@ant/computer-use-mcp/src/tools.ts` 中 `click_element`、`type_into_element` 的条件：目前只在 `caps.platform === 'win32'` 时返回；改为 `(caps.platform === 'win32' || (caps.platform === 'linux' && caps.accessibilityActions === true))`。注意不要把 Windows 专属的 `window_management` / `virtual_mouse` 等一并开放给 Linux。
3. **handler 分发与安全门控**：M1 已为 `handleClickElement`/`handleTypeIntoElement` 加上权限检查；在本阶段把参数与分发平台化：
   - 保留并调用 `adapter.executor.clickElement` / `adapter.executor.typeIntoElement`（接口已在 `packages/@ant/computer-use-mcp/src/executor.ts:205-214` 定义），由 Linux `ComputerExecutor` 适配到 AT-SPI（`cua-driver` 的元素动作接口，或纯 TS AT-SPI `doAction`/`setValue`）。
   - 把 `by name/role` 的旧参数模式与 `ref`（带 `snapshot_id` 的元素引用）结合：支持模型传上一次无障碍树返回的元素 ID，避免同名按钮点错；旧的 `name`/`role` 查找保留但限定在当前授权目标窗口内搜索。
   - **权限检查不可少**：执行元素动作前同样检查目标窗口所属 `bundleId` 是否在 `allowedApps` 且 `tier` 满足键盘/鼠标级别（对 `click` tier 终端，`type_into_element` 属于文本注入也必须拒绝！不能因为走无障碍设值就绕过 `click` tier 禁打字规则——这是极易忽视的安全等价性：`setValue` 输入命令到终端等价于键盘输入，必须按 `actionKind: 'keyboard'` 检查 tier）。
4. **AT-SPI 观测信息与上下文预算**：
   - 不在每次截图都附带整棵桌面 AT-SPI 树（噪音大、Token 爆炸，Windows 也只在 HWND 绑定时附带）。Linux 在提供元素工具时：
     - 新增只读工具 `get_ui_elements`（或复用 `accessibilityText` 按需附在指定窗口截图里，推荐新增明确的只读工具 `get_ui_elements`，参数 `window?: string` 指定窗口名/ID，默认取当前已授权的前台应用窗口），返回按目标窗口过滤的紧凑文本树；
     - 过滤只包含 `visible && showing` 且与交互相关的角色（button、entry、menu item、check box、link、combo box、tab、list item 等，辅以 label/静态文本适度上下文），记录屏幕绝对 bounds 供参考；
     - 限制深度（如 20 层）、最大节点数（如 300 个）、最大输出字符（如 24KB，超出分页或截断并标注剩余节点数），参考 Kimi 的“树 diff/分页”思路；
     - 每个节点分配本次快照内唯一的短 `ref`（如 `e12`），服务端缓存 `snapshotId → { ref → AT-SPI 引用/element_token, windowBundleId, createdAt }`；新快照生成后旧 `ref` 立即失效，工具返回明确“元素引用已过期，请重新获取 UI 元素”（学 Kimi 的 `snapshot_id` 与 DSH 的 `element_token` 失效机制）。
   - 纯 TS 直连 AT-SPI 时的实现纪律（若未来不依赖 `cua-driver` 自己实现 AT-SPI）：先读环境变量 `AT_SPI_BUS_ADDRESS`，为空才 D-Bus 调 `org.a11y.Bus` 的 `GetAddress`；单次请求设超时（如 500ms），批量属性读取而不是逐字段串行 await 数百次 D-Bus 往返；过滤掉不可见节点再截断数量。
5. **中文与非 ASCII 输入**：AT-SPI 的 `setValue`/`replaceText` 对原生 GTK/Qt 文本框非常高效，但自绘编辑器（部分 Electron/Java/Web 画布）不支持，失败时自动回退到 M1/M2 已实现的 `viaClipboard`（`xclip` + `ctrl+v`）粘贴路径。

#### M3.3 沙箱 / 隔离桌面运行模式（强烈推荐用于不可信环境）

针对安全风险或用户不想让自己真实桌面被点乱的场景，提供两种明确隔离模式：

1. **本地/远程容器 Xvfb 模式（自包含，复用 `local-x11`）**：
   - 提供官方 Dockerfile / 启动脚本（放在 `docker/computer-use/` 或文档化命令），基于 Ubuntu 安装：`xvfb` `openbox`（或 `mutter`）`xdotool` `scrot` `xclip` `imagemagick` `wmctrl` `x11-utils` `at-spi2-core` `dbus-x11` `python3` `python3-tk`（供测试应用），可选 `x11vnc` `tint2` 方便人通过 VNC/noVNC 实时观看。
   - 容器内启动脚本：创建 `XDG_RUNTIME_DIR`（权限 0700）→ 启动 `dbus-daemon`（session bus）→ 启动 `Xvfb :1 -screen 0 1280x800x24 -dpi 96` → 启动窗口管理器 → 启用 AT-SPI 环境变量（`GTK_MODULES=gail:atk-bridge` 视 GTK 版本而定）→ 在容器内运行 `claude`（`DISPLAY=:1`、`XDG_SESSION_TYPE=x11`）。
   - 此时 `local-x11` 直接操作容器里的独立桌面，**完全不碰宿主机真实桌面、鼠标和键盘**。模型分辨率就是 Xvfb 的 `1280x800`（在我们 `targetImageSize` 下验证是否超限：1280×800 tokens 为 `46×29=1334 ≤ 1568`，不超 API 阈值，无需二次缩放，坐标 1:1 极准！）——选 `1280×800` 或 `1024×768` 作默认沙箱分辨率可以顺带绕开服务端二次缩放问题。
2. **`cua` 沙箱模式（进阶可选）**：若用户安装了 `cua` CLI，也可研究桥接 `cua mcp --sandbox`（Docker+gVisor、QEMU 后端），底层同样走宿主内部桥接与门控，只是目标显示在沙箱 VM 内。首期优先第 1 种容器 Xvfb 模式（依赖少、纯自研可控、便于写 CI E2E）。

---

### 阶段 M4：去重、文档同步、发布产物与上游回馈

1. **清理旁路死代码**：
   - 用 Grep 全仓确认 `@ant/computer-use-input` 与 `@ant/computer-use-swift` 除 macOS `requireComputerUseInput`/`requireComputerUseSwift`（darwin 分支）外没有地方依赖其 linux 导出后，删除 `packages/@ant/computer-use-input/src/backends/linux.ts` 和 `packages/@ant/computer-use-swift/src/backends/linux.ts`，并从两包 `index.ts` 去掉 `process.platform === 'linux'` 分支（恢复其注释声称的“macOS（及既有 win32 历史）原生包装；跨平台走 `src/utils/computerUse/platforms/`”一致行为）。
   - 注意 `packages/@ant/computer-use-mcp/src/executor.ts` 的 `ComputerExecutorCapabilities` 与 `tools.ts` 保留 `platform: 'linux'`（工具构建确实需要），不受影响。
2. **文档与配置同步**：
   - 重写 `docs/features/computer-use.md`：去掉“已完成”与“❌ 需新建”并存段落，更新为用户真实可操作的安装说明、支持矩阵（X11 / Wayland 分桌面）、权限与安全模型说明、沙箱模式教程、故障排查（`environment_not_ready` 含义、Wayland 授权弹窗位置、`--computer-use-mcp` 限制）。
   - 修正 `docs/extensibility/mcp-protocol.mdx`（平台门控描述、`--computer-use-mcp` 行为）。
   - 修正 `AGENTS.md`（及根目录 `CLAUDE.md` 如内容一致）里不存在的 `bun run test:all` / `bun run health` 描述，与 `package.json` 真实脚本对齐（或评估补上对应 script，两者取其一并保持一致）。
   - 更新 `README.md` 的 Computer Use 一行，附诚实支持矩阵链接。
3. **Feature Flag 与工作区规范自检**：
   - 保留 `import { feature } from 'bun:bundle'` 的 `feature('CHICAGO_MCP')` 原样，只放在 `if` 条件或三元表达式中；新增的用户级启用/关闭逻辑放在 `gates.ts` 普通函数里，不绕过 feature flag，也不在 `cli.tsx` 重定义 `feature`。
   - 生产代码零 `as any`（`common.ts` 原有的 `as any` 在 M1 清掉；`hostAdapter.ts` 的 macOS `(cu as any).tcc` 可保留原样避免扩大无关改动，或按类型守卫收窄）；联合类型用类型守卫收窄。
4. **双运行时与双构建产物验收**：
   - 运行 `bun run build`（`build.ts`）与 `bun run build:vite`（发布 `prepublishOnly` 用的是 `build:vite`，两条都必须通过）。
   - 在 Linux X11 图形会话中分别用 `bun dist/cli-bun.js`（Bun）与 `node dist/cli-node.js`（Node）跑冒烟：预检通过、`request_access` 能列出 Linux 应用名、`screenshot` 返回有效 JPEG、`mouse_move`/`left_click` 落到正确坐标、Ctrl+C 或 turn 结束后无残留按键和子进程。
   - 加一个 CI/检查脚本防回归：grep 检查 `src/utils/computerUse/platforms/` 与 `src/utils/computerUse/executorCrossPlatform.ts` 中不得出现 `Bun.spawn`、`Bun.spawnSync`、`Bun.file(`（可作为测试用例读取源码断言，或 CI shell 检查，简单有效）。
5. **上游回馈策略（拆小 PR，避免巨型混合 PR）**：
   - **上游 PR-A（安全修复，跨平台，最高价值）**：M1 的门控解耦、非空白名单、Windows 绑定工具门控补齐、`platform` 加 `'linux'` 与 `BLOCKED_LINUX`、非 ant 关闭开关、Plan 模式拦截、`--computer-use-mcp` fail-fast，附无头单测。直接闭环上游 #137 和 #145 评审里遗留的 Critical/Major 评论，且不依赖 Linux GUI 即可评审验证。
   - **上游 PR-B（Linux X11 后端重写）**：M2 的 `local-x11` + 统一接口调整（含 Win32 `mouseButton` 下沉）+ Linux 应用身份/`appNames`/`sentinelApps` 适配 + 单测与 Xvfb E2E 测试脚本。明确写明在 Ubuntu X11 实机/Xvfb 验证过的测试项，未测项不打勾（吸取 #98 Linux 项未测却合并三平台标题的教训）。
   - **上游 PR-C（可选 `cua-driver` 桥接 + Wayland/AT-SPI）**：默认关闭 opt-in（参考 DSH 实验包默认关闭、Kimi `platforms` 按平台过滤的成熟做法），附锁定 `cua-driver` 版本区间和逐桌面实测矩阵。
   - 提交信息遵循仓库 Conventional Commits（如 `fix: 修复 Computer Use 非 macOS 平台授权门控绕过`、`feat: 实现 Linux X11 Computer Use 完整后端`）。

---

## 7. 测试与验收方案

### 7.1 测试规范遵守（依据仓库 AGENTS.md）

- 框架 `bun:test`，命名 `describe("...")` + `test("...")`（英文描述）。
- 单元测试就近放在模块旁 `__tests__/<module>.test.ts`（如 `src/utils/computerUse/__tests__/gates.test.ts`、`packages/@ant/computer-use-mcp/src/__tests__/toolCallsLinuxGates.test.ts`）；集成测试放 `tests/integration/`。
- **Mock 规则严格执行**：
  - 门控测试**不 mock 被测门控函数本身**，而是构造记录调用的假 `ComputerExecutor` / `ComputerUseHostAdapter`（真实调用 `handleToolCall` 跑门控纯逻辑，我们此前的审计脚本已证明这种方式完全可行且极快）。
  - 有副作用的日志模块统一用共享 mock：`import { logMock } from "../../../../tests/mocks/log"` + `mock.module("src/utils/log.ts", logMock)`，`debug.ts` 同理用 `tests/mocks/debug.ts`（相对路径按测试文件位置调整，模块 key 与源码实际 import 路径规则保持一致，统一用 `.ts` 扩展名 + `src/*` 别名规则，不重复 mock 同一模块）。
  - 外部命令执行通过注入依赖接口（让 `local-x11` 接受可选的 `runText`/`runBinary` 执行函数参数或模块级可替换 runner，生产默认用真实 `exec.ts`，测试传假 runner 记录 argv 并返回 fixture 字符串）——这样比大范围 `mock.module` 更干净，也遵守“只 mock 有副作用依赖链”的原则。
  - 生产代码禁止 `as any`；测试 mock 数据类型不全时用 `as unknown as SpecificType` 或测试允许的 `as any`。

### 7.2 分层测试矩阵

#### A. 纯单元测试（无 X Server 即可跑，CI 默认必跑）

1. **安全门控回归测试（`toolCalls` Linux 配置：`capabilities = { platform: 'linux', screenshotFiltering: 'none', inputIsolation: 'global_desktop' }`）**：
   - `allowedApps: []` 时：`left_click`/`right_click`/`type`/`key`/`hold_key`/`scroll`/`left_click_drag`/`left_mouse_down`/`left_mouse_up`/`screenshot`/`zoom`/`computer_batch` 全部返回 `isError: true` 且错误类型为 `allowlist_empty`（或授权类错误），断言假 executor 上 `click`/`type`/`key`/`scroll`/`mouseButton`/`screenshot` **调用次数为 0**。
   - 只授权 `read` tier Firefox：对 Firefox 的 `left_click` 按 tier 拒绝；对其他已授权 `full` tier 应用前台时如果命中测试落在 `read` 窗口也拒绝（`runHitTestGate` 生效）。
   - 授权 `click` tier 终端（如 Konsole）：`type`、`key`、`hold_key`、`type_into_element`（设值到终端）均被拒绝（返回 `tier_insufficient`），纯左键点击在前台和命中都匹配该终端时通过。
   - 前台是未授权应用（如密码管理器/其他终端弹出窗口）时，所有输入拒绝（`app_not_granted`）且 executor 输入调用为 0；`getFrontmostApp` 返回 `null`（无焦点）在 Linux 全局模式下键盘输入拒绝。
   - 命中测试 `appUnderPoint` 抛错（模拟 X11 查询超时）时，动作 fail-closed 返回 `executor_threw` 且不执行点击。
   - 点击修饰键 `text: "alt+f4"`、`text: "q"` 返回 `bad_args`（拒绝非修饰键 token）；`text: "ctrl+shift"` 合法。
   - 坐标越界：`coordinate: [99999, 10]` 超过 `lastScreenshot.width` 时返回 `bad_args` 且不点击。
   - `systemKeyCombos` 未授予时，`key` 与 `hold_key` 的 Linux 黑名单组合（如 `alt+f4`、`super+l` / `meta+l`）返回 `grant_flag_required`；授予后通过门控。
   - **Plan 模式**：`permissionMode: 'plan'` 时所有副作用工具拒绝、executor 调用为 0；`permissionMode: 'bypassPermissions'`（或上下文 mode 为 bypass）时非白名单应用依然拒绝。
   - **Windows 绑定工具回归**：未授权绑定目标或 `click` tier 时调用 `type_into_element`/`virtual_keyboard`/`prompt_respond` 被拒绝。
2. **剪贴板保护测试**：
   - `syncClipboardStash` 首次进入 `click` tier 暂存原剪贴板 `"user-secret\n"`（含换行，验证不被 trim），随后每次动作前写 `""` 清空；离开 `click` tier 后恢复原剪贴板；模拟 `cleanupComputerUseAfterTurn` 时调用 `releaseAllInput` 并恢复 stash。
   - `typeViaClipboard`：正常路径断言调用顺序为 `write(text)` → `read`（校验相等）→ `keys(['ctrl','v'])` → `write(saved)`；模拟粘贴中抛错，断言 `finally` 依然恢复原剪贴板；模拟写后读回不一致，断言**没有**发送 `ctrl+v`。
3. **跨平台执行器输入原语单测（mock `platform.input`）**：
   - `left_mouse_down`/`left_mouse_up` 在 Linux 调用 `platform.input.mouseButton('left','press'/'release')` 并维护状态；`drag` 调用顺序包含 press → 多次 move → `finally` release（中途 move 抛错也 release）；`scroll` 先 `moveMouse(x,y)` 后滚轮；`holdKey` 抛错时逆序 release。
   - 共享层无 `Bun.*` 检查：读取 `platforms/` 与 `executorCrossPlatform.ts` 源文件断言不含 `Bun.spawn` / `Bun.file(`（防回归测试）。
4. **Linux 解析器与身份映射纯函数测试（用录制 fixture）**：
   - `xrandr --listmonitors` fixture：包含主屏 `+*DP-1` 与非主屏负偏移（如 `+HDMI-1 ... -1920+0` / `+-1920+0`）、不同物理 mm 字段，断言解析出的 `originX`（含 `-1920`）、`originY`、`isPrimary`、`label` 全部正确；解析失败时抛错而非返回 `1920×1080`。
   - `xrandr --query` 回退 fixture 同样覆盖负偏移。
   - `.desktop` 文件 fixture：含 `Name=...` 与 `Name[zh_CN]=...`、`NoDisplay=true`、`Hidden=true`、`StartupWMClass=...`、带引号和 `%U`/`%f`/`%i`/`%c` 的 `Exec=`、`env` 前缀、Flatpak `Exec=/usr/bin/flatpak run ...` 条目，断言解析字段与过滤准确。
   - `resolveWindowApp` fixture 测试匹配优先级：`_NET_WM_DESKTOP_FILE` → `WM_CLASS` 对 `StartupWMClass` → `Exec` basename 对 exe basename → `exe:` 稳定 fallback；测试对话框 `WM_TRANSIENT_FOR` 指向父窗口时归父应用 `bundleId`。
   - 命中测试几何测试：给假窗口栈（顶层小窗覆盖底层大窗一部分、含桌面 background 窗和最小化窗），断言 `(x,y)` 落在重叠处返回顶层窗口，落在空白处返回桌面 sentinel。
   - 命令构建测试：`typeText('-rf /')` 的 argv 中 `--` 出现在文本之前；`click` 修饰键异常释放；按键 keysym 映射（`return`/`enter`/`pageup`/`super`/`+`）。
5. **截图缩放与坐标一致性测试**：
   - 生成各种尺寸的测试 PNG Buffer（如 1920×1080、2560×1440、3840×2160、1024×768、1280×800）送入编码函数：断言输出为有效 JPEG（`FF D8` 头），解码 metadata 的宽高严格等于返回的 `width/height`，且满足 `targetImageSize` 像素与 token 约束（`nTokensForImg <= 1568` 且长边 ≤ 1568）。
   - 断言对返回帧中心像素坐标 `(width/2, height/2)` 应用 `scaleCoord`（导入 `_test.scaleCoord`）后得到屏幕逻辑中心 `originX + displayWidth/2`（误差 ≤1px）；对不同显示器 origin（含负 origin）同样验证。这样彻底杜绝“预缩放漏做导致比例算成 1”的回归。

#### B. `cua-driver` 内部桥接契约测试（无需真实桌面）

- 写一个测试用 fake MCP server 脚本（Node/Bun 小脚本，用 `@modelcontextprotocol/sdk` 的 `Server` + `StdioServerTransport` 即可，测试结束后自动关闭），在测试里把 `cuaDriverClient` 的命令指向 `process.execPath`/`bun` 执行该脚本（传入测试专用 env）：
  - 断言宿主传给子进程的 env **不含**测试预先设置的假 `ANTHROPIC_API_KEY`（验证 env 白名单）；
  - 断言子进程 env 中权限模式为 `bounded` 而非 `standard`/`unrestricted`，且 manifest 文件权限为 `0600`、内容只包含测试授权应用；
  - 断言 `allowedApps` 变更触发内部 client 重建并刷新 manifest；
  - 断言 fake server 收到截图坐标请求时 `coordinate_space`（或屏幕坐标）与宿主返回帧一致；模拟 `capture_id` 过期/第二次 batch 动作时验证适配器不会把已消费句柄硬塞导致报错（验证内部刷新/屏幕坐标策略）；
  - 模拟子进程挂起不响应 RPC（超过设定测试短超时）时适配器按时返回 `driver_unavailable` 并杀掉子进程；模拟关闭时 `close()` 后子进程能被 SIGINT→SIGTERM/SIGKILL 正常回收（记录退出码/信号确认无残留）。

#### C. Xvfb 真实 GUI 端到端测试（隔离虚拟屏，不碰开发机桌面）

- 位置：`tests/integration/computer-use-linux.test.ts`，仅当环境变量 `CU_E2E_X11 === '1'` 或检测到 `xvfb-run` 可执行时运行（CI 无环境时 `test.skip`，不伪装通过）。
- E2E 环境依赖（文档写明）：`xvfb` `openbox`（或 `mutter`）`xdotool` `scrot` `xclip` `xrandr`(`x11-xserver-utils`) `xprop`(`x11-utils`) `wmctrl` `at-spi2-core` `python3` `python3-tk`（用于运行一个确定性的 Tkinter 测试窗口）。
- 测试脚本启动一个独立 `Xvfb :99 -screen 0 1280x800x24 -dpi 96` + `openbox`，设置子环境 `DISPLAY=:99`，启动一个临时写入 `/tmp/cu-e2e-xxx/` 的 Tkinter 测试应用，包含：
  - 一个按钮（每点一次把计数 +1 写入状态文件）；
  - 一个多行 `Text` 文本框（内容变化写入状态文件）；
  - 一个可拖动的滑块/色块（位置写入状态文件）；
  - 另启动**第二个未授权窗口**（不同标题/不同测试进程，独立状态文件记录它被点击或收到文字的次数）。
- 通过宿主内部绑定或 `handleToolCall`（使用真实 `local-x11` executor）按顺序验证：
  1. **Readiness 通过**：预检返回 `ready: true, backend: 'local-x11', sessionType: 'x11'`。
  2. **授权流程**：构造 `onPermissionRequest` 自动按策略返回（测用户允许部分应用 vs 拒绝全部两种分支）。拒绝全部时 `left_click`/`type` 在真实 Xvfb 上也被拦截，未授权窗口计数保持 0。
  3. **截图与中心点击精度**：`screenshot` 返回非空有效 JPEG，尺寸符合 `targetImageSize`；根据按钮在窗口中的屏幕位置换算成模型图像素坐标发送 `left_click`，断言按钮计数恰好 +1（验证 1:1 或缩放比映射准）。在 1920×1080 虚拟屏（再跑一组 `-screen 0 1920x1080x24`）同样测中心按钮点击 +1，验证高分辨率预缩放下坐标换算仍准。
  4. **拖拽与鼠标按下**：`left_click_drag` 拖动滑块，断言位置状态文件数值发生预期方向变化（不再是原地不动）；`left_mouse_down` → `mouse_move` → `left_mouse_up` 完成一次按住移动释放并断言窗口/选择状态变化。
  5. **中文与多行输入**：授予 `clipboardWrite` 后 `type` 输入 `"第一行中文\n第二行 abc"` 到多行 `Text`，断言文本完全相等，剪贴板原有内容在粘贴后被恢复（`xclip` 读回校验）；模拟输入中途 throw 也恢复剪贴板。
  6. **门控真实生效**：目标应用已授权时，`xmessage` 或第二个未授权窗口抢占前台（`xdotool windowactivate`）后立刻发 `type`/`key`，断言被 `app_not_granted` 拦截，未授权窗口没有收到字符。
  7. **失败路径不返回旧图/空图**：临时把子环境 `PATH` 改为不含 `scrot`（或模拟 `DISPLAY` 指向不存在的 `:98`）再调 `screenshot`，断言返回 `isError: true` 且 content 中**没有任何 image block**。
  8. **现场清理**：人为制造一次 `key('shift','press')` 或 `mouseButton('left','press')` 不配对释放的异常/中断，触发 `cleanupComputerUseAfterTurn` 后用 `xdotool`/`python-xlib` 或测试探针确认修饰键/鼠标键均处于未按下状态，剪贴板恢复用户原值，`computer-use.lock` 已释放，Xvfb 与测试子进程全部退出。

#### D. Wayland 真机验收清单（M3 手工/半自动矩阵）

CI 很难真实模拟带用户交互授权的 GNOME/KDE Portal 弹窗，因此 Wayland 验收采用**明确记录的真机/虚拟机矩阵**（Ubuntu GNOME、Fedora GNOME、KDE Neon/Kubuntu、Sway/niri 虚拟机或真机）：

- 每个组合记录：发行版版本、桌面与版本、`cua-driver` 版本、是否安装 GNOME WinRects 助手、Portal 后端包版本。
- 勾选前必须实测通过：① Portal 首次弹窗授权与 `restore_token` 二次免弹窗（若支持）；② 单屏/双屏截图无黑图且尺寸与 `FrameContext` 一致；③ 点击截图中心目标按钮落点准确（含缩放 100%/125%/150% HiDPI 场景——HiDPI 缩放下逻辑坐标与 PipeWire 物理流像素比例是重点实测项！）；④ 中文输入；⑤ 系统密码弹窗出现时工具拒绝注入；⑥ Ctrl+C 中断后松开所有按键。
- 只有通过的组合才在文档支持矩阵里标 `Supported`，部分通过的标 `Partial` 并写明限制，其余标 `Experimental` 或 `Unsupported`。这一步是防止重蹈上游 #98/#145 覆辙的关键流程约束。

#### E. 类型、Lint、构建与规范检查命令

在升级 Bun ≥ 1.3.0 并执行 `bun install` 后运行：

```bash
bun run typecheck                       # tsc --noEmit，必须 0 错误
bun run lint                            # biome lint .
bun test packages/@ant/computer-use-mcp/src/__tests__
bun test src/utils/computerUse
bun test tests/integration/computer-use-linux.test.ts   # 无 CU_E2E_X11 时跳过；开启环境后运行
CU_E2E_X11=1 bun test tests/integration/computer-use-linux.test.ts
bun run build                           # build.ts（Bun.build）
bun run build:vite                      # vite build && post-build（npm 发布实际使用的管线）
```

---

## 8. 实施完成后的 Linux 依赖安装清单（供文档同步使用）

> 以下是本方案落地后各模式需要的组件（当前未修复版本仍需按第 1 轮审计的命令安装，但修好前不建议使用）。

### 8.1 `local-x11` 纯 TS 内嵌 X11 后端

| 用途 | Debian / Ubuntu apt 包 | 对应命令 | 必要性 |
|---|---|---|---|
| 键鼠模拟、活动窗口、窗口操作 | `xdotool` | `xdotool` | 必需 |
| EWMH 窗口属性、根窗口几何与栈查询（用于无鼠标移动命中测试） | `x11-utils` | `xprop`、`xwininfo` | 必需 |
| 显示器分辨率/多屏原点枚举 | `x11-xserver-utils` | `xrandr` | 必需 |
| 截图（首选） | `scrot` | `scrot` | 二选一必需（与 ImageMagick `import`） |
| 截图备选 / 窗口捕获 / sharp 不可用时的缩放兜底 | `imagemagick` | `import`、`convert` | 推荐安装 |
| 剪贴板读写与中文/多行粘贴 | `xclip` | `xclip` | 剪贴板功能必需（建议默认安装） |
| 窗口激活/最小化状态辅助 | `wmctrl` | `wmctrl` | 推荐（有回退路径） |
| 桌面应用启动 `gtk-launch` / `gio launch` | `libgtk-3-bin`（含 `gtk-launch`）、`libglib2.0-bin`（含 `gio`，Ubuntu 桌面通常自带） | `gtk-launch`、`gio` | 推荐（保证 `open_application` 可靠） |
| AT-SPI 语义操作（可选增强） | `at-spi2-core` | D-Bus 无障碍服务 | 仅开启元素级语义工具时需要 |

Ubuntu/Debian 一键安装（推荐集合）：

```bash
sudo apt update
sudo apt install -y xdotool x11-utils x11-xserver-utils scrot xclip wmctrl imagemagick libgtk-3-bin libglib2.0-bin at-spi2-core
```

非 Debian 系（Fedora/Arch）按对应二进制包名安装（如 Fedora 的 `xdotool xrandr xprop xwininfo scrot xclip wmctrl ImageMagick xdg-utils gtk3 at-spi2-core`，具体包名以发行版仓库为准；Arch 的 `xorg-xrandr`、`xorg-xprop`、`xorg-xwininfo` 等带 `xorg-` 前缀）。

### 8.2 `cua-driver` 内部桥接后端（Wayland 必需）

- **运行时前提**：项目用 Bun ≥ 1.3.0 安装依赖（`bun install`）；修复 `Bun.*` 后 Bun 和 Node 入口均可运行本方案。
- **二进制**：安装与项目适配版本区间匹配的 `cua-driver`（glibc/gnu Linux x64 或 arm64；musl/Alpine 无官方 gnu 预编译对应物，走 `local-x11` 或源码构建）。
- **Linux 系统库/服务**：
  - X11 基础：`libxi6`、`libx11-6` 等运行库（多数桌面自带）；
  - AT-SPI：`at-spi2-core`（纯 Rust `atspi`/`zbus` 走 D-Bus，不需要安装 Python `pyatspi`）；
  - Wayland：`xdg-desktop-portal` + 对应桌面 Portal 后端（GNOME 装 `xdg-desktop-portal-gnome`，KDE 装 `xdg-desktop-portal-kde`）、`pipewire` 与 `libpipewire-0.3-0`（PipeWire 运行库）；
  - GNOME 用户若需要准确窗口矩形/后台窗口信息：按锁定版本 `cua-driver` 文档安装并启用其 GNOME Shell WinRects 助手扩展（安装后需按文档重新登录/重启 Shell 生效）。

Ubuntu/Debian GNOME Wayland 参考安装：

```bash
sudo apt install -y xdg-desktop-portal xdg-desktop-portal-gnome pipewire libpipewire-0.3-0 at-spi2-core libxi6
# 然后再按项目文档指定版本安装 cua-driver 二进制
```

### 8.3 图形会话与运行方式

- **X11 会话（当前支持最完整）**：`echo $XDG_SESSION_TYPE` 为 `x11`，`DISPLAY` 与 `XAUTHORITY` 有效。Ubuntu 用户可在登录界面齿轮菜单选 “Ubuntu on Xorg”。
- **Wayland 会话**：首次使用按屏幕提示在系统弹出的 Portal 共享/远程控制对话框里点“允许”；Wayland 下后台窗口输入能力受合成器限制，不能期望像 X11 那样无限制点击后台被遮挡窗口（语义操作可走 AT-SPI）。
- **无需为 Linux 安装的原生组件**：macOS 的 TCC 权限、Swift/Rust `@ant` `.node` 原生模块；也**不要**安装 `nut.js`/`libnut` 或旧的 Python `cua-computer-server`。
- **不需要开启 `ydotool` 守护进程**：本方案主路径用 `cua-driver` 的 Portal/libei 或合成器协议，避免为了 `ydotool` 给普通用户配置 root/uinput 权限；除非用户在 `local-x11` 之外的自定义高级配置中明确启用 `cua-driver` 的 evdev/uinput 回退（非默认推荐）。

---

## 9. 风险登记与缓解措施

| 风险 | 影响 | 缓解措施 |
|---|---|---|
| Wayland 各合成器能力差异大、Portal 授权流不可控 | 用户遇到黑图、后台点击失败、频繁弹窗 | 严格按实测矩阵分级标 `Supported`/`Partial`/`Unsupported`；不支持时预检直接拒绝并推荐 X11 会话或 Xvfb 沙箱；利用 `restore_token` 与长驻驱动会话减少重复授权弹窗 |
| `cua-driver` 升级改变 MCP 工具参数、权限 manifest 格式或坐标字段 | 桥接层运行时崩溃或误操作 | 锁定已验证版本区间；启动 `listTools()` 与 `--version` 预检；写 fake MCP server 契约测试；升级驱动版本必须跑完整契约测试 + Xvfb/Wayland 实测后才放宽版本范围 |
| GNOME 内置密码弹窗绕过驱动 polkit 拦截 | 模型输入可能发进密码框或干扰系统安全验证 | 宿主层前置系统鉴权窗口拦截（进程/窗口类型/AT-SPI alert 文本多信号），一旦命中硬拒绝所有键鼠并提示用户亲手输入；该硬规则不被 `bypassPermissions` 覆盖 |
| Linux 应用身份映射误判（同名二进制、包装脚本、多窗口） | 授权 A 应用结果点到了 B 应用，或误拦合法弹窗 | 多重信号按可信度排序 + 将识别不出的运行窗口也以独立 `exe:` ID 列入可授权列表（绝不把不认识的窗口硬塞进某个已授权应用 ID）+ 对话框 `TRANSIENT_FOR` 归属；宁可未匹配拒绝也不要错误匹配放行 |
| 用户在 TUI 中按 Esc / Ctrl+C 中断时按键或鼠标仍处于按下状态 | 用户桌面键盘修饰键卡死、鼠标一直处于拖拽状态 | `holdKey`/`click`/`drag` 全用 `try/finally` 释放；执行器维护 `pressedKeys`/`pressedButtons` 集合；turn 结束/中断 `cleanup.ts` 调 `releaseAllInput`；进程退出 `registerCleanup` 兜底释放；E2E 专门测中途异常后零卡键 |
| `computer_batch` 的 pre-batch 坐标语义与驱动单次 `capture_id` 冲突 | 批量操作第 2 步起报截图过期或点歪 | 适配器统一换算到屏幕 `frame` 坐标下发，内部按需刷新驱动句柄而不改变给模型的 `lastScreenshot`；batch 内每个子动作前仍由宿主重新跑前台/白名单门控 |
| Node 入口 `ccb` 回归引入 `Bun.spawn` 或未打包原生库 | 普通 `npm i -g claude-code-best` 用户（默认 `ccb` Node 运行）无法使用 | 全部走 `child_process`/`execa`/`sharp`（经 `getImageProcessor()`）；测试加源码 grep 防 `Bun.spawn`/`Bun.file` 回归；验收同时跑 `bun run build` 和 `bun run build:vite` 并在 `node dist/cli-node.js` 下冒烟 |
| 外部 `cua-driver` 子进程继承宿主 API Key | 凭据泄露给第三方二进制 | 子进程 env 严格白名单，剔除所有 `*API_KEY*`/`ANTHROPIC_*` 等敏感变量；契约测试断言 env 不含测试密钥 |
| 大型上游回馈 PR 再次被直接合并而漏掉安全细节 | 上游重演 #137/#145 带病合并 | 上游回馈拆成 PR-A（纯门控安全单测）→ PR-B（X11 后端 + Xvfb E2E）→ PR-C（opt-in 驱动桥接）三个独立小 PR；测试报告只勾选真实跑过的项 |

---

## 10. 推荐执行顺序清单（工程落地索引）

按依赖关系排列，每一步完成后都可独立运行检查：

1. **准备环境**：升级 Bun ≥ 1.3.0 → `bun install`（确认 `bun run typecheck` 在当前基线可运行并记录基线状态）。
2. **M0 止血**：非 ant 运行时关闭开关 + Linux/WSL 默认不自动挂载（opt-in）+ `--computer-use-mcp` fail-fast + 对应单测。
3. **M1 安全与契约底座**（同一 PR 或按子模块拆 2 个连续 PR）：
   - `executor.ts` `platform` 加 `'linux'` + 输入隔离概念与 `screenshotFiltering` 解耦；`common.ts` 去 `as any`。
   - `toolCalls.ts` 非空白名单、`runInputActionGates`/`runHitTestGate` 重写、坐标边界校验、点击修饰键限制、Plan 模式拦截、Windows 专属工具门控补齐、`keyBlocklist` Linux 黑名单、`checkReadiness` 预检接口与错误文案、`annotations` 补齐。
   - `wrapper.tsx` / `AppStateStore.ts` 剪贴板 stash 接线 + `releaseAllInput` + `cleanup.ts` turn 结束恢复 + `registerCleanup` 进程退出兜底。
   - 完成 M1 全部无头门控单测（此时 Linux 仍默认关闭，但门控逻辑本身已在无头环境验证为安全）。
4. **M2-A 接口与 `local-x11` 纯 TS X11 后端**：
   - `platforms/types.ts` 扩展接口，Win32 `mouseButton` 下沉到 `platforms/win32.ts`（跑 Windows 现有测试/逻辑检查确保不回归）。
   - `executorCrossPlatform.ts` 改为薄编排器（修饰键 click、drag、scroll 坐标、holdKey finally、`viaClipboard`、`releaseAllInput`）+ 截图预缩放 `FrameContext` + `handleType` 分块与中文粘贴路由。
   - 新建 `platforms/linux/`（`exec.ts`、`appIdentity.ts`、`x11/*`、`index.ts` 路由器）实现 `local-x11`；完成 `appNames.ts`/`deniedApps.ts`/`sentinelApps.ts` 与 `ComputerUseApproval.tsx` 逐项勾选 Linux 适配；实现 `save_to_disk`。
   - 跑完单测 + Xvfb E2E（1024×768、1280×800、1920×1080 三组分辨率全过）。此时可允许 `local-x11` 在 X11 下正式可用。
5. **M2-B `cua-driver` 内部桥接后端**：
   - 选定首个锁定的 `cua-driver` 版本，对照其源码/`permissions.mdx` 核实 manifest schema 与 MCP 工具参数；
   - 实现 `cuaDriverClient.ts`（env 白名单、`bounded` manifest 联动重建、超时与进程回收）与 `cuaDriverExecutor.ts`（Frame/`coordinate_space`/屏幕坐标映射）；
   - 加系统鉴权窗口硬拦截；跑 fake MCP server 契约测试 + X11 下 `cua-driver` 实跑测试。
6. **M3 Wayland 矩阵、AT-SPI 与沙箱模式**：
   - 跑 Wayland 真机矩阵并回填诚实支持表；开放 `get_ui_elements` + Linux `click_element`/`type_into_element`（带 `snapshot_id`/ref 失效和 `click` tier 键盘等价检查）；提供容器 Xvfb Dockerfile 与启动脚本。
7. **M4 收尾与发布验证**：清理 `@ant` 旁路 Linux 死代码、同步文档与 AGENTS/CLAUDE 命令、双构建（`build` + `build:vite`）+ `node`/`bun` 双入口冒烟、按拆分的三个小 PR 向上游回馈。

---

## 11. 参考资料与源码链接

### 对标 Agent 仓库
- OpenAI Codex：`https://github.com/openai/codex`
  - 配置 `codex-rs/config/src/computer_use.rs`：`https://github.com/openai/codex/blob/main/codex-rs/config/src/computer_use.rs`
  - Linux 兼容性说明：`https://learn.chatgpt.com/docs/linux/linux-app#compatibility-and-limitations`
  - Computer Use 文档：`https://learn.chatgpt.com/docs/computer-use`
- Grok Build：`https://github.com/xai-org/grok-build`（随包用户指南 `xai-grok-pager/docs/user-guide/07-mcp-servers.md`、`19-plan-mode.md`、`22-permissions-and-safety.md`；官方插件市场 `https://github.com/xai-org/plugin-marketplace`）
- DeepSeek Harness：`https://github.com/deepseek-ai/deepseek-harness`
  - 子系统文档：`docs/subsystems/computer-use.md`（`https://github.com/deepseek-ai/deepseek-harness/blob/main/docs/subsystems/computer-use.md`）
  - 官方实验桥：`packages/experimental/computer-use-cua-driver-mcp`、`packages/experimental/computer-use-cua-driver-native`
  - 社区插件索引参考：`https://github.com/awesome-dsh-plugin/awesome-dsh-plugin`
- Kimi Code：`https://github.com/MoonshotAI/kimi-code`（平台门控 `packages/agent-core-v2` 下 `app/capability/entries/kimiCu.ts`；旧仓 `https://github.com/MoonshotAI/kimi-cli` 已归档）
- 本仓库上游与关键 PR：
  - 上游仓库：`https://github.com/claude-code-best/claude-code`
  - PR #98（首次 Linux 后端）：`https://github.com/claude-code-best/claude-code/pull/98`
  - PR #108（恢复 macOS / 改文档）：`https://github.com/claude-code-best/claude-code/pull/108`
  - PR #137（引入 `platforms/linux.ts` 与 `executorCrossPlatform.ts`，含 CodeRabbit 未修复 Critical 评审）：`https://github.com/claude-code-best/claude-code/pull/137`
  - PR #145（放开平台入口与 `@ant` loader）：`https://github.com/claude-code-best/claude-code/pull/145`

### Linux 驱动与参考实现
- Cua Driver（`trycua/cua`）：`https://github.com/trycua/cua`
  - README：`https://github.com/trycua/cua/blob/main/libs/cua-driver/README.md`
  - Linux 技术栈 Cargo.toml：`https://github.com/trycua/cua/blob/main/libs/cua-driver/rust/crates/platform-linux/Cargo.toml`
  - 平台支持矩阵：`https://github.com/trycua/cua/blob/main/docs/content/docs/cua-driver/concepts/platform-support.mdx`
  - 动作支持矩阵：`https://github.com/trycua/cua/blob/main/libs/cua-driver/docs/action-support.md`
  - 权限模式文档（`bounded`）：`https://github.com/trycua/cua/blob/main/docs/content/docs/cua-driver/guides/permissions.mdx`
  - Agent 接入文档：`https://github.com/trycua/cua/blob/main/docs/content/docs/cua-driver/guides/connect-your-agent.mdx`
  - MCP 点击/输入参数与 `capture_id`：`https://github.com/trycua/cua/blob/main/docs/content/docs/cua-driver/reference/mcp-tools/click-and-type.mdx`
  - 沙箱 MCP 文档：`https://github.com/trycua/cua/blob/main/docs/content/docs/cua-cli/guides/mcp-server.mdx`
  - npm `@trycua/cua-driver`：`https://www.npmjs.com/package/@trycua/cua-driver`
- Anthropic 官方 quickstarts：`https://github.com/anthropics/anthropic-quickstarts`
  - Xvfb Dockerfile：`https://github.com/anthropics/anthropic-quickstarts/blob/main/computer-use-demo/Dockerfile`
  - 执行器 `computer.py`：`https://github.com/anthropics/anthropic-quickstarts/blob/main/computer-use-demo/computer_use_demo/tools/computer.py`
  - 纯 TS RFB 客户端：`https://github.com/anthropics/anthropic-quickstarts/blob/main/computer-toolset/typescript/vnc-computer.ts`
- 其他参考实现：
  - `UI-TARS-desktop` nut-js operator：`https://github.com/bytedance/UI-TARS-desktop/blob/main/packages/ui-tars/operators/nut-js/src/index.ts`
  - `Agent-S` Linux ACI：`https://github.com/simular-ai/Agent-S/blob/main/gui_agents/s1/aci/LinuxOSACI.py`
  - `OSWorld` guest server：`https://github.com/xlang-ai/OSWorld/blob/main/desktop_env/server/main.py`
  - 第三方 DSH Linux 插件参考（非官方推荐，仅作思路参考）：`https://github.com/mutucun/dsh-Linux-Computer-Use`、`https://github.com/sorchk/dsh-linux-desktop-use`

### Node / TS 与 Wayland 规范
- XDG RemoteDesktop Portal 规范：`https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.RemoteDesktop`
- `@intentic/desktop-automation`（纯 TS D-Bus Portal `Notify*` 参考）：`https://www.npmjs.com/package/@intentic/desktop-automation`（源码仓 `intentic/intentic` 下 `_devices/desktop-automation`）
- `wayland-input`（`dbus-next` Portal `Notify*` 实现参考）：`https://www.npmjs.com/package/wayland-input`
- `sharp`（官方支持 Node/Bun 与 Linux prebuild）：`https://sharp.pixelplumbing.com/`
