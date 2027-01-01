# Custom context window (non-200k models)

Claude Code budgets everything locally from one number: the model's effective
context window. For first-party models that number comes from the model
capabilities API, but third-party / OpenAI-compatible endpoints (DeepSeek, GLM,
Qwen, Kimi, local models, proxies) never report it — historically they all fell
back to **200k**, which is wrong for a 131k or 65k model. The result was
compaction firing far too late and the provider rejecting the request with
"input too large".

This feature lets you declare the real window in `settings.json` and makes every
local mechanism follow it.

## Configuration

`~/.claude/settings.json` (user) or `.claude/settings.json` (project, backed by
the trust dialog):

```json
{
  "modelContextWindows": {
    "qwen3-coder": 131072,
    "glm-4.6-131k": 131072,
    "kimi-k2": 262144,
    "deepseek-v4-flash": 1000000
  },
  "maxContextTokens": 124000
}
```

- `modelContextWindows` — per-model window in tokens. Keys are matched against
  the model id, case-insensitively: exact match first, then the longest key
  contained in the id (`qwen3-coder` matches `qwen3-coder-plus-2026`).
- `maxContextTokens` — optional global cap applied to **every** model, including
  official 200k/1M ones. Use it to reserve a safety margin (see below).

Environment alternatives (both still work):

| Variable | Scope |
|---|---|
| `CLAUDE_CODE_MAX_CONTEXT_TOKENS` | global window override (the old `USER_TYPE=ant` gate was removed) |
| `CLAUDE_CODE_AUTO_COMPACT_WINDOW` | caps only the auto-compact threshold |
| `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` | percentage-based compact trigger |

Precedence: settings / observed-limit → env → `[1m]` suffix → ChatGPT table →
capabilities API → 1M betas → 200k default, then `maxContextTokens` clamps the
result.

Invalid `modelContextWindows` entries (non-numeric, non-finite, or outside
`4096 … 10000000`) are **removed** when settings load, each with a warning that
names the offending key. A `modelContextWindows` value that is not a plain
object is dropped wholesale. Valid entries are kept, so one typo never silently
disables the whole table.

## What follows the window automatically

| Mechanism | Source |
|---|---|
| auto-compact threshold | unified `P(E)` from the compaction-point curve (classic `E − buffer` kept as AC reference) |
| warning / error thresholds | trigger threshold − 20k |
| blocking limit | effective − 3k (only surfaces when auto-compact is disabled) |
| budget-starved auto recovery | at most once per user turn, controlled `reason: 'budget-starved'`, no `force` bypass |
| `/context` panel + grid | `analyzeContext.ts` |
| status line percentage | `calculateContextPercentages` |
| cost tracker / ACP `usage_update` | `cost-tracker.ts` |
| attachment & skill budgets | `attachments.ts` |
| **request `max_tokens`** | clamped to `window − estimatedInput − safetyBuffer` |

Not affected (and intentionally so): micro-compaction (count-of-tool-calls
based), snip/session-memory compaction, reactive compaction (error driven), tool
output truncation (absolute character caps).

## Output safety buffer

`safetyBuffer` is computed **once** per request budget and reused by the
`max_tokens` clamp, the available-output figure and the starvation check, so the
three can never disagree about the same payload.

```text
safetyBuffer = max(1024, ceil(window × 3%))   for model-map / observed / env windows
             = 1024                            for the capability table, the 200k
                                               default, and settings-cap
availableOutput = window − estimatedInput − safetyBuffer
```

`settings-cap` (`maxContextTokens`) is a local lower bound only — it never
widens the margin. The adaptive buffer does **not** change `E`, the auto-compact
threshold, the blocking limit or the predictive compaction point; it only sizes
`max_tokens` and decides when a turn is refused before dispatch. It never
changes `P` or `AC`.

The starvation line is therefore no longer a fixed `W − 5120`: it falls out of
`requestedOutput`, the minimum usable output floor and `safetyBuffer`. Both the
request path and the `/context` panel read it from the same `RequestBudget`.

## Safety margin

Local token counting is an estimate (last assistant usage + chars/4 for new
content), and providers count slightly differently. Leave 5–8k of headroom:

