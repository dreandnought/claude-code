/**
 * Blocking-limit recovery coordinator.
 *
 * When the context is past the blocking limit the main request must not be
 * sent. Two recoveries can shrink the history — reactive compact (on a
 * withheld PTL) and autocompact — and both send the same summary request, so
 * letting them run back to back in one turn doubles the cost of exactly the
 * request that is already too large.
 *
 * The coordinator answers one question per turn: which channel, if any, gets
 * to compact. Rules:
 *
 * - reactive compact first when it is enabled;
 * - autocompact when reactive is off;
 * - exactly one attempt per turn: a failure is reused, never retried through
 *   the other channel;
 * - nothing when both channels are off — the caller surfaces a synthetic PTL
 *   and `budget.starved` remains the last pre-dispatch guard.
 */
export type CompactionChannel = 'reactive' | 'autocompact' | 'none'

export type BlockingRecoveryOptions = {
  reactiveEnabled: boolean
  autoCompactEnabled: boolean
}

export class BlockingRecoveryCoordinator {
  private attempted = false
  private failed = false

  constructor(private readonly options: BlockingRecoveryOptions) {}

  /** Channel allowed to compact right now; consumes the single attempt. */
  next(): CompactionChannel {
    if (this.failed || this.attempted) return 'none'
    if (!this.options.reactiveEnabled && !this.options.autoCompactEnabled) {
      return 'none'
    }
    this.attempted = true
    return this.options.reactiveEnabled ? 'reactive' : 'autocompact'
  }

  /** The attempt could not shrink the history; do not try again this turn. */
  recordFailure(): void {
    this.failed = true
  }

  /** A compaction already happened this turn (any path). */
  recordAttempt(): void {
    this.attempted = true
  }

  get hasAttempted(): boolean {
    return this.attempted
  }

  get hasFailed(): boolean {
    return this.failed
  }
}
