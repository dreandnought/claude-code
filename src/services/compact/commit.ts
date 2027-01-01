/**
 * Single place where a successful compaction becomes the new state.
 *
 * Every compaction path (pre-send autocompact, predictive, budget-starved,
 * reactive) used to commit by hand: some yielded the boundary and summary,
 * some replaced `messagesForQuery`, almost none rebuilt
 * `toolUseContext.messages` or `cacheSafeParams.forkContextMessages`, and
 * tracking was only updated when it already existed. A path that skipped one
 * of those left the tool context, the fork context and the transcript
 * pointing at different message boundaries — the next turn then re-estimated
 * the pre-compact history and starved forever.
 *
 * `commitCompaction` is a generator so callers can `yield*` it: it emits the
 * post-compact messages exactly once and returns the state every consumer must
 * share. A failed compaction never goes through here, so no message reference
 * changes and no `compacted` flag is invented.
 */
import type { ToolUseContext } from '../../Tool.js'
import type { Message } from '../../types/message.js'
import type { AutoCompactTrackingState } from './autoCompact.js'
import { buildPostCompactMessages, type CompactionResult } from './compact.js'

export type CompactionCommit = {
  /** Post-compact boundary + summary; the single new message boundary. */
  messages: Message[]
  /** toolUseContext rebuilt so tool execution sees the same boundary. */
  toolUseContext: ToolUseContext
  /** Tracking chain for the compaction, created when it did not exist. */
  tracking: AutoCompactTrackingState
  /** forkContextMessages for cacheSafeParams, on the same boundary. */
  forkContextMessages: Message[]
}

export function* commitCompaction(params: {
  compactionResult: CompactionResult
  toolUseContext: ToolUseContext
  tracking: AutoCompactTrackingState | undefined
  /** Fresh id for this compaction; `deps.uuid()` at the call site. */
  turnId: string
  /** Outer failure counter carried over from the compaction attempt. */
  consecutiveFailures?: number
}): Generator<Message, CompactionCommit, void> {
  const postCompactMessages = buildPostCompactMessages(params.compactionResult)
  for (const message of postCompactMessages) {
    yield message
  }
  const lastCompactPostTokens =
    params.compactionResult.truePostCompactTokenCount ??
    params.compactionResult.postCompactTokenCount
  return {
    messages: postCompactMessages,
    toolUseContext: {
      ...params.toolUseContext,
      messages: postCompactMessages,
    },
    tracking: {
      compacted: true,
      turnId: params.turnId,
      turnCounter: 0,
      consecutiveFailures: params.consecutiveFailures ?? 0,
      ...(lastCompactPostTokens !== undefined ? { lastCompactPostTokens } : {}),
    },
    forkContextMessages: postCompactMessages,
  }
}
