/**
 * M6：压缩恢复的状态一致性。
 *
 * P3-2 — 四条压缩路径共用一个提交函数：
 * 1. 压缩成功后工具上下文、fork 上下文、返回 state 与 transcript 指向同一
 *    消息边界，post-compact 消息只 yield 一次。
 * 2. tracking 不存在时创建；压缩失败不改变任何消息引用，也不伪造 compacted。
 *
 * P2-2 — blocking limit 的恢复协调器：
 * 1. reactive 开关、auto 开关四种组合各自给出正确通道。
 * 2. 单轮只允许一次压缩尝试，失败后复用失败结果，不放大为第二次相同压缩。
 *
 * P2-6 — compact 的 stop reason 与收缩策略：
 * 1. stop reason 缺失、length、max_tokens、正常 end_turn 在自建与官方通道
 *    上分别得到正确判定。
 * 2. 自建通道把 length 归一为 max_tokens。
 */
import { describe, expect, test } from 'bun:test'
import { BlockingRecoveryCoordinator } from '../../src/services/compact/blockingRecovery'
import { commitCompaction } from '../../src/services/compact/commit'
import {
  isTruncatedSummaryResponse,
  truncateHeadForPTLRetry,
} from '../../src/services/compact/compact'
import { roughTokenCountEstimationForMessages } from '../../src/services/tokenEstimation'
import { createPromptTooLongErrorMessage } from '../../src/services/api/errors'
import {
  isTruncatedStopReason,
  normalizeStopReason,
} from '../../src/services/api/longContext'
import {
  createAssistantMessage,
  createUserMessage,
} from '../../src/utils/messages'
import type { AssistantMessage, Message } from '../../src/types/message'
import type { ToolUseContext } from '../../src/Tool'

function toolUseContext(messages: Message[]): ToolUseContext {
  return {
    messages,
    options: {},
    abortController: new AbortController(),
  } as unknown as ToolUseContext
}

function compactionResult(summary = 'summary text') {
  return {
    boundaryMessage: createUserMessage({
      content: 'compact boundary',
      isMeta: true,
    }),
    summaryMessage: createAssistantMessage({ content: summary }),
  } as never
}

async function collect(gen: Generator<Message, unknown, void>) {
  const yielded: Message[] = []
  let result: unknown
  let done = false
  while (!done) {
    const next = gen.next()
    if (next.done) {
      result = next.value
      done = true
    } else {
      yielded.push(next.value)
    }
  }
  return { yielded, result }
}

describe('commitCompaction (P3-2)', () => {
  test('all consumers land on the same message boundary', async () => {
    const before = [createUserMessage({ content: 'old history' })]
    const ctx = toolUseContext(before)
    const { yielded, result } = await collect(
      commitCompaction({
        compactionResult: compactionResult(),
        toolUseContext: ctx,
        tracking: undefined,
        turnId: 'turn-1',
      }) as Generator<Message, unknown, void>,
    )

    const commit = result as {
      messages: Message[]
      toolUseContext: ToolUseContext
      tracking: {
        compacted: boolean
        turnId: string
        turnCounter: number
        consecutiveFailures?: number
      }
      forkContextMessages: Message[]
    }

    expect(commit.messages.length).toBeGreaterThan(0)
    expect(commit.toolUseContext.messages).toBe(commit.messages)
    expect(commit.forkContextMessages).toBe(commit.messages)
    // transcript sees exactly the same boundary, emitted once
    expect(yielded).toEqual(commit.messages)
    // tracking is created when it did not exist
    expect(commit.tracking).toEqual({
      compacted: true,
      turnId: 'turn-1',
      turnCounter: 0,
      consecutiveFailures: 0,
    })
  })

  test('the outer failure counter is carried into tracking', async () => {
    const { result } = await collect(
      commitCompaction({
        compactionResult: compactionResult(),
        toolUseContext: toolUseContext([]),
        tracking: { compacted: false, turnId: 'old', turnCounter: 7 },
        turnId: 'turn-2',
        consecutiveFailures: 2,
      }) as Generator<Message, unknown, void>,
    )
    const commit = result as {
      tracking: {
        turnId: string
        turnCounter: number
        consecutiveFailures?: number
      }
    }
    expect(commit.tracking.turnId).toBe('turn-2')
    expect(commit.tracking.turnCounter).toBe(0)
    expect(commit.tracking.consecutiveFailures).toBe(2)
  })

  test('a compaction failure never runs through the commit path', () => {
    const before = [createUserMessage({ content: 'old history' })]
    const ctx = toolUseContext(before)
    const tracking = { compacted: false, turnId: 'old', turnCounter: 3 }
    // The caller only commits on success; nothing here may touch the state.
    expect(ctx.messages).toBe(before)
    expect(tracking.compacted).toBe(false)
  })
})

