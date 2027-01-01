import { feature } from 'bun:bundle'
import { markPostCompaction } from 'src/bootstrap/state.js'
import { getSdkBetas } from '../../bootstrap/state.js'
import type { QuerySource } from '../../constants/querySource.js'
import type { ToolUseContext } from '../../Tool.js'
import type { Message } from '../../types/message.js'
import { getGlobalConfig } from '../../utils/config.js'
import {
  getContextWindowForModel,
  estimateTokensFromPayload,
} from '../../utils/context.js'
import { logForDebugging } from '../../utils/debug.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { hasExactErrorMessage } from '../../utils/errors.js'
import type { CacheSafeParams } from '../../utils/forkedAgent.js'
import { logError } from '../../utils/log.js'
import { getUpstreamModelName } from '../../utils/model/upstreamModel.js'
import { contextTokenCountWithFallback } from '../../utils/tokens.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../analytics/growthbook.js'
import { getMaxOutputTokensForModel } from '../api/claude.js'
import { notifyCompaction } from '../api/promptCacheBreakDetection.js'
import { setLastSummarizedMessageId } from '../SessionMemory/sessionMemoryUtils.js'
import {
  type CompactionResult,
  compactConversation,
  ERROR_MESSAGE_USER_ABORT,
  type RecompactionInfo,
} from './compact.js'
import { runPostCompactCleanup } from './postCompactCleanup.js'
import { trySessionMemoryCompaction } from './sessionMemoryCompact.js'

// Reserve this many tokens for output during compaction
// Based on p99.99 of compact summary output being 17,387 tokens.
const MAX_OUTPUT_TOKENS_FOR_SUMMARY = 20_000

// Returns the context window size minus the max output tokens for the model
export function getEffectiveContextWindowSize(model: string): number {
  const reservedTokensForSummary = Math.min(
    getMaxOutputTokensForModel(model),
    MAX_OUTPUT_TOKENS_FOR_SUMMARY,
  )
  let contextWindow = getContextWindowForModel(model, getSdkBetas())

  const autoCompactWindow = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
  if (autoCompactWindow) {
    const parsed = parseInt(autoCompactWindow, 10)
    if (!isNaN(parsed) && parsed > 0) {
      contextWindow = Math.min(contextWindow, parsed)
    }
  }

  return contextWindow - reservedTokensForSummary
}

export type AutoCompactTrackingState = {
  compacted: boolean
  turnCounter: number
  // Unique ID per turn
  turnId: string
  // Consecutive autocompact failures. Reset on success.
  // Used as a circuit breaker to stop retrying when the context is
  // irrecoverably over the limit (e.g., prompt_too_long).
  consecutiveFailures?: number
  // Post-compaction token count of the last successful compaction. Used to
  // avoid recompacting again before the context has grown by a meaningful amount.
  lastCompactPostTokens?: number
}

export const AUTOCOMPACT_BUFFER_TOKENS = 13_000
export const WARNING_THRESHOLD_BUFFER_TOKENS = 20_000
export const ERROR_THRESHOLD_BUFFER_TOKENS = 20_000
export const MANUAL_COMPACT_BUFFER_TOKENS = 3_000

/**
 * Continuous compaction-point curve, anchored directly on the point P(E)
 * (instead of interpolating a growth reserve and subtracting it):
 *
 *   E ≤ 60K       : P = 0.5E                              (slope 0.5)
 *   60K–200K      : 30K → 160K                             (slope 13/14)
 *   200K–240K     : 160K → 180K                            (slope 0.5)
 *   240K–400K     : 180K → 305K                            (slope 25/32)
 *   E > 400K      : P = E − 95K                            (slope 1)
 *
 * Every segment slope is in (0, 1], so floor(P) never decreases and never
 * moves by more than one token per one-token increase of E. `p` is kept
 * fractional until the single final Math.floor.
 */
export function estimateCompactionPointFromBudget(
  effectiveBudget: number,
): number {
  if (!Number.isFinite(effectiveBudget)) return 0
  return Math.floor(estimateCompactionPointContinuous(effectiveBudget))
}

