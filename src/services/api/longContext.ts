/**
 * Long-context request guards for self-hosted Anthropic endpoints.
 *
 * A vLLM-style endpoint does not emit a single SSE chunk until the whole
 * prompt has been prefilled, so a 200k+ request can sit silent for minutes.
 * Three things used to multiply that cost:
 *
 * - the non-streaming fallback timed out at 300s and re-sent the full context;
 * - the stream watchdog (opt-in) aborted after 90s of silence and started a
 *   second retry chain;
 * - `withRetry` allowed up to 11 attempts per chain, and a fallback chain
 *   started its own counter.
 *
 * Everything here is scoped to self-hosted endpoints: official Anthropic
 * requests keep their existing timeouts, retry counts and watchdog default.
 */

export const LONG_CONTEXT_INPUT_THRESHOLD = 100_000
export const DEFAULT_LONG_CONTEXT_MAX_DISPATCHES = 3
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

export class LongContextDispatchExhaustedError extends Error {
  constructor(
    public readonly used: number,
    public readonly max: number,
  ) {
    super(
      `Long-context dispatch budget exhausted (${used}/${max} requests sent this turn); the last error is surfaced instead of re-sending the full context.`,
    )
    this.name = 'LongContextDispatchExhaustedError'
  }
}

type DispatchState = {
  armed: boolean
  used: number
  max: number
  /**
   * Whether the request currently being sent is itself long-context. Only
   * those sends cost a full prefill, so only they consume the budget; small
   * tool-loop follow-ups after a compaction must not drain it (2026-12-10
   * 真机：262k 窗口压缩后 main + 两次 tool 回环被计成 3/3，正常回合直接报错).
   */
  currentIsLong: boolean
}

const state: DispatchState = {
  armed: false,
  used: 0,
  max: 0,
  currentIsLong: false,
}

function resolveMaxDispatches(env: NodeJS.ProcessEnv = process.env): number {
  return (
    parsePositiveInt(env.CLAUDE_CODE_LONG_CONTEXT_MAX_DISPATCHES) ??
    DEFAULT_LONG_CONTEXT_MAX_DISPATCHES
  )
}

/** Start of a user turn: forget the previous turn's arming and counters. */
export function resetLongContextDispatchBudget(): void {
  state.armed = false
  state.used = 0
  state.max = 0
  state.currentIsLong = false
}

/**
 * Record whether the next send is long-context. Called next to the budget
 * computation so retries share the same classification.
 */
function noteDispatchInput(estimatedInput: number): boolean {
  const isLong =
    Number.isFinite(estimatedInput) &&
    estimatedInput >= LONG_CONTEXT_INPUT_THRESHOLD
  state.currentIsLong = isLong
  return isLong
}

/**
 * Arm the shared budget for this turn. Only self-hosted requests whose
 * estimated input is at least 100k tokens arm it; everything else keeps the
 * provider's normal retry behavior.
 */
export function armLongContextDispatchBudget(options: {
  estimatedInput: number
  isSelfHosted: boolean
  env?: NodeJS.ProcessEnv
}): void {
  const isLong = noteDispatchInput(options.estimatedInput)
  if (state.armed) return
  if (!options.isSelfHosted) return
  if (!isLong) {
    return
  }
  state.armed = true
  state.used = 0
  state.max = resolveMaxDispatches(options.env)
}

/**
 * Consume one dispatch. Returns false when the turn's budget is spent, so
 * `withRetry` surfaces the last error instead of re-sending the full context.
 * Unarmed requests always pass.
 */
export function consumeLongContextDispatch(): boolean {
  if (!state.armed) return true
  if (!state.currentIsLong) return true
  if (state.used >= state.max) return false
  state.used++
  return true
}

export function getLongContextDispatchState(): Readonly<DispatchState> {
  return state
}