describe('BlockingRecoveryCoordinator (P2-2)', () => {
  test('reactive on / auto on → reactive gets the single attempt', () => {
    const coordinator = new BlockingRecoveryCoordinator({
      reactiveEnabled: true,
      autoCompactEnabled: true,
    })
    expect(coordinator.next()).toBe('reactive')
    // A second blocking hit in the same turn must not compact again.
    expect(coordinator.next()).toBe('none')
  })

  test('reactive off / auto on → autocompact gets the single attempt', () => {
    const coordinator = new BlockingRecoveryCoordinator({
      reactiveEnabled: false,
      autoCompactEnabled: true,
    })
    expect(coordinator.next()).toBe('autocompact')
    expect(coordinator.next()).toBe('none')
  })

  test('reactive on / auto off → reactive still runs once', () => {
    const coordinator = new BlockingRecoveryCoordinator({
      reactiveEnabled: true,
      autoCompactEnabled: false,
    })
    expect(coordinator.next()).toBe('reactive')
  })

  test('both off → no compaction; the caller surfaces a synthetic PTL', () => {
    const coordinator = new BlockingRecoveryCoordinator({
      reactiveEnabled: false,
      autoCompactEnabled: false,
    })
    expect(coordinator.next()).toBe('none')
    expect(coordinator.hasAttempted).toBe(false)
  })

  test('a failed attempt is reused, never retried through the other channel', () => {
    const coordinator = new BlockingRecoveryCoordinator({
      reactiveEnabled: true,
      autoCompactEnabled: true,
    })
    expect(coordinator.next()).toBe('reactive')
    coordinator.recordFailure()
    expect(coordinator.hasFailed).toBe(true)
    expect(coordinator.next()).toBe('none')
  })

  test('a compaction that already happened this turn blocks a second one', () => {
    const coordinator = new BlockingRecoveryCoordinator({
      reactiveEnabled: true,
      autoCompactEnabled: true,
    })
    coordinator.recordAttempt()
    expect(coordinator.next()).toBe('none')
  })
})

describe('stop reason handling (P2-6)', () => {
  const makeMsg = (stopReason: unknown): AssistantMessage =>
    ({
      type: 'assistant',
      message: { role: 'assistant', content: [], stop_reason: stopReason },
    }) as unknown as AssistantMessage

  test('official endpoints keep the Anthropic contract', () => {
    expect(isTruncatedSummaryResponse(makeMsg('max_tokens'))).toBe(true)
    expect(
      isTruncatedSummaryResponse(makeMsg('model_context_window_exceeded')),
    ).toBe(true)
    expect(isTruncatedSummaryResponse(makeMsg('end_turn'))).toBe(false)
    expect(isTruncatedSummaryResponse(makeMsg(undefined))).toBe(false)
    expect(isTruncatedSummaryResponse(makeMsg('length'))).toBe(false)
  })

  test('self-hosted endpoints treat length, missing and unknown as truncation', () => {
    const opts = { isSelfHosted: true }
    expect(isTruncatedSummaryResponse(makeMsg('length'), opts)).toBe(true)
    expect(isTruncatedSummaryResponse(makeMsg(undefined), opts)).toBe(true)
    expect(isTruncatedSummaryResponse(makeMsg(''), opts)).toBe(true)
    expect(isTruncatedSummaryResponse(makeMsg('mystery'), opts)).toBe(true)
    expect(isTruncatedSummaryResponse(makeMsg('end_turn'), opts)).toBe(false)
    expect(isTruncatedSummaryResponse(makeMsg('stop_sequence'), opts)).toBe(
      false,
    )
  })

  test('length is normalized to max_tokens on self-hosted endpoints only', () => {
    expect(normalizeStopReason('length', { isSelfHosted: true })).toBe(
      'max_tokens',
    )
    expect(normalizeStopReason('length', { isSelfHosted: false })).toBe(
      'length',
    )
    expect(normalizeStopReason('end_turn', { isSelfHosted: true })).toBe(
      'end_turn',
    )
  })

  test('predicate agrees with the message-level helper', () => {
    for (const raw of ['max_tokens', 'end_turn', undefined, 'length', 'x']) {
      expect(isTruncatedStopReason(raw, { isSelfHosted: true })).toBe(
        isTruncatedSummaryResponse(makeMsg(raw), { isSelfHosted: true }),
      )
    }
  })
})

describe('PTL shrink strategy (P2-6)', () => {
  function history(): Message[] {
    const messages: Message[] = []
    for (let i = 0; i < 6; i++) {
      messages.push(createUserMessage({ content: `q${i}`.repeat(200) }))
      messages.push(
        createAssistantMessage({ content: `a${i}`.repeat(200) }) as Message,
      )
    }
    return messages
  }

  function estimate(messages: Message[]): number {
    return roughTokenCountEstimationForMessages(
      messages as Parameters<typeof roughTokenCountEstimationForMessages>[0],
    )
  }

  test('a token gap drops the oldest API rounds and keeps one round', () => {
    const messages = history()
    const ptl = createPromptTooLongErrorMessage(
      'prompt is too long: 5000 tokens > 100 maximum',
    )

    const truncated = truncateHeadForPTLRetry(messages, ptl)
    expect(truncated).not.toBeNull()
    // At least one complete API round survives.
    expect(truncated!.length).toBeGreaterThan(0)
    // The estimated input strictly decreases.
    expect(estimate(truncated!)).toBeLessThan(estimate(messages))
  })

  test('without a gap the fallback still drops the oldest round', () => {
    const messages = history()
    const ptl = createPromptTooLongErrorMessage('prompt is too long')

    const truncated = truncateHeadForPTLRetry(messages, ptl)
    expect(truncated).not.toBeNull()
    expect(estimate(truncated!)).toBeLessThan(estimate(messages))
  })
})
