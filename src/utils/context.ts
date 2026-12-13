// biome-ignore-all assist/source/organizeImports: ANT-ONLY import markers must not be reordered
import { CONTEXT_1M_BETA_HEADER } from '../constants/betas.js'
import { getGlobalConfig } from './config.js'
import { getObservedContextLimit } from './contextLimitOverride.js'
import {
  hasDeclaredWindowAtLeast,
  isSelfHostedAnthropicEndpoint,
} from './model/endpointGates.js'
// Side-effect import: installs the settings-aware endpoint resolver and the
// disk store behind the observed-limit table.
import './contextLimitRuntime.js'
import { isEnvTruthy } from './envUtils.js'
import { getCanonicalName } from './model/model.js'
import { resolveAntModel } from './model/antModels.js'
import {
  CHATGPT_CODEX_MAX_OUTPUT_TOKENS,
  getChatGPTModelContextWindow,
} from './model/chatgptModels.js'
import { getModelCapability } from './model/modelCapabilities.js'
// NOTE: settingsCache.ts is type-only at runtime (zero imports), so reading the
// merged settings snapshot from here does NOT create the
// context → settings → growthbook → betas → context import cycle.
import { getSessionSettingsCache } from './settings/settingsCache.js'
import { estimateTokensForPayload } from './tokenRatio.js'

// Model context window size (200k tokens for all models right now)
export const MODEL_CONTEXT_WINDOW_DEFAULT = 200_000

// Maximum output tokens for compact operations
export const COMPACT_MAX_OUTPUT_TOKENS = 20_000

/**
 * Below this, an output budget cannot produce a usable answer. Requests whose
 * window-clamped budget falls under this floor are reported as starved instead
 * of being sent: a response cut at a few hundred tokens burns a full-context
 * round trip and, in a multi-turn loop, three continuation retries on top.
 */
export const MIN_USABLE_OUTPUT_TOKENS = 4_096

// Headroom subtracted from the window when sizing the output budget, so the
// server never sees input + max_tokens sitting exactly on the limit.
const OUTPUT_SAFETY_BUFFER_TOKENS = 1_024

// Declared / learned windows (modelContextWindows, CLAUDE_CODE_MAX_CONTEXT_TOKENS,
// observed) describe an endpoint whose tokenizer we cannot see, so the local
// estimate can be off by well more than 1024 tokens on a 200-260k window
// (1024 ≈ 0.4-0.5%). Those sources get 3% of the window instead. The official
// capability table and the 200k default keep the fixed 1024. `settings-cap`
// is a local ceiling rather than an endpoint claim, so it adds nothing.
const OUTPUT_SAFETY_BUFFER_RATIO = 0.03

// Hard API floor: max_tokens must stay positive.
const MIN_OUTPUT_TOKENS_FLOOR = 512

// Default max output tokens
const MAX_OUTPUT_TOKENS_DEFAULT = 32_000
const MAX_OUTPUT_TOKENS_UPPER_LIMIT = 64_000

// Capped default for slot-reservation optimization. BQ p99 output = 4,911
// tokens, so 32k/64k defaults over-reserve 8-16× slot capacity. With the cap
// enabled, <1% of requests hit the limit; those get one clean retry at 64k
// (see query.ts max_output_tokens_escalate). Cap is applied in
// claude.ts:getMaxOutputTokensForModel to avoid the growthbook→betas→context
// import cycle.
export const CAPPED_DEFAULT_MAX_TOKENS = 8_000
export const ESCALATED_MAX_TOKENS = 64_000
/** Window size that marks a model as 1M-class. */
const ONE_MILLION_TOKENS = 1_000_000

/**
 * Check if 1M context is disabled via environment variable.
 * Used by C4E admins to disable 1M context for HIPAA compliance.
 */
export function is1mContextDisabled(): boolean {
  return isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT)
}

export function has1mContext(model: string): boolean {
  if (is1mContextDisabled()) {
    return false
  }
  // A `[1m]` suffix is an Anthropic naming convention. On a self-hosted
  // endpoint it says nothing about the served model's window, so it only
  // counts when the deployment actually declared a 1M-class window.
  if (
    isSelfHostedAnthropicEndpoint() &&
    !hasDeclaredWindowAtLeast(model, ONE_MILLION_TOKENS)
  ) {
    return false
  }
  return /\[1m\]/i.test(model)
}

