# 构建自带 glibc 的低版本 Linux 兼容单文件可执行

本文记录一套可复用的流程：用 Bun 把 CLI 打成**单文件可执行**，再配一份**随包携带的 glibc 2.28 动态加载器**，使其能在 glibc 很低的老机器（如 glibc 2.20 的 x86 Linux）上运行，且**不在目标机安装或替换任何系统库**。

## 结论先行

- 产物实测最高只依赖 `GLIBC_2.17`，且无 `GLIBC_PRIVATE` 依赖。**目标机只要 glibc ≥ 2.17，直接运行单文件即可，不需要带 glibc。**
- 随包的 glibc 2.28 + `ld-2.28.so` 是**兜底方案**：目标机 glibc 低于 2.17，或后续依赖抬高了 glibc 基线时使用。
- 携带方式为「只解压、不安装」，用 `ld-2.28.so --library-path` 隔离启动，系统 `/lib` 与 `ld.so.cache` 都不受影响。

> 实测环境：Ubuntu 24.04（glibc 2.39）、bun 1.3.13、产物 `ccb-linux-x64`（约 120 MB）。
> 同一套流程下 bun 1.2.14 的基线是 `GLIBC_2.25`，bun 1.3.13 降到了 `GLIBC_2.17`——**bun 版本直接决定产物的 glibc 下限**，选版本时要留意。

## 前置条件

| 项 | 要求 |
| --- | --- |
| bun | 与仓库 `.tool-versions` 一致（当前 `1.3.13`），用 `mise install bun@1.3.13` 安装 |
| 工具 | `bun`、`ar`/`tar` 或 `dpkg-deb`、`objdump`、`zip`/`unzip`、`sha256sum` |
| 网络 | 能访问 `archive.debian.org`（buster 已归档，`deb.debian.org` 的 pool 里已没有 2.28） |
| 磁盘 | 预留 2 GB 以上（依赖 + 产物 + 打包暂存） |

## 步骤

### 1. 安装依赖

```sh
bun --version          # 确认是 .tool-versions 指定的版本
bun install
```

### 2. 补齐 `embeddedRg.ts` stub（缺失时必做）

`scripts/build-binaries.ts` 启动时会 `readFileSync` 这个文件，而它被 `.gitignore` 的 `src/utils/vendor/` 覆盖，**新克隆的仓库里没有**，直接构建会报：

```
error: Could not resolve: "./vendor/embeddedRg.js"
    at src/utils/ripgrep.ts:20:8
```

补一个空 payload 的 stub 即可（脚本会在构建后把它还原成 stub）：

```ts
// src/utils/vendor/embeddedRg.ts
export const EMBEDDED_RG_PLATFORM: string = ''
export const EMBEDDED_RG_BASE64: string = ''
```

### 3. 构建单文件可执行

```sh
bun run scripts/build-binaries.ts linux-x64
```

该脚本依次：把 `src/utils/vendor/ripgrep/x64-linux/rg` 以 base64 烘进 `embeddedRg.ts` → 跑 `build.ts`（注入 `MACRO.*` define 与 feature flags）→ `bun build dist/cli.js --compile --minify --target=bun-linux-x64`（并关闭 dotenv/bunfig/tsconfig/package.json 的 autoload，保证单文件行为确定）→ 还原 stub。

产物：`release/ccb-linux-x64`（`release/` 已被 gitignore）。

### 4. 校验 glibc 需求（决定要不要带 glibc）

```sh
# 最高符号版本
objdump -T release/ccb-linux-x64 | grep -oE 'GLIBC_[0-9.]+' | sort -Vu | tail -1
# 私有符号（必须为空，否则跨 glibc 版本必炸）
objdump -T release/ccb-linux-x64 | grep -i GLIBC_PRIVATE
# 动态依赖与解释器
objdump -p release/ccb-linux-x64 | grep NEEDED
file release/ccb-linux-x64
```

判定规则：**最高符号版本 ≤ 目标机 glibc 版本** → 直接发单文件；否则继续下面的携带 glibc 流程。

### 5. 取一份 glibc 2.28（只解压）

```sh
mkdir -p /tmp/buster && cd /tmp/buster
curl -fSL --retry 3 -o libc6.deb \
  https://archive.debian.org/debian/pool/main/g/glibc/libc6_2.28-10+deb10u1_amd64.deb

# 有 dpkg-deb
dpkg-deb -x libc6.deb ./root
# 没有 dpkg-deb（老机器/非 Debian）
# ar x libc6.deb && tar xf data.tar.xz -C ./root

ls root/lib/x86_64-linux-gnu   # ld-2.28.so / libc.so.6 / libpthread / libdl / libm / libnss_*
```

> **绝对不要 `dpkg -i`，也不要对系统跑 `ldconfig`**，否则会污染目标机的 glibc。

### 6. 组装便携包

```sh
PB=release/portable
mkdir -p "$PB/glibc228/lib"
cp -a /tmp/buster/root/lib/x86_64-linux-gnu "$PB/glibc228/lib/"
cp -f release/ccb-linux-x64 "$PB/claude"
chmod +x "$PB/claude"
```

`$PB/run.sh`：

```sh
#!/bin/sh
# Portable launcher: run ./claude using the bundled glibc 2.28 loader.
# The system glibc on the target machine is never touched.
set -e
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
GL="$DIR/glibc228/lib/x86_64-linux-gnu"
exec "$GL/ld-2.28.so" --library-path "$GL" --inhibit-cache "$DIR/claude" "$@"
```

```sh
chmod +x "$PB/run.sh"
```

