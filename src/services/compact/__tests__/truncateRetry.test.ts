import { describe, expect, test } from 'bun:test'
import type {
  AssistantMessage,
  Message,
  UserMessage,
} from '../../../types/message.js'
import {
  shrinkForRetry,
  truncateHeadForPTLRetry,
  truncateHeadToTokenBudget,
} from '../compact.js'

const OMITTED = '[tool output omitted to fit the compaction window]'
const BIG = 'A'.repeat(40_000) // ≈10k tokens at chars/4

function userText(text: string): UserMessage {
  return { type: 'user', message: { role: 'user', content: text } } as any
}

function assistantWithToolUses(id: string, toolUseIds: string[]): Message {
  return {
    type: 'assistant',
    message: {
      id,
      role: 'assistant',
      content: toolUseIds.map(toolUseId => ({
        type: 'tool_use',
        id: toolUseId,
        name: 'Read',
        input: {},
      })),
    },
  } as any
}

function userWithToolResults(pairs: Array<[string, string]>): UserMessage {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: pairs.map(([toolUseId, content]) => ({
        type: 'tool_result',
        tool_use_id: toolUseId,
        content,
      })),
    },
  } as any
}

function blocksOf(message: Message): Array<Record<string, unknown>> {
  return (message as UserMessage).message.content as unknown as Array<
    Record<string, unknown>
  >
}

describe('truncateHeadToTokenBudget — single API round', () => {
  test('elides the oldest tool results and keeps the newest payload', () => {
    const messages: Message[] = [
      assistantWithToolUses('a1', ['t1', 't2', 't3']),
      userWithToolResults([
        ['t1', BIG],
        ['t2', BIG],
        ['t3', BIG],
      ]),
    ]

    const out = truncateHeadToTokenBudget(messages, 12_000)

    expect(out).not.toBeNull()
    const blocks = blocksOf(out![1])
    // Pairing is preserved: every tool_result keeps its id.
    expect(blocks.map(b => b.tool_use_id)).toEqual(['t1', 't2', 't3'])
    expect(blocks[0]!.content).toBe(OMITTED)
    expect(blocks[1]!.content).toBe(OMITTED)
    // Newest payload survives when the budget allows it.
    expect(blocks[2]!.content).toBe(BIG)
  })

  test('truncates the only tool result instead of giving up', () => {
    const messages: Message[] = [
      assistantWithToolUses('a1', ['t1']),
      userWithToolResults([['t1', BIG]]),
    ]

    const out = truncateHeadToTokenBudget(messages, 3_000)

    expect(out).not.toBeNull()
    const [block] = blocksOf(out![1])
    expect(block!.tool_use_id).toBe('t1')
    expect(typeof block!.content).toBe('string')
    const content = block!.content as string
    expect(content.length).toBeLessThan(BIG.length)
    expect(content).toContain(OMITTED)
  })

  test('returns null when a single round has no tool results to elide', () => {
    const messages: Message[] = [
      assistantWithToolUses('a1', ['t1']),
      userText(BIG),
    ]

    expect(truncateHeadToTokenBudget(messages, 1_000)).toBeNull()
  })

  test('returns the input unchanged when it already fits', () => {
    const messages: Message[] = [
      assistantWithToolUses('a1', ['t1']),
      userWithToolResults([['t1', BIG]]),
    ]

    expect(truncateHeadToTokenBudget(messages, 1_000_000)).toBe(messages)
  })
})

describe('truncateHeadToTokenBudget — multi round regression', () => {
  test('drops whole rounds first and then fits the kept round', () => {
    const messages: Message[] = [
      userText('round one'),
      assistantWithToolUses('a1', ['t1']),
      userWithToolResults([['t1', BIG]]),
      userText('round two'),
      assistantWithToolUses('a2', ['t2']),
      userWithToolResults([['t2', BIG]]),
    ]

    const out = truncateHeadToTokenBudget(messages, 12_000)

    expect(out).not.toBeNull()
    expect(out!.length).toBeLessThan(messages.length)
    // The surviving payload still carries a complete tool_result.
    const results = out!.flatMap(m =>
      m.type === 'user' && Array.isArray(m.message?.content)
        ? blocksOf(m).filter(b => b.type === 'tool_result')
        : [],
    )
    expect(results.length).toBeGreaterThan(0)
    expect(results.every(b => typeof b.tool_use_id === 'string')).toBe(true)
  })
})