// @[MODEL LAUNCH]: Update this pattern if the new model supports 1M context
export function modelSupports1M(model: string): boolean {
  if (is1mContextDisabled()) {
    return false
  }
  if (
    isSelfHostedAnthropicEndpoint() &&
    !hasDeclaredWindowAtLeast(model, ONE_MILLION_TOKENS)
  ) {
    return false
  }
  const canonical = getCanonicalName(model)
  return (
    canonical.includes('claude-sonnet-4') ||
    canonical.includes('opus-4-6') ||
    canonical.includes('opus-4-7')
  )
}

/**
 * Where the effective window number came from. Surfaced in /context and debug
 * logs so a deployment flip (240k vs 262k) can be traced to one source.
 */
export type ContextWindowSource =
  | 'env'
  | 'model-map'
  | 'observed'
  | 'settings-cap'
  | 'model'
  | 'default'

function resolveContextWindow(
  model: string,
  betas?: string[],
): { window: number; source: ContextWindowSource } {
  // 0) Explicit env declaration is the operator's strongest signal. It must
  //    win over both the settings map and the window self-calibrated from
  //    /v1/models — otherwise a 220k deployment tested against a 262k server
  //    silently budgets 262k, and there is no way to reproduce a specific
  //    window from the outside.
  const envWindow = parseInt(
    process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS ?? '',
    10,
  )
  if (Number.isFinite(envWindow) && envWindow > 0) {
    const cap = getSettingsMaxContextCap()
    if (cap !== undefined && cap < envWindow) {
      return { window: cap, source: 'settings-cap' }
    }
    return { window: envWindow, source: 'env' }
  }

  // 1) Per-model override from settings.json / observed server limit.
  //    Both are "what the endpoint really has", so take the most restrictive.
  const configured = getSettingsContextWindowOverride(model)
  const observed = getObservedContextLimit(model)
  let window: number
  let source: ContextWindowSource
  if (configured !== undefined && observed !== undefined) {
    if (configured <= observed) {
      window = configured
      source = 'model-map'
    } else {
      window = observed
      source = 'observed'
    }
  } else if (configured !== undefined) {
    window = configured
    source = 'model-map'
  } else if (observed !== undefined) {
    window = observed
    source = 'observed'
  } else {
    window = resolveContextWindowRaw(model, betas)
    if (window === MODEL_CONTEXT_WINDOW_DEFAULT) {
      source = 'default'
    } else {
      source = 'model'
    }
  }

  // 2) Optional global cap (e.g. keep a 1M model compacting at 150k).
  const cap = getSettingsMaxContextCap()
  if (cap !== undefined && cap < window) {
    window = cap
    source = 'settings-cap'
  }
  return { window, source }
}

export function getContextWindowForModel(
  model: string,
  betas?: string[],
): number {
  return resolveContextWindow(model, betas).window
}

export function getContextWindowSource(
  model: string,
  betas?: string[],
): ContextWindowSource {
  return resolveContextWindow(model, betas).source
}

const overrideMemo = new Map<string, number | undefined>()

function matchModelKey(
  map: Record<string, number>,
  model: string,
): number | undefined {
  const m = model.toLowerCase()
  const canonical = getCanonicalName(model).toLowerCase()
  const keys = Object.keys(map).sort(
    (a, b) => b.length - a.length || a.localeCompare(b),
  )
  for (const probe of canonical === m ? [m] : [m, canonical]) {
    const exact = keys.find(k => k.toLowerCase() === probe)
    if (exact !== undefined) return map[exact]
  }
  for (const probe of canonical === m ? [m] : [m, canonical]) {
    const partial = keys.find(k => probe.includes(k.toLowerCase()))
    if (partial !== undefined) return map[partial]
  }
  return undefined
}

function getSettingsContextWindowOverride(model: string): number | undefined {
  const merged = getSessionSettingsCache()?.settings
  const map = merged?.modelContextWindows
  if (map) {
    // A loaded cache always writes a value (possibly undefined) for the model,
    // so removing the key from settings.json also clears the memo.
    overrideMemo.set(model, matchModelKey(map, model))
  }
  // Cold cache / mid-reset: reuse the last known value instead of flashing
  // back to the 200k default for one render or one compaction decision.
  return overrideMemo.get(model)
}

function getSettingsMaxContextCap(): number | undefined {
  return getSessionSettingsCache()?.settings?.maxContextTokens
}

/**
 * Rough token estimate for a request payload. Text is CJK-aware (chars/4 for
 * non-CJK); images are counted as a bounded per-image estimate rather than
 * their base64 length, so image-heavy sessions are not misjudged as starved.
 */
