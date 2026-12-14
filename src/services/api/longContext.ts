/**
 * Long-context request guards for self-hosted Anthropic endpoints.
 *
 * A vLLM-style endpoint does not emit a single SSE chunk until the whole
 * prompt has been prefilled, so a 200k+ request can sit silent for minutes.
 * This module relaxes the two timeouts that silence would otherwise trip,
 * plus the opt-in stream watchdog:
 *
 * - the non-streaming fallback would time out at 300s and re-send the full
 *   context;
 * - the stream watchdog (opt-in) would abort after 90s of silence.
 *
 * Everything here is scoped to self-hosted endpoints: official Anthropic
 * requests keep their existing timeouts, retry counts and watchdog default.
 *
 * A third guard — capping how many long-context sends a user turn may issue —
 * was removed: it counted every successful tool-loop request against one
 * per-turn pool, so a ≥100k session aborted at the 4th model call. Retry
 * amplification is governed by withRetry's own limit, as on official
 * endpoints.
 */

const SELF_HOSTED_FALLBACK_TIMEOUT_MS = 600_000
const OFFICIAL_FALLBACK_TIMEOUT_MS = 300_000
const REMOTE_FALLBACK_TIMEOUT_MS = 120_000
const SELF_HOSTED_STREAM_IDLE_TIMEOUT_MS = 600_000
const OFFICIAL_STREAM_IDLE_TIMEOUT_MS = 90_000

function envTruthy(value: string | undefined): boolean {
  if (!value) return false
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase().trim())
}

function parsePositiveInt(value: string | undefined): number | undefined {
  if (!value) return undefined
  const parsed = parseInt(value, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

/**
 * Per-attempt timeout for non-streaming fallback requests.
 * `API_TIMEOUT_MS` always wins; self-hosted endpoints get 10 minutes because
 * their prefill has no streaming progress to report.
 */
export function getNonstreamingFallbackTimeoutMs(options: {
  isSelfHosted: boolean
  isRemote: boolean
  env?: NodeJS.ProcessEnv
}): number {
  const env = options.env ?? process.env
  const override = parsePositiveInt(env.API_TIMEOUT_MS)
  if (override) return override
  if (options.isRemote) return REMOTE_FALLBACK_TIMEOUT_MS
  return options.isSelfHosted
    ? SELF_HOSTED_FALLBACK_TIMEOUT_MS
    : OFFICIAL_FALLBACK_TIMEOUT_MS
}

/**
 * Idle timeout for the opt-in stream watchdog. Explicit
 * `CLAUDE_STREAM_IDLE_TIMEOUT_MS` wins; otherwise self-hosted endpoints get
 * 10 minutes so a long prefill is not mistaken for a dead connection.
 */
export function getStreamIdleTimeoutMs(options: {
  isSelfHosted: boolean
  env?: NodeJS.ProcessEnv
}): number {
  const env = options.env ?? process.env
  const override = parsePositiveInt(env.CLAUDE_STREAM_IDLE_TIMEOUT_MS)
  if (override) return override
  return options.isSelfHosted
    ? SELF_HOSTED_STREAM_IDLE_TIMEOUT_MS
    : OFFICIAL_STREAM_IDLE_TIMEOUT_MS
}

export function isStreamWatchdogEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return envTruthy(env.CLAUDE_ENABLE_STREAM_WATCHDOG)
}

export type StreamIdleWatchdog = {
  reset: () => void
  clear: () => void
}

/**
 * Idle watchdog used by the streaming path. Kept here (instead of inline in
 * claude.ts) so the timing contract can be tested without a live stream.
 */
export function createStreamIdleWatchdog(options: {
  enabled: boolean
  idleTimeoutMs: number
  onTimeout: (idleTimeoutMs: number) => void
  onWarning?: (idleTimeoutMs: number) => void
}): StreamIdleWatchdog {
  let warningTimer: ReturnType<typeof setTimeout> | null = null
  let idleTimer: ReturnType<typeof setTimeout> | null = null

  function clear(): void {
    if (warningTimer !== null) {
      clearTimeout(warningTimer)
      warningTimer = null
    }
    if (idleTimer !== null) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
  }

  function reset(): void {
    clear()
    if (!options.enabled) return
    const warningMs = options.idleTimeoutMs / 2
    warningTimer = setTimeout(() => {
      options.onWarning?.(warningMs)
    }, warningMs)
    idleTimer = setTimeout(() => {
      options.onTimeout(options.idleTimeoutMs)
    }, options.idleTimeoutMs)
  }

  return { reset, clear }
}

/**
 * Stop reasons that mean "the model finished on its own".
 * Anything else on a self-hosted endpoint is either a truncation signal or a
 * shape we do not understand — and an un-understood shape must never be
 * accepted as a complete summary.
 */
export const COMPLETE_STOP_REASONS: readonly string[] = [
  'end_turn',
  'stop_sequence',
  'tool_use',
  'pause_turn',
  'refusal',
]

/**
 * Self-hosted Anthropic-compatible engines leak OpenAI-style `finish_reason`
 * values (`length`) through the Anthropic shape. Normalizing here keeps the
 * rest of the pipeline on the Anthropic vocabulary.
 */
export function normalizeStopReason(
  raw: unknown,
  options: { isSelfHosted: boolean },
): unknown {
  if (!options.isSelfHosted) return raw
  if (raw === 'length') return 'max_tokens'
  return raw
}

/**
 * Whether a summary response must be treated as cut off.
 *
 * Official endpoints keep the Anthropic contract: only `max_tokens` and
 * `model_context_window_exceeded` count. Self-hosted endpoints additionally
 * report `length`, and some omit the stop reason entirely when the answer was
 * cut — for those, a missing or unrecognized stop reason is treated as
 * truncation so the caller shrinks the input and retries instead of writing a
 * half summary into the transcript.
 */
export function isTruncatedStopReason(
  raw: unknown,
  options: { isSelfHosted: boolean },
): boolean {
  if (raw === 'max_tokens' || raw === 'model_context_window_exceeded') {
    return true
  }
  if (!options.isSelfHosted) return false
  if (raw === 'length') return true
  if (typeof raw !== 'string' || raw.trim() === '') return true
  return !COMPLETE_STOP_REASONS.includes(raw)
}