describe('truncateHeadForPTLRetry — single API round', () => {
  test('uses the server token gap to elide tool results', () => {
    const messages: Message[] = [
      assistantWithToolUses('a1', ['t1', 't2', 't3']),
      userWithToolResults([
        ['t1', BIG],
        ['t2', BIG],
        ['t3', BIG],
      ]),
    ]
    const ptl = {
      type: 'assistant',
      isApiErrorMessage: true,
      message: {
        id: 'err',
        role: 'assistant',
        content: [{ type: 'text', text: 'Prompt is too long' }],
      },
      errorDetails: 'prompt is too long: 38000 tokens > 20000 maximum',
    } as unknown as AssistantMessage

    const out = truncateHeadForPTLRetry(messages, ptl)

    expect(out).not.toBeNull()
    const blocks = blocksOf(out![1])
    expect(blocks[0]!.content).toBe(OMITTED)
    expect(blocks[1]!.content).toBe(OMITTED)
    expect(blocks[2]!.content).toBe(BIG)
  })
})

describe('truncateHeadToTokenBudget — array-form tool results', () => {
  test('keeps a text prefix and drops non-text blocks', () => {
    const image = {
      type: 'image',
      source: {
        type: 'base64',
        media_type: 'image/png',
        data: 'A'.repeat(2_000),
      },
    }
    const messages = [
      assistantWithToolUses('a1', ['t1']),
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 't1',
              content: [{ type: 'text', text: BIG }, image],
            },
          ],
        },
      },
    ] as unknown as Message[]

    const out = truncateHeadToTokenBudget(messages, 3_000)

    expect(out).not.toBeNull()
    const [block] = blocksOf(out![1])
    expect(block!.tool_use_id).toBe('t1')
    const content = block!.content as Array<Record<string, unknown>>
    expect(Array.isArray(content)).toBe(true)
    expect(content.some(child => child.type === 'image')).toBe(false)
    const textBlocks = content.filter(child => child.type === 'text')
    expect(textBlocks.length).toBeGreaterThan(0)
    expect(textBlocks.some(child => String(child.text).includes(OMITTED))).toBe(
      true,
    )
    expect(BIG.startsWith(String(textBlocks[0]!.text))).toBe(true)
    expect(String(textBlocks[0]!.text).length).toBeLessThan(BIG.length)
  })
})

describe('shrinkForRetry — proportional shrink makes no progress', () => {
  test('falls back to dropping an API round instead of giving up', () => {
    const filler = 'x'.repeat(400)
    const messages: Message[] = [
      userText(filler),
      assistantWithToolUses('a1', ['t1']),
      userWithToolResults([['t1', 'small result']]),
      userText(filler),
      assistantWithToolUses('a2', ['t2']),
      userWithToolResults([['t2', 'small result']]),
    ]
    const ptl = {
      type: 'assistant',
      isApiErrorMessage: true,
      message: {
        id: 'err',
        role: 'assistant',
        content: [{ type: 'text', text: 'Prompt is too long' }],
      },
      errorDetails: 'prompt is too long: 100001 tokens > 100000 maximum',
    } as unknown as AssistantMessage

    const out = shrinkForRetry({
      messages,
      ptlResponse: ptl,
      summaryTruncated: false,
      // Larger than the message estimate: truncateHeadToTokenBudget returns the
      // input unchanged, which used to end the retry loop on attempt #1.
      retryBudget: 1_000_000,
      attempts: 1,
    })

    expect(out).not.toBeNull()
    expect(out).not.toBe(messages)
    expect(JSON.stringify(out)).not.toBe(JSON.stringify(messages))
  })
})