- `--library-path`：只从包内解析 libc/libpthread/libdl/libm 等。
- `--inhibit-cache`：忽略目标机 `/etc/ld.so.cache`，避免命中系统里的同名库。

### 7. 验证

```sh
# 原生运行
./release/ccb-linux-x64 --version

# 确认库确实来自包内 2.28（关键一步）
G=release/portable/glibc228/lib/x86_64-linux-gnu
"$G/ld-2.28.so" --library-path "$G" --inhibit-cache --list release/portable/claude

# 经包装脚本运行
./release/portable/run.sh --version
```

`--list` 输出里 `libc.so.6` / `libpthread.so.0` / `libdl.so.2` / `libm.so.6` / `ld-linux-x86-64.so.2` 都应指向 `glibc228/lib/x86_64-linux-gnu/...`。

### 8. 打包分发（zip）

用硬链接暂存，避免把 120 MB 产物复制一份：

```sh
cd release
rm -rf .pkg && mkdir -p .pkg/ccb-linux-x64-dist
cp -al ccb-linux-x64 ccb-portable-linux-x64.tar.gz .pkg/ccb-linux-x64-dist/
cp -al portable .pkg/ccb-linux-x64-dist/portable
# 放入 STARTUP.md（启动说明）后生成校验值
cd .pkg/ccb-linux-x64-dist
sha256sum ccb-linux-x64 ccb-portable-linux-x64.tar.gz portable/claude > SHA256SUMS.txt
cd ..
zip -r -q ../ccb-linux-x64-dist.zip ccb-linux-x64-dist
rm -rf .pkg
```

- zip **不要加 `-y`**：默认会把符号链接（如 `libc.so.6 → libc-2.28.so`）按文件内容存入，在 Windows/无符号链接环境下解压也能用。
- 打包后建议做一次「解压 → `sha256sum -c` → 实跑 `--version`」的回归。

## 产物结构

```
release/
├── ccb-linux-x64                    单文件可执行（约 120 MB，已内嵌 ripgrep）
├── ccb-portable-linux-x64.tar.gz    便携包（可选，单独分发用）
├── portable/
│   ├── claude                       主程序
│   ├── run.sh                       用包内 ld-2.28.so 启动
│   └── glibc228/lib/x86_64-linux-gnu/   随包 glibc 2.28（约 43 个文件）
└── ccb-linux-x64-dist.zip           产物 + STARTUP.md + SHA256SUMS.txt
```

## 目标机使用

```sh
# 方案 A：单文件（glibc ≥ 2.17）
chmod +x ccb-linux-x64 && ./ccb-linux-x64 --version

# 方案 B：自带 glibc 2.28（glibc 更低时）
tar xzf ccb-portable-linux-x64.tar.gz
./portable/run.sh --version
```

## 已知坑与对策

| 坑 | 说明 / 对策 |
| --- | --- |
| 直接 `LD_LIBRARY_PATH=... ./app` | 仍是系统老 loader 去加载新 libc，必炸。**必须显式用新 loader 启动**（或 `patchelf --set-interpreter`） |
| `ld-2.28.so --version` / `--help` | 会被当成程序名，报 `cannot open shared object file`。要用 `--list` 验证，或直接跑目标程序 |
| 子进程 / helper | 子进程按自己的 `PT_INTERP` 启动（还是系统 loader）。需整包一起处理，或让子程序也走同一 loader |
| `/proc/self/exe` | 手动用 `ld.so` 启动时它指向 loader 而非程序；靠它定位自身资源的程序会出错。`patchelf --set-interpreter`（绝对路径）可避免 |
| NSS（`getaddrinfo`/`getpwnam`） | 内部按编译期默认路径 `dlopen` `libnss_*.so.2`，可能拿到系统旧模块。把包内 `libnss_*` 放进 `--library-path` |
| C++ 产物 | glibc 不解决 `GLIBCXX_*`，需另外携带匹配的 `libstdc++`/`libgcc_s`（buster 自带只到 `GLIBCXX_3.4.25`） |
| 内核下限 | glibc 2.28 要求内核 ≥ 3.2；产物 ELF 标注 `for GNU/Linux 3.2.0`。低于 3.17 的内核可能缺 `getrandom` |
| locale / gconv | 可能降级到 C locale，个别 iconv 转换失败，通常不影响主流程 |

## 复用到其他项目

1. 用 Bun 打包成单文件（`bun build --compile`），**并确认所用 bun 版本的 glibc 基线**。
2. `objdump -T` 量出最高 `GLIBC_x.y`，与目标机 glibc 比较。
3. 若不满足：取一份**版本 ≥ 需求、且内核下限可接受**的 glibc（Debian buster 2.28 / bookworm 2.36 等，`archive.debian.org` 可取旧版），解压后用 `ld-<ver>.so --library-path <dir> --inhibit-cache <bin>` 启动。
4. 若目标机内核也不满足，就只能换工具链（`zig cc -target x86_64-linux-gnu.2.20`、manylinux2014 容器编译，或 musl 静态链接）。

## 附：本次实测数据

- `objdump -T` 最高符号版本：`GLIBC_2.17`；`GLIBC_PRIVATE`：无
- 动态依赖：`libc.so.6`、`ld-linux-x86-64.so.2`、`libpthread.so.0`、`libdl.so.2`、`libm.so.6`
- 原生与经 2.28 loader 运行均输出 `2.8.5-dev0.0.6 (Claude Code)`
- `release/ccb-linux-x64` 约 120 MB；`ccb-linux-x64-dist.zip` 约 141 MB