export function estimateCompactionPointContinuous(
  effectiveBudget: number,
): number {
  const E = effectiveBudget
  if (E <= 60_000) return 0.5 * E
  if (E <= 200_000) return 30_000 + ((E - 60_000) * 130_000) / 140_000
  if (E <= 240_000) return 160_000 + (E - 200_000) * 0.5
  if (E <= 400_000) return 180_000 + ((E - 240_000) * 125_000) / 160_000
  return E - 95_000
}

export function getCompactionTriggerThreshold(model: string): number {
  const resolvedModel = getUpstreamModelName(model)
  const effective = getEffectiveContextWindowSize(resolvedModel)
  const point = estimateCompactionPointFromBudget(effective)

  const envPercent = process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE
  if (envPercent) {
    const parsed = parseFloat(envPercent)
    if (!isNaN(parsed) && parsed > 0 && parsed <= 100) {
      const percentageThreshold = Math.floor(effective * (parsed / 100))
      return Math.min(percentageThreshold, point)
    }
  }
  return point
}

/**
 * Estimate the total single-turn reserve implied by the compaction point.
 */
export function estimateMaxTurnGrowth(model: string): number {
  const resolvedModel = getUpstreamModelName(model)
  return (
    getEffectiveContextWindowSize(resolvedModel) -
    getCompactionTriggerThreshold(resolvedModel)
  )
}

function getAutocompactBufferFromBudget(effectiveWindow: number): number {
  if (effectiveWindow <= 0) return 0
  if (effectiveWindow < 52_000) return 0.25 * effectiveWindow
  if (effectiveWindow >= 800_000) return 50_000
  if (effectiveWindow >= 400_000) return 30_000
  return AUTOCOMPACT_BUFFER_TOKENS
}

/**
 * Context-aware autocompact buffer. Below E=52K the buffer is proportional
 * so small windows never produce a negative auto-compact threshold; at E=52K
 * it meets the 13K tier continuously. Larger windows keep their existing tiers.
 */
export function getAutocompactBufferTokens(model: string): number {
  return getAutocompactBufferFromBudget(
    getEffectiveContextWindowSize(getUpstreamModelName(model)),
  )
}

// Stop trying autocompact after this many consecutive failures.
// BQ 2026-03-10: 1,279 sessions had 50+ consecutive failures (up to 3,272)
// in a single session, wasting ~250K API calls/day globally.
const MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3

export function getAutoCompactThreshold(model: string): number {
  const effectiveContextWindow = getEffectiveContextWindowSize(
    getUpstreamModelName(model),
  )

  const autocompactThreshold =
    effectiveContextWindow - getAutocompactBufferTokens(model)

  // Override for easier testing of autocompact
  const envPercent = process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE
  if (envPercent) {
    const parsed = parseFloat(envPercent)
    if (!isNaN(parsed) && parsed > 0 && parsed <= 100) {
      const percentageThreshold = Math.floor(
        effectiveContextWindow * (parsed / 100),
      )
      return Math.min(percentageThreshold, autocompactThreshold)
    }
  }

  return autocompactThreshold
}

export function calculateTokenWarningState(
  tokenUsage: number,
  model: string,
): {
  percentLeft: number
  isAboveWarningThreshold: boolean
  isAboveErrorThreshold: boolean
  isAboveAutoCompactThreshold: boolean
  isAtBlockingLimit: boolean
} {
  const resolvedModel = getUpstreamModelName(model)
  const autoCompactThreshold = getCompactionTriggerThreshold(resolvedModel)
  const effectiveWindow = getEffectiveContextWindowSize(resolvedModel)
  const threshold = isAutoCompactEnabled()
    ? autoCompactThreshold
    : effectiveWindow

  const percentLeft =
    threshold > 0
      ? Math.max(0, Math.round(((threshold - tokenUsage) / threshold) * 100))
      : 0

  const warningThreshold = threshold - WARNING_THRESHOLD_BUFFER_TOKENS
  const errorThreshold = threshold - ERROR_THRESHOLD_BUFFER_TOKENS

  const isAboveWarningThreshold = tokenUsage >= warningThreshold
  const isAboveErrorThreshold = tokenUsage >= errorThreshold

  const isAboveAutoCompactThreshold =
    isAutoCompactEnabled() &&
    autoCompactThreshold > 0 &&
    tokenUsage >= autoCompactThreshold

  const actualContextWindow = effectiveWindow
  const defaultBlockingLimit =
    actualContextWindow - MANUAL_COMPACT_BUFFER_TOKENS

  // Allow override for testing
  const blockingLimitOverride = process.env.CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE
  const parsedOverride = blockingLimitOverride
    ? parseInt(blockingLimitOverride, 10)
    : NaN
  const blockingLimit =
    !isNaN(parsedOverride) && parsedOverride > 0
      ? parsedOverride
      : defaultBlockingLimit

  const isAtBlockingLimit = tokenUsage >= blockingLimit

  return {
    percentLeft,
    isAboveWarningThreshold,
    isAboveErrorThreshold,
    isAboveAutoCompactThreshold,
    isAtBlockingLimit,
  }
}