export function estimateTokensFromPayload(payload: unknown): number {
  return estimateTokensForPayload(payload)
}

/**
 * Headroom kept between the local input estimate and the window when sizing
 * `max_tokens`. Computed once per budget and reused by the clamp, the
 * available-output figure and the starvation check, so the three can never
 * disagree about the same payload.
 */
export function getOutputSafetyBufferTokens(
  window: number,
  source: ContextWindowSource,
): number {
  if (source !== 'model-map' && source !== 'observed' && source !== 'env') {
    return OUTPUT_SAFETY_BUFFER_TOKENS
  }
  if (!Number.isFinite(window) || window <= 0) {
    return OUTPUT_SAFETY_BUFFER_TOKENS
  }
  return Math.max(
    OUTPUT_SAFETY_BUFFER_TOKENS,
    Math.ceil(window * OUTPUT_SAFETY_BUFFER_RATIO),
  )
}

/**
 * Clamp an output-token budget so that `input + max_tokens` cannot exceed the
 * model's effective context window. This is the main defense against
 * "input length and max_tokens exceed context limit" / "maximum context length
 * is N tokens" errors on OpenAI-compatible endpoints, which otherwise get a
 * fixed 64k max_tokens request regardless of their window.
 */
function clampOutputToWindow(
  window: number,
  requestedOutput: number,
  estimatedInputTokens: number,
  safetyBufferTokens: number,
): number {
  if (!Number.isFinite(window) || window <= 0) return requestedOutput
  const available = window - estimatedInputTokens - safetyBufferTokens
  if (available >= requestedOutput) return requestedOutput
  return Math.max(MIN_OUTPUT_TOKENS_FLOOR, Math.floor(available))
}

export function clampMaxOutputTokensToWindow(
  model: string,
  configuredMaxTokens: number,
  estimatedInputTokens: number,
  betas?: string[],
): number {
  const { window, source } = resolveContextWindow(model, betas)
  return clampOutputToWindow(
    window,
    configuredMaxTokens,
    estimatedInputTokens,
    getOutputSafetyBufferTokens(window, source),
  )
}

/**
 * The single source of truth for "what can this request actually send".
 *
 * Both the request builders (claude.ts Anthropic path, openai/index.ts) and the
 * pre-dispatch gate in query.ts use this, so the clamp and the starvation check
 * can never disagree about the same payload.
 */
export type RequestBudget = {
  /** Model this budget was resolved for (the one the endpoint will see). */
  model: string
  /** Effective window after modelContextWindows / observed / maxContextTokens. */
  window: number
  windowSource: ContextWindowSource
  /** Headroom kept inside the window for this source (see getOutputSafetyBufferTokens). */
  safetyBuffer: number
  /** Payload estimate used for the clamp (same estimator as the request). */
  estimatedInput: number
  /** Output ceiling the caller asked for (env, override, or model default). */
  requestedOutput: number
  /** Output ceiling actually usable for this request. */
  maxOutput: number
  /** window − estimatedInput − safety buffer, may be negative. */
  availableOutput: number
  /** maxOutput was reduced by the window rather than the caller. */
  windowLimited: boolean
  /** maxOutput cannot produce a usable answer; do not dispatch the request. */
  starved: boolean
}

/**
 * Budget for a payload whose token estimate is already known. `/context` and
 * any caller that has its own estimate must go through here instead of
 * re-estimating, so the panel and the request agree on the same numbers.
 */
export function getRequestBudgetForEstimate(
  model: string,
  estimatedInput: number,
  requestedOutput: number,
  betas?: string[],
): RequestBudget {
  const { window, source } = resolveContextWindow(model, betas)
  const safetyBuffer = getOutputSafetyBufferTokens(window, source)
  const availableOutput = Math.floor(window - estimatedInput - safetyBuffer)
  const maxOutput = clampOutputToWindow(
    window,
    requestedOutput,
    estimatedInput,
    safetyBuffer,
  )
  return {
    model,
    window,
    windowSource: source,
    safetyBuffer,
    estimatedInput,
    requestedOutput,
    maxOutput,
    availableOutput,
    windowLimited: maxOutput < requestedOutput,
    starved: maxOutput < Math.min(MIN_USABLE_OUTPUT_TOKENS, requestedOutput),
  }
}