```json
{ "modelContextWindows": { "qwen3-coder": 131072 }, "maxContextTokens": 124000 }
```

`maxContextTokens` is a deliberate, explicit margin. The adaptive
`safetyBuffer` above is a separate, automatic margin applied only when sizing
`max_tokens` for a declared / observed / env window.

## Self-calibration

When a provider does reject a request for being too large, the error text is
parsed for the advertised limit ("maximum context length is 131072 tokens",
"maximum model length of 262144", "Range of input length should be
[1, 129024]", `prompt is too long: N > M`, ...). The limit is remembered and
applied to the **next** turn, so the same overflow does not repeat. With
`REACTIVE_COMPACT` enabled in the build, the turn also auto-compacts once and
retries instead of surfacing the raw API error.

### Scope and persistence

A learned limit is keyed by **endpoint + model**, not by model alone: two vLLM
instances serving the same model id with different `max_model_len` (220000 and
262144, say) must not poison each other. The endpoint is resolved from the
session's `modelType` / `CLAUDE_CODE_USE_*` env vars, and the table is persisted
per project to `context-limits.json` in the cache dir (temp file + rename, so a
crash never leaves a half-written file). Corrupted or out-of-range rows
(`< 4096` or `> 20000000`) are dropped on read, and a scope is hydrated from
disk only when it is actually read.

- `/context clear-observed` — forget the current model's limit for the current
  endpoint (memory + project cache).
- `/context clear-observed --all` — forget every learned limit.
- `CLAUDE_CODE_PERSIST_CONTEXT_LIMITS=0` — keep learning in memory only.

A bare `413` with no advertised limit cannot be parsed, so it is classified as
`request_body` and applied as a **provisional** downscale instead: the window
drops to 80 % (never below 4096) for the rest of the turn and is reset at the
start of the next turn.

### Channel coverage (2026-12 real-machine)

Both provider channels learn from a real overflow. The **Anthropic path**
(`services/api/claude.ts` → `getAssistantMessageFromError`) wires
`detectContextOverflowError` + `recordObservedContextLimit`; the **OpenAI path**
(`services/api/openai/index.ts`) does the same in its catch block via
`learnContextOverflowFromError`, so an OpenAI-compatible endpoint that returns
`400 maximum context length is 262144` no longer re-eats the same 400 on every
subsequent turn.

Verified 2026-12-08 against a vLLM `qwen3827` endpoint (real window 262144)
through both channels:

| Scenario | Result |
|---|---|
| anthropic `/v1/messages`, `modelContextWindows=300000` | raw 400 → observed=262144 → auto-compact boundary persisted → next turn answered |
| openai `/v1/chat/completions`, same config | raw 400 → `learned limit 262144` → boundary persisted → next turn recalled doc facts verbatim |

### Long-context dispatch budget

A long prompt is expensive to retry, and a self-hosted endpoint can hold a
request in its queue for minutes. Requests whose estimated input reaches
`100000` tokens therefore get a **bounded dispatch budget** of 3 attempts per
turn; exhausting it raises a dedicated error instead of looping. Timeouts follow
the endpoint class:

| | self-hosted | official | remote |
|---|---:|---:|---:|
| non-streaming fallback | 600000 ms | 300000 ms | 120000 ms |
| stream idle watchdog | 600000 ms | 90000 ms | — |

`API_TIMEOUT_MS` still wins when set. Self-hosted endpoints also normalize a
`length` stop reason to `max_tokens`, because vLLM reports truncation that way
and the official `max_tokens` handling (escalation, summary-truncation
recovery) keys off it.

### Compaction after a starved turn

A turn can be refused **before dispatch** when the estimate exceeds the window
(`budget_starved`). Controlled budget recovery runs at most once per user turn
(when auto-compact is enabled) with `reason: 'budget-starved'`; it skips the `P`
and spacing checks but keeps user settings, query-source guards and the 3-failure
breaker. Successful recovery commits through `commitCompaction`, so the compact
boundary/summary always reach the transcript and caller history.

### Summary purity

Some endpoints put reasoning in `content` ahead of the real summary
(`Thinking Process: … </think> …`). `formatCompactSummary` strips that dump only
when it sits at the head of the summary and only up to an explicit `</think>`
or the first structural marker (`<analysis>`, `<summary>`, `Summary:`);
ordinary summaries are untouched.

## Worked numbers

All numbers below assume `E = window − min(maxOutput, 20000)` and the unified
compaction-point curve `P(E)` as the automatic compaction trigger. The classic
AC reference `AC = E − buffer` is also listed, but automatic compaction checks
`P` first and `P < AC` holds for every `E > 0`.

### 131072 model, default output 32k

| Quantity | Value |
|---|---|
| effective window `E` | 131072 − 20000 = 111072 |
| unified compaction point `P` | 77424 |
| classic AC reference `AC` | 111072 − 13000 = 98072 |
| warning / error (when auto-compact enabled) | 57424 |
| blocking limit | 111072 − 3000 = 108072 |

### Unified compaction point function

```text
P(E) = 0.5E                                                E ≤ 60000
       30000 + (E − 60000) × 130000 / 140000                60000 < E ≤ 200000
       160000 + (E − 200000) × 0.5                          200000 < E ≤ 240000
       180000 + (E − 240000) × 125000 / 160000              240000 < E ≤ 400000
       E − 95000                                           E > 400000
```

`getCompactionTriggerThreshold` applies a single final `Math.floor` to `P`.
All segment slopes are in `(0, 1]`: the continuous curve is strictly increasing
and integer steps are non-decreasing by at most 1 token. Below `E = 52000` the
classic AC buffer is proportional (`0.25E`, continuous with 13000 at `52000`)
so small windows never get a negative `AC`; the main trigger is still `P`.

### 262144 model — slot cap off (default output 32k)

| Quantity | Value |
|---|---|
| effective window `E` | 262144 − 20000 = 242144 |
| unified point `P` | 180000 + 2144 × 125000 / 160000 = 181675 |
| classic AC reference `AC` | 242144 − 13000 = 229144 |

### 262144 model — slot cap on (`tengu_otk_slot_v1`, output 8k)

| Quantity | Value |
|---|---|
| effective window `E` | 262144 − 8000 = 254144 |
| unified point `P` | 180000 + 14144 × 125000 / 160000 = 191050 |
| classic AC reference `AC` | 254144 − 13000 = 241144 |

The slot cap (`CAPPED_DEFAULT_MAX_TOKENS = 8000`, growthbook
`tengu_otk_slot_v1`, default **off** for third-party providers) is applied
before `CLAUDE_CODE_MAX_OUTPUT_TOKENS`, so the env var still wins. It raises `E`
and therefore raises `P` on the E-axis (and changes the reference AC line) —
which is why every published number has to state its slot-cap premise.

## Queue display and the metrics probe

The vLLM queue line only ever runs for foreground requests against a
private/loopback OpenAI-compatible `baseUrl`. It can be turned off entirely with
`queueDisplay: "off"` in settings, and it can be told that the deployment does
not expose `/metrics`:

```json
{
  "queueDisplay": "vllm",
  "vllmQueueHints": { "metricsProbe": false }
}
```

With `metricsProbe: false` **no** `/metrics` request is ever sent (the endpoint
may be started with `--disable-log-stats`), and the queue line shows an explicit
`queue display unavailable (metrics probe off)` instead of silently disappearing.
Probe failures are also classified: a 404 or a missing `vllm:*` metric family is
an authoritative "unsupported" and stops polling until the backoff window
expires, while a timeout, connection failure or 5xx only marks the endpoint
`degraded` — it keeps probing and simply stays silent.

## Single-file binaries

`bun run scripts/build-binaries.ts` produces self-contained executables (Bun
runtime + app + ripgrep embedded, no Node/Bun/npm required):

```
release/ccb-linux-x64
release/ccb-linux-arm64
release/ccb-windows-x64.exe
release/ccb-macos-arm64
release/ccb-macos-x64
```

ripgrep is baked into the binary and unpacked to
`~/.cache/ccb/ripgrep/<platform>-<arch>-<len>/rg` on first Grep/Glob use.