export function isAutoCompactEnabled(): boolean {
  if (isEnvTruthy(process.env.DISABLE_COMPACT)) {
    return false
  }
  // Allow disabling just auto-compact (keeps manual /compact working)
  if (isEnvTruthy(process.env.DISABLE_AUTO_COMPACT)) {
    return false
  }
  // Check if user has disabled auto-compact in their settings
  const userConfig = getGlobalConfig()
  return userConfig.autoCompactEnabled
}

export async function isAutoCompactSuppressed(
  querySource?: QuerySource,
): Promise<boolean> {
  if (querySource === 'session_memory' || querySource === 'compact') {
    return true
  }
  if (feature('CONTEXT_COLLAPSE') && querySource === 'marble_origami') {
    return true
  }
  if (!isAutoCompactEnabled()) return true

  if (feature('REACTIVE_COMPACT')) {
    if (getFeatureValue_CACHED_MAY_BE_STALE('tengu_cobalt_raccoon', false)) {
      return true
    }
  }

  if (feature('CONTEXT_COLLAPSE')) {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { isContextCollapseEnabled } =
      require('../contextCollapse/index.js') as typeof import('../contextCollapse/index.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    if (isContextCollapseEnabled()) return true
  }
  return false
}

function passesRecompactionSpacing(
  tokenCount: number,
  effectiveWindow: number,
  tracking?: AutoCompactTrackingState,
): boolean {
  if (tracking?.lastCompactPostTokens === undefined) return true
  const spacing = Math.max(15_000, 0.15 * Math.max(0, effectiveWindow))
  return tokenCount >= tracking.lastCompactPostTokens + spacing
}

export async function shouldAutoCompact(
  messages: Message[],
  model: string,
  querySource?: QuerySource,
  // Snip removes messages but the surviving assistant's usage still reflects
  // pre-snip context, so tokenCountWithEstimation can't see the savings.
  // Subtract the rough-delta that snip already computed.
  snipTokensFreed = 0,
  // Payload estimate (system + tools + messages) used when no message carries
  // a usable server usage.
  payloadEstimate?: number,
): Promise<boolean> {
  if (await isAutoCompactSuppressed(querySource)) return false

  const resolvedModel = getUpstreamModelName(model)
  const tokenCount =
    contextTokenCountWithFallback(messages, payloadEstimate) - snipTokensFreed
  const threshold = getCompactionTriggerThreshold(resolvedModel)
  const effectiveWindow = getEffectiveContextWindowSize(resolvedModel)

  logForDebugging(
    `autocompact: tokens=${tokenCount} threshold=${threshold} effectiveWindow=${effectiveWindow}${snipTokensFreed > 0 ? ` snipFreed=${snipTokensFreed}` : ''}`,
  )

  return threshold > 0 && tokenCount >= threshold
}

export async function autoCompactIfNeeded(
  messages: Message[],
  toolUseContext: ToolUseContext,
  cacheSafeParams: CacheSafeParams,
  querySource?: QuerySource,
  tracking?: AutoCompactTrackingState,
  snipTokensFreed?: number,
  options?: {
    /**
     * The pre-dispatch budget gate already proved the payload cannot fit an
     * answer. Recovery skips the P threshold and spacing guard, but keeps
     * user settings, query-source guards and the circuit breaker.
     */
    reason?: 'budget-starved'
  },
): Promise<{
  wasCompacted: boolean
  compactionResult?: CompactionResult
  consecutiveFailures?: number
}> {
  // Circuit breaker: stop retrying after N consecutive failures.
  if (
    tracking?.consecutiveFailures !== undefined &&
    tracking.consecutiveFailures >= MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES
  ) {
    return { wasCompacted: false }
  }

  // Thresholds must be resolved against the model the request is budgeted
  // against (OpenAI aliases map to the upstream key).
  const model = getUpstreamModelName(toolUseContext.options.mainLoopModel)
  const payloadEstimate = estimateTokensFromPayload({
    system: cacheSafeParams?.systemPrompt,
    messages,
    tools: toolUseContext.options.tools,
  })
  const tokenCount =
    contextTokenCountWithFallback(messages, payloadEstimate) -
    (snipTokensFreed ?? 0)
  const effectiveWindow = getEffectiveContextWindowSize(model)

  let shouldCompact: boolean
  if (options?.reason === 'budget-starved') {
    shouldCompact = !(await isAutoCompactSuppressed(querySource))
  } else {
    shouldCompact =
      (await shouldAutoCompact(
        messages,
        model,
        querySource,
        snipTokensFreed,
        payloadEstimate,
      )) && passesRecompactionSpacing(tokenCount, effectiveWindow, tracking)
  }

  if (!shouldCompact) {
    return { wasCompacted: false }
  }

  const recompactionInfo: RecompactionInfo = {
    isRecompactionInChain: tracking?.compacted === true,
    turnsSincePreviousCompact: tracking?.turnCounter ?? -1,
    previousCompactTurnId: tracking?.turnId,
    autoCompactThreshold: getCompactionTriggerThreshold(model),
    querySource,
  }

  // EXPERIMENT: Try session memory compaction first
  const sessionMemoryResult = await trySessionMemoryCompaction(
    messages,
    toolUseContext.agentId,
    recompactionInfo.autoCompactThreshold,
  )
  if (sessionMemoryResult) {
    // Reset lastSummarizedMessageId since session memory compaction prunes messages
    // and the old message UUID will no longer exist after the REPL replaces messages
    setLastSummarizedMessageId(undefined)
    runPostCompactCleanup(querySource)
    // Reset cache read baseline so the post-compact drop isn't flagged as a
    // break. compactConversation does this internally; SM-compact doesn't.
    // BQ 2026-03-01: missing this made 20% of tengu_prompt_cache_break events
    // false positives (systemPromptChanged=true, timeSinceLastAssistantMsg=-1).
    if (feature('PROMPT_CACHE_BREAK_DETECTION')) {
      notifyCompaction(querySource ?? 'compact', toolUseContext.agentId)
    }
    markPostCompaction()
    return {
      wasCompacted: true,
      compactionResult: sessionMemoryResult,
    }
  }

  try {
    const compactionResult = await compactConversation(
      messages,
      toolUseContext,
      cacheSafeParams,
      true, // Suppress user questions for autocompact
      undefined, // No custom instructions for autocompact
      true, // isAutoCompact
      recompactionInfo,
    )

    // Reset lastSummarizedMessageId since legacy compaction replaces all messages
    // and the old message UUID will no longer exist in the new messages array
    setLastSummarizedMessageId(undefined)
    runPostCompactCleanup(querySource)

    return {
      wasCompacted: true,
      compactionResult,
      // Reset failure count on success
      consecutiveFailures: 0,
    }
  } catch (error) {
    if (!hasExactErrorMessage(error, ERROR_MESSAGE_USER_ABORT)) {
      logError(error)
    }
    // Increment consecutive failure count for circuit breaker.
    // The caller threads this through autoCompactTracking so the
    // next query loop iteration can skip futile retry attempts.
    // This is the OUTER counter: one increment per compactConversation
    // call, no matter how many PTL shrink attempts happened inside it.
    const prevFailures = tracking?.consecutiveFailures ?? 0
    const nextFailures = prevFailures + 1
    logForDebugging(
      `autocompact: outer failure ${nextFailures}/${MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES} (inner PTL attempts are counted separately in compact.ts)`,
      { level: 'warn' },
    )
    if (nextFailures >= MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES) {
      logForDebugging(
        `autocompact: circuit breaker tripped after ${nextFailures} consecutive failures — skipping future attempts this session`,
        { level: 'warn' },
      )
    }
    return { wasCompacted: false, consecutiveFailures: nextFailures }
  }
}
