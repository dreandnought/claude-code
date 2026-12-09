/**
 * P2-4：占位 usage 的统一判断与回退估算。
 *
 * 契约：
 * 1. `input + cache_creation + cache_read === 0` 一律视为占位值，包括只有
 *    output 的 usage；只有 cache read 的 usage 仍然有效。
 * 2. `tokenCountWithEstimation` 只在有效 usage 上锚定，向前寻找最近的有效
 *    输入 usage；没有有效值时由调用方提供包含 system 与 tools 的 payload 估算。
 * 3. `getCurrentUsage` 与主动压缩路径使用同一个判断。
 */
import { describe, expect, test } from 'bun:test'
import type { Message } from '../../src/types/message'
import {
  contextTokenCountWithFallback,
  getCurrentUsage,
  hasValidInputUsage,
  hasValidInputUsageInMessages,
  tokenCountWithEstimation,
} from '../../src/utils/tokens'

function assistant(
  usage: Record<string, number>,
  text = 'hello world',
): Message {
  return {
    type: 'assistant',
    uuid: `uuid-${Math.random()}`,
    message: {
      id: `msg_${Math.random()}`,
      role: 'assistant',
      content: [{ type: 'text', text }],
      model: 'claude-sonnet-4-20250514',
      usage,
    },
  } as unknown as Message
}

const ALL_ZERO = {
  input_tokens: 0,
  output_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
}
const OUTPUT_ONLY = {
  input_tokens: 0,
  output_tokens: 1_234,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
}
const CACHE_READ_ONLY = {
  input_tokens: 0,
  output_tokens: 40,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 120_000,
}
const NORMAL = {
  input_tokens: 1_000,
  output_tokens: 500,
  cache_creation_input_tokens: 200,
  cache_read_input_tokens: 100_000,
}

describe('placeholder usage predicate', () => {
  test('all-zero and output-only usages are placeholders', () => {
    expect(hasValidInputUsage(undefined)).toBe(false)
    expect(hasValidInputUsage(ALL_ZERO as never)).toBe(false)
    expect(hasValidInputUsage(OUTPUT_ONLY as never)).toBe(false)
  })

  test('cache-read-only and normal usages are valid', () => {
    expect(hasValidInputUsage(CACHE_READ_ONLY as never)).toBe(true)
    expect(hasValidInputUsage(NORMAL as never)).toBe(true)
  })

  test('message scan agrees with the per-usage predicate', () => {
    const messages = [
      assistant(NORMAL),
      assistant(OUTPUT_ONLY),
      assistant(ALL_ZERO),
    ]
    expect(hasValidInputUsageInMessages(messages)).toBe(true)
    expect(hasValidInputUsageInMessages([assistant(ALL_ZERO)])).toBe(false)
    expect(hasValidInputUsageInMessages([])).toBe(false)
  })
})

describe('getCurrentUsage placeholder handling', () => {
  test('placeholder usages are skipped in favor of the last valid one', () => {
    const messages = [
      assistant(NORMAL),
      assistant(OUTPUT_ONLY),
      assistant(ALL_ZERO),
    ]
    expect(getCurrentUsage(messages)?.input_tokens).toBe(1_000)
    expect(getCurrentUsage(messages)?.cache_read_input_tokens).toBe(100_000)
  })

  test('an output-only tail never hides a cache-read-only usage', () => {
    const messages = [assistant(CACHE_READ_ONLY), assistant(OUTPUT_ONLY)]
    expect(getCurrentUsage(messages)?.cache_read_input_tokens).toBe(120_000)
  })

  test('returns null when every usage is a placeholder', () => {
    expect(
      getCurrentUsage([assistant(ALL_ZERO), assistant(OUTPUT_ONLY)]),
    ).toBeNull()
  })
})

describe('context token count with fallback', () => {
  test('a placeholder tail does not anchor the count', () => {
    const messages = [assistant(NORMAL), assistant(OUTPUT_ONLY)]
    // Anchored on the valid usage: input + cache + output of NORMAL plus the
    // tail estimate — never the output-only record on its own.
    expect(tokenCountWithEstimation(messages)).toBeGreaterThan(100_000)
  })

  test('placeholder-only history falls back to the payload estimate', () => {
    const messages = [assistant(ALL_ZERO), assistant(OUTPUT_ONLY)]
    const messageOnly = tokenCountWithEstimation(messages)
    const payloadEstimate = messageOnly + 20_000 // system + tools

    expect(contextTokenCountWithFallback(messages)).toBe(messageOnly)
    expect(contextTokenCountWithFallback(messages, payloadEstimate)).toBe(
      payloadEstimate,
    )
    expect(payloadEstimate).toBeGreaterThan(messageOnly)
  })

  test('a valid usage keeps server usage + tail estimate, no double counting', () => {
    const messages = [assistant(NORMAL), assistant(OUTPUT_ONLY)]
    const payloadEstimate = 999_999
    expect(contextTokenCountWithFallback(messages, payloadEstimate)).toBe(
      tokenCountWithEstimation(messages),
    )
  })

  test('cache-read-only usage still anchors the count', () => {
    const messages = [assistant(CACHE_READ_ONLY)]
    expect(contextTokenCountWithFallback(messages, 999_999)).toBe(
      tokenCountWithEstimation(messages),
    )
    expect(tokenCountWithEstimation(messages)).toBeGreaterThan(120_000)
  })
})
