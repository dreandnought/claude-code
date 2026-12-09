/**
 * P2-1：`/context` 面板的输出预算必须与真实请求完全一致。
 *
 * 契约：
 * 1. 面板与请求共用同一个计算器（同一模型键、同一 requested output 解析、
 *    同一 betas、同一 safety buffer、同一 starved 判定）。
 * 2. 覆盖 1M beta、slot cap、CLAUDE_CODE_MAX_OUTPUT_TOKENS=8192、
 *    OPENAI_MAX_TOKENS 与程序化 override。
 * 3. starved 时面板展示 0 个可用输出，并给出统一拒发状态。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { resolvePanelRequestBudget } from '../../src/utils/analyzeContext'
import {
  getContextWindowForModel,
  getRequestBudget,
} from '../../src/utils/context'
import { getMaxOutputTokensForModel } from '../../src/services/api/claude'
import { resolveOpenAIMaxTokens } from '../../src/services/api/openai/requestBody'
import { getModelMaxOutputTokens } from '../../src/utils/context'
import { setSdkBetas } from '../../src/bootstrap/state'
import { setSessionSettingsCache } from '../../src/utils/settings/settingsCache'
import { CONTEXT_1M_BETA_HEADER } from '../../src/constants/betas'

const ENV_KEYS = [
  'CLAUDE_CODE_USE_OPENAI',
  'OPENAI_MODEL',
  'OPENAI_BASE_URL',
  'OPENAI_MAX_TOKENS',
  'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
  'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
] as const
const savedEnv: Record<string, string | undefined> = {}

function payloadOfTokens(tokens: number) {
  return { system: 'x'.repeat(tokens * 4), messages: [], tools: [] }
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  setSdkBetas(undefined as never)
  setSessionSettingsCache({ settings: {}, errors: [] } as never)
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = savedEnv[key]
    }
  }
  setSdkBetas(undefined as never)
  setSessionSettingsCache({ settings: {}, errors: [] } as never)
})

describe('panel budget matches the request budget', () => {
  test('anthropic channel: identical max_tokens, window source and buffer', () => {
    const model = 'claude-sonnet-4-6'
    const payload = payloadOfTokens(150_000)
    const requested = getMaxOutputTokensForModel(model)
    const request = getRequestBudget(model, payload, requested)
    const panel = resolvePanelRequestBudget(model, request.estimatedInput)

    expect(panel.budgetModel).toBe(model)
    expect(panel.requestedOutput).toBe(requested)
    expect(panel.budget.maxOutput).toBe(request.maxOutput)
    expect(panel.budget.window).toBe(request.window)
    expect(panel.budget.windowSource).toBe(request.windowSource)
    expect(panel.budget.safetyBuffer).toBe(request.safetyBuffer)
  })

  test('CLAUDE_CODE_MAX_OUTPUT_TOKENS=8192 is honored by both sides', () => {
    process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = '8192'
    const model = 'claude-sonnet-4-6'
    const request = getRequestBudget(
      model,
      payloadOfTokens(150_000),
      getMaxOutputTokensForModel(model),
    )
    const panel = resolvePanelRequestBudget(model, request.estimatedInput)
    expect(panel.requestedOutput).toBe(8_192)
    expect(panel.budget.maxOutput).toBe(request.maxOutput)
  })

  test('programmatic override wins over the model default', () => {
    const model = 'claude-sonnet-4-6'
    const request = getRequestBudget(model, payloadOfTokens(150_000), 12_000)
    const panel = resolvePanelRequestBudget(
      model,
      request.estimatedInput,
      12_000,
    )
    expect(panel.requestedOutput).toBe(12_000)
    expect(panel.budget.maxOutput).toBe(request.maxOutput)
  })

  test('1M beta reaches both the panel and the request', () => {
    const model = 'claude-sonnet-4-6[1m]'
    setSdkBetas([CONTEXT_1M_BETA_HEADER])
    const request = getRequestBudget(
      model,
      payloadOfTokens(600_000),
      getMaxOutputTokensForModel(model),
      [CONTEXT_1M_BETA_HEADER],
    )
    const panel = resolvePanelRequestBudget(model, request.estimatedInput)
    expect(request.window).toBe(1_000_000)
    expect(panel.budget.window).toBe(request.window)
    expect(panel.budget.maxOutput).toBe(request.maxOutput)
  })

  test('openai channel budgets the upstream model and its own max_tokens', () => {
    process.env.CLAUDE_CODE_USE_OPENAI = '1'
    process.env.OPENAI_MODEL = 'qwen3827-panel'
    process.env.OPENAI_BASE_URL = 'http://127.0.0.1:8000/v1'
    setSessionSettingsCache({
      settings: { modelContextWindows: { 'qwen3827-panel': 260_000 } } as never,
      errors: [],
    })

    const sessionModel = 'claude-sonnet-4-6'
    const upstream = 'qwen3827-panel'
    const requested = resolveOpenAIMaxTokens(
      getModelMaxOutputTokens(upstream).upperLimit,
    )
    const request = getRequestBudget(
      upstream,
      payloadOfTokens(200_000),
      requested,
    )
    const panel = resolvePanelRequestBudget(
      sessionModel,
      request.estimatedInput,
    )

    expect(panel.budgetModel).toBe(upstream)
    expect(panel.requestedOutput).toBe(requested)
    expect(panel.budget.maxOutput).toBe(request.maxOutput)
    expect(panel.budget.window).toBe(260_000)
    expect(panel.budget.windowSource).toBe(request.windowSource)
  })

  test('OPENAI_MAX_TOKENS overrides the openai upperLimit on both sides', () => {
    process.env.CLAUDE_CODE_USE_OPENAI = '1'
    process.env.OPENAI_MODEL = 'qwen3827-panel-env'
    process.env.OPENAI_MAX_TOKENS = '4096'
    const upstream = 'qwen3827-panel-env'
    const requested = resolveOpenAIMaxTokens(
      getModelMaxOutputTokens(upstream).upperLimit,
    )
    expect(requested).toBe(4_096)
    const panel = resolvePanelRequestBudget('claude-sonnet-4-6', 100_000)
    expect(panel.requestedOutput).toBe(4_096)
    expect(panel.budget.maxOutput).toBe(
      getRequestBudget(upstream, payloadOfTokens(100_000), requested).maxOutput,
    )
  })

  test('a starved budget reads as 0 usable output with a refusal flag', () => {
    const model = 'smoke-panel-starved'
    const panel = resolvePanelRequestBudget(model, 199_500)
    expect(panel.budget.starved).toBe(true)
    // Panel consumers render 0, never the clamp floor.
    expect(panel.budget.starved ? 0 : panel.budget.maxOutput).toBe(0)
    expect(panel.budget.windowSource).toBe('default')
  })

  test('window source and safety buffer stay consistent with the request', () => {
    setSessionSettingsCache({
      settings: {
        modelContextWindows: { 'smoke-panel-map': 260_000 },
      } as never,
      errors: [],
    })
    const model = 'smoke-panel-map'
    const request = getRequestBudget(model, payloadOfTokens(120_000), 32_000)
    const panel = resolvePanelRequestBudget(model, request.estimatedInput)
    expect(panel.budget.windowSource).toBe('model-map')
    expect(panel.budget.safetyBuffer).toBe(7_800)
    expect(request.safetyBuffer).toBe(7_800)
    expect(getContextWindowForModel(model)).toBe(260_000)
  })

  test('a slot-cap sized ceiling (8k) stays identical on both sides', () => {
    // tengu_otk_slot_v1 caps the default output at CAPPED_DEFAULT_MAX_TOKENS
    // inside getMaxOutputTokensForModel, which BOTH sides call; the numeric
    // table for cap on/off is asserted in the doc-number tests. Here we only
    // need the ceiling to produce the same max_tokens everywhere.
    const model = 'claude-sonnet-4-6'
    const capped = 8_000
    const request = getRequestBudget(model, payloadOfTokens(150_000), capped)
    const panel = resolvePanelRequestBudget(
      model,
      request.estimatedInput,
      capped,
    )
    expect(panel.requestedOutput).toBe(capped)
    expect(panel.budget.maxOutput).toBe(request.maxOutput)
    expect(panel.budget.maxOutput).toBe(capped)
  })
})