export function getRequestBudget(
  model: string,
  payload: unknown,
  requestedOutput: number,
  betas?: string[],
): RequestBudget {
  return getRequestBudgetForEstimate(
    model,
    estimateTokensFromPayload(payload),
    requestedOutput,
    betas,
  )
}

/**
 * User-facing text for a request that was refused before dispatch.
 *
 * The remedy depends on WHERE the window came from, and telling a user on a
 * 260K self-hosted endpoint to "raise maxContextTokens" is worse than useless:
 * the cap only clamps DOWN, so the 200K they are seeing is the default, not a
 * cap. The message names the model, the window, its source and the estimated
 * input, then points at the knob that actually changes the outcome.
 */
export function formatBudgetStarvationMessage(budget: RequestBudget): string {
  const pct = Math.round((budget.estimatedInput / budget.window) * 100)
  const head =
    `API Error: Context is at ~${pct}% of the ${budget.window}-token window ` +
    `for ${budget.model} (${budget.estimatedInput} tokens used, ${budget.maxOutput} left for output; ` +
    `window source: ${budget.windowSource}). This request was not sent.`

  switch (budget.windowSource) {
    case 'settings-cap':
      return (
        `${head} maxContextTokens caps the usable budget and cannot exceed the ` +
        `endpoint's real window: raise it only up to the window declared in ` +
        `modelContextWindows for this model. Run /compact or start a new session to free space.`
      )
    case 'observed':
      return (
        `${head} This window was learned from an endpoint error. Run /compact or start a ` +
        `new session; if the learned value is wrong, run /context clear-observed (add --all ` +
        `to clear every endpoint) or point ANTHROPIC_BASE_URL / OPENAI_BASE_URL at the right endpoint.`
      )
    case 'model-map':
    case 'env':
      return (
        `${head} Run /compact or start a new session; to shrink the reserved output, lower ` +
        `CLAUDE_CODE_MAX_OUTPUT_TOKENS. Raising maxContextTokens cannot enlarge a declared window.`
      )
    default:
      return (
        `${head} Run /compact or start a new session. If this endpoint really has a larger ` +
        `window, declare it with modelContextWindows in settings.json ` +
        `({"${budget.model}": <tokens>}) or set CLAUDE_CODE_MAX_CONTEXT_TOKENS — ` +
        `raising maxContextTokens alone does not change the default 200K window.`
      )
  }
}

function resolveContextWindowRaw(model: string, betas?: string[]): number {
  // CLAUDE_CODE_MAX_CONTEXT_TOKENS is handled in resolveContextWindow() before
  // the settings map and observed limits, so it never reaches this function.
  // [1m] suffix — explicit client-side opt-in, respected over all detection
  if (has1mContext(model)) {
    return 1_000_000
  }

  // GPT-5.6 family: OAuth/Codex ≈ 272k; API key path ≈ 1.05M (model card).
  // Used for UI %, auto-compact thresholds, and local budgeting — not sent
  // as a request field (Codex Responses does not take max_input_tokens).
  const chatgptContextWindow = getChatGPTModelContextWindow(model)
  if (chatgptContextWindow !== undefined) {
    if (
      is1mContextDisabled() &&
      chatgptContextWindow > MODEL_CONTEXT_WINDOW_DEFAULT
    ) {
      return MODEL_CONTEXT_WINDOW_DEFAULT
    }
    return chatgptContextWindow
  }

  const cap = getModelCapability(model)
  if (cap?.max_input_tokens && cap.max_input_tokens >= 100_000) {
    if (
      cap.max_input_tokens > MODEL_CONTEXT_WINDOW_DEFAULT &&
      is1mContextDisabled()
    ) {
      return MODEL_CONTEXT_WINDOW_DEFAULT
    }
    return cap.max_input_tokens
  }

  if (betas?.includes(CONTEXT_1M_BETA_HEADER) && modelSupports1M(model)) {
    return 1_000_000
  }
  if (getSonnet1mExpTreatmentEnabled(model)) {
    return 1_000_000
  }
  if (process.env.USER_TYPE === 'ant') {
    const antModel = resolveAntModel(model)
    if (antModel?.contextWindow) {
      return antModel.contextWindow
    }
  }
  return MODEL_CONTEXT_WINDOW_DEFAULT
}

