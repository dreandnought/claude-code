import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  fitSummaryPayloadToBudget,
  shrinkSummaryForRetry,
} from '../../src/services/compact/compact'
import { getRequestBudget } from '../../src/utils/context'
import {
  isBudgetStarvedMessage,
  OUTPUT_API_ERROR_BUDGET_STARVED,
} from '../../src/utils/outputBudget'
import {
  createAssistantMessage,
  createUserMessage,
} from '../../src/utils/messages'
import { clearObservedContextLimits } from '../../src/utils/contextLimitOverride'
import { setSessionSettingsCache } from '../../src/utils/settings/settingsCache'
import type { AssistantMessage, Message } from '../../src/types/message'

const text = (n: number) => 'abcd '.repeat(Math.floor(n / 5))

function rounds(count: number, charsPerRound = 20_000) {
  const out: Message[] = []
  for (let i = 0; i < count; i++) {
    out.push(
      createUserMessage({ content: `${text(charsPerRound)} round-${i}` }),
      createAssistantMessage({ content: `${text(charsPerRound)} reply-${i}` }),
    )
  }
  return out
}

describe('summary budget closure', () => {
  beforeEach(() => {
    delete process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS
    delete process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS
    clearObservedContextLimits()
  })

  afterEach(() => {
    delete process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS
    delete process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS
    clearObservedContextLimits()
    setSessionSettingsCache({ settings: {}, errors: [] } as never)
  })

  test('fitSummaryPayloadToBudget shrinks an over-budget summary until the gate accepts it', () => {
    setSessionSettingsCache({
      settings: { modelContextWindows: { 'fit-model': 120_000 } } as never,
      errors: [],
    })
    const budgetOf = (messages: Message[]) =>
      getRequestBudget(
        'fit-model',
        { system: ['sys'], messages, tools: [] },
        20_000,
      )

    const start = rounds(40)
    const initial = budgetOf(start)
    expect(initial.starved).toBe(true)

    const fitted = fitSummaryPayloadToBudget({ messages: start, budgetOf })
    expect(fitted.budget.starved).toBe(false)
    expect(fitted.messages.length).toBeLessThan(start.length)
    expect(fitted.budget.estimatedInput).toBeLessThan(initial.estimatedInput)
  })

  test('irreducible summary input returns starved instead of dispatching', () => {
    setSessionSettingsCache({
      settings: { modelContextWindows: { 'tiny-fit-model': 40_000 } } as never,
      errors: [],
    })
    const budgetOf = (messages: Message[]) =>
      getRequestBudget(
        'tiny-fit-model',
        { system: ['s'.repeat(200_000)], messages, tools: [] },
        20_000,
      )
    const fitted = fitSummaryPayloadToBudget({ messages: rounds(3), budgetOf })
    expect(fitted.budget.starved).toBe(true)
  })

  test('shrinkSummaryForRetry keeps strict progress on budget-starved retries', () => {
    const messages = rounds(8, 50_000)
    const before = JSON.stringify(messages).length
    const next = shrinkSummaryForRetry({
      messages,
      ptlResponse: null,
      summaryTruncated: false,
      retryBudget: 2_000,
      attempts: 1,
    })
    expect(next).not.toBeNull()
    expect(JSON.stringify(next!).length).toBeLessThan(before)
  })

  test('budget_starved messages are structurally identifiable and query has no force backdoor', () => {
    const starved = {
      type: 'assistant',
      apiError: OUTPUT_API_ERROR_BUDGET_STARVED,
      isApiErrorMessage: true,
      message: { role: 'assistant', content: [] },
    } as unknown as AssistantMessage
    expect(isBudgetStarvedMessage(starved)).toBe(true)

    const querySource = readFileSync(
      join(import.meta.dir, '../../src/query.ts'),
      'utf-8',
    )
    expect(querySource).not.toContain('force: true')
    expect(querySource).toContain("reason: 'budget-starved'")
  })
})
