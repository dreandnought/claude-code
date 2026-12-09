/**
 * Endpoint gates for automatically-enabled model capabilities.
 *
 * A model alias (`claude-sonnet-4-6`), a `[1m]` suffix and experiment toggles
 * describe Anthropic's own models. On a self-hosted Anthropic-compatible
 * endpoint (vLLM, a gateway, a proxy) those signals are meaningless: a model
 * named `claude-sonnet-4-6[1m]` may well have a 32k window and no thinking
 * support, and sending `context-1m-2025-08-07` or an adaptive-thinking block
 * either errors out or silently changes behavior.
 *
 * So on self-hosted endpoints capabilities are opt-in only: a declared
 * `modelContextWindows` value, an explicit capability override, or an explicit
 * thinking opt-in. Official Anthropic, Bedrock, Vertex and Foundry keep their
 * existing rules.
 *
 * This module deliberately imports nothing that reaches settings.js: context.ts
 * depends on it, and context → settings → growthbook → betas → context is a
 * known cycle.
 */
import { isEnvTruthy } from '../envUtils.js'
import { getSessionSettingsCache } from '../settings/settingsCache.js'

/** Matches context.ts: an explicit declaration of a 1M-class window. */
const ONE_MILLION = 1_000_000

function matchesDeclaredWindow(
  declared: Record<string, unknown> | undefined,
  model: string,
): number | undefined {
  if (!declared) return undefined
  const lower = model.toLowerCase()
  if (typeof declared[lower] === 'number') return declared[lower] as number
  if (typeof declared[model] === 'number') return declared[model] as number
  for (const [key, value] of Object.entries(declared)) {
    if (typeof value !== 'number') continue
    const k = key.toLowerCase()
    if (k === lower) return value
    // Same loose matching the window resolver uses for aliases.
    if (!k.includes('[') && lower.includes(k)) return value
  }
  return undefined
}

/**
 * True when this process talks to a self-hosted Anthropic-compatible
 * endpoint: the Anthropic channel (no OpenAI/Gemini/Grok/Bedrock/Vertex/
 * Foundry provider) with a base URL that is not api.anthropic.com.
 */
export function isSelfHostedAnthropicEndpoint(): boolean {
  if (
    isEnvTruthy(process.env.CLAUDE_CODE_USE_OPENAI) ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_GEMINI) ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_GROK) ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_BEDROCK) ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_VERTEX) ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_FOUNDRY)
  ) {
    return false
  }
  if (getSessionSettingsCache()?.settings?.modelType !== undefined) {
    const modelType = getSessionSettingsCache()?.settings?.modelType
    if (modelType && modelType !== 'anthropic') return false
  }
  const baseUrl = process.env.ANTHROPIC_BASE_URL
  if (!baseUrl) return false
  try {
    const host = new URL(baseUrl).host
    const allowedHosts = ['api.anthropic.com']
    if (process.env.USER_TYPE === 'ant') {
      allowedHosts.push('api-staging.anthropic.com')
    }
    return !allowedHosts.includes(host)
  } catch {
    // Unparseable base URL: treat as self-hosted (safer default).
    return true
  }
}

/** `modelContextWindows` (or the env override) declares at least `tokens`. */
export function hasDeclaredWindowAtLeast(
  model: string,
  tokens: number = ONE_MILLION,
): boolean {
  const declared = matchesDeclaredWindow(
    getSessionSettingsCache()?.settings?.modelContextWindows as
      | Record<string, unknown>
      | undefined,
    model,
  )
  if (declared !== undefined && declared >= tokens) return true
  const envWindow = parseInt(
    process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS || '',
    10,
  )
  return Number.isFinite(envWindow) && envWindow >= tokens
}

/** Explicit user opt-in for thinking on a self-hosted endpoint. */
export function hasExplicitThinkingOptIn(): boolean {
  const maxThinking = parseInt(process.env.MAX_THINKING_TOKENS || '', 10)
  if (Number.isFinite(maxThinking) && maxThinking > 0) return true
  return getSessionSettingsCache()?.settings?.alwaysThinkingEnabled === true
}