export function getSonnet1mExpTreatmentEnabled(model: string): boolean {
  if (is1mContextDisabled()) {
    return false
  }
  // Only applies to sonnet 4.6 without an explicit [1m] suffix
  if (has1mContext(model)) {
    return false
  }
  if (!getCanonicalName(model).includes('sonnet-4-6')) {
    return false
  }
  return getGlobalConfig().clientDataCache?.['coral_reef_sonnet'] === 'true'
}

/**
 * Calculate context window usage percentage from token usage data.
 * Returns used and remaining percentages, or null values if no usage data.
 */
export function calculateContextPercentages(
  currentUsage: {
    input_tokens: number
    cache_creation_input_tokens: number
    cache_read_input_tokens: number
  } | null,
  contextWindowSize: number,
): { used: number | null; remaining: number | null } {
  if (!currentUsage) {
    return { used: null, remaining: null }
  }

  const totalInputTokens =
    currentUsage.input_tokens +
    currentUsage.cache_creation_input_tokens +
    currentUsage.cache_read_input_tokens

  // Treat zero input tokens the same as no usage data — avoids flashing
  // "ctx:0%" when a third-party API omits usage from message_start.
  if (totalInputTokens === 0) {
    return { used: null, remaining: null }
  }

  const usedPercentage = Math.round(
    (totalInputTokens / contextWindowSize) * 100,
  )
  const clampedUsed = Math.min(100, Math.max(0, usedPercentage))

  return {
    used: clampedUsed,
    remaining: 100 - clampedUsed,
  }
}

/**
 * Returns the model's default and upper limit for max output tokens.
 */
export function getModelMaxOutputTokens(model: string): {
  default: number
  upperLimit: number
} {
  let defaultTokens: number
  let upperLimit: number

  if (process.env.USER_TYPE === 'ant') {
    const antModel = resolveAntModel(model.toLowerCase())
    if (antModel) {
      defaultTokens = antModel.defaultMaxTokens ?? MAX_OUTPUT_TOKENS_DEFAULT
      upperLimit = antModel.upperMaxTokensLimit ?? MAX_OUTPUT_TOKENS_UPPER_LIMIT
      return { default: defaultTokens, upperLimit }
    }
  }

  const m = getCanonicalName(model)

  // GPT-5.6 family: official 128k max output (OpenAI model card).
  if (getChatGPTModelContextWindow(model) !== undefined) {
    defaultTokens = 32_000
    upperLimit = CHATGPT_CODEX_MAX_OUTPUT_TOKENS
  } else if (m.includes('opus-4-7')) {
    defaultTokens = 64_000
    upperLimit = 128_000
  } else if (m.includes('opus-4-6')) {
    defaultTokens = 64_000
    upperLimit = 128_000
  } else if (m.includes('sonnet-4-6')) {
    defaultTokens = 32_000
    upperLimit = 128_000
  } else if (
    m.includes('opus-4-5') ||
    m.includes('sonnet-4') ||
    m.includes('haiku-4')
  ) {
    defaultTokens = 32_000
    upperLimit = 64_000
  } else if (m.includes('opus-4-1') || m.includes('opus-4')) {
    defaultTokens = 32_000
    upperLimit = 32_000
  } else if (m.includes('claude-3-opus')) {
    defaultTokens = 4_096
    upperLimit = 4_096
  } else if (m.includes('claude-3-sonnet')) {
    defaultTokens = 8_192
    upperLimit = 8_192
  } else if (m.includes('claude-3-haiku')) {
    defaultTokens = 4_096
    upperLimit = 4_096
  } else if (m.includes('3-5-sonnet') || m.includes('3-5-haiku')) {
    defaultTokens = 8_192
    upperLimit = 8_192
  } else if (m.includes('3-7-sonnet')) {
    defaultTokens = 32_000
    upperLimit = 64_000
  } else {
    defaultTokens = MAX_OUTPUT_TOKENS_DEFAULT
    upperLimit = MAX_OUTPUT_TOKENS_UPPER_LIMIT
  }

  const cap = getModelCapability(model)
  if (cap?.max_tokens && cap.max_tokens >= 4_096) {
    upperLimit = cap.max_tokens
    defaultTokens = Math.min(defaultTokens, upperLimit)
  }

  return { default: defaultTokens, upperLimit }
}

/**
 * Returns the max thinking budget tokens for a given model. The max
 * thinking tokens should be strictly less than the max output tokens.
 *
 * Deprecated since newer models use adaptive thinking rather than a
 * strict thinking token budget.
 */
export function getMaxThinkingTokensForModel(model: string): number {
  return getModelMaxOutputTokens(model).upperLimit - 1
}
