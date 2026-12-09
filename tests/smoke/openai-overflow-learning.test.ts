/**
 * 批次1冒烟（2026-12-08 收尾）：openai 通道 413/400 自学习 + 压缩摘要 think 前缀剥离。
 *
 * 契约：
 * 1. openai 路径的上下文溢出错误（vLLM 风格 400 "maximum context length is 262144"）
 *    必须写入 observed 学习表，下一轮 resolveContextWindow source=observed、
 *    window=真实值、auto 压缩阈值随之下移 —— 修复 2026-12-07 真机 P1 断线
 *    （旧行为：catch 只 yield 原文，从不学习，同一超限内容连续吃 400）。
 * 2. 非溢出错误（auth/429/网络）不得污染 observed。
 * 3. formatCompactSummary 仅剥离头部 "Thinking Process:" 式推理dump
 *    （到 </think> 或到结构化摘要标记），正常摘要零触碰。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  learnContextOverflowFromError,
  queryModelOpenAI,
} from '../../src/services/api/openai/index'
import { clearOpenAIClientCache } from '../../src/services/api/openai/client'
import {
  clearObservedContextLimits,
  getObservedContextLimit,
} from '../../src/utils/contextLimitOverride'
import {
  getContextWindowForModel,
  getRequestBudget,
} from '../../src/utils/context'
import {
  isPromptTooLongMessage,
  PROMPT_TOO_LONG_ERROR_MESSAGE,
} from '../../src/services/api/errors'
import type { AssistantMessage } from '../../src/types/message'
import { formatCompactSummary } from '../../src/services/compact/prompt'
import { setSessionSettingsCache } from '../../src/utils/settings/settingsCache'

const OPENAI_ENV_KEYS = [
  'OPENAI_MODEL',
  'OPENAI_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
] as const
const savedEnv: Record<string, string | undefined> = {}

describe('openai overflow learning (batch 1, 2026-12-08)', () => {
  beforeEach(() => {
    clearObservedContextLimits()
    setSessionSettingsCache({ settings: {}, errors: [] } as never)
  })

  test('vLLM-style 400 overflow records the real window', () => {
    const err = new Error(
      '400 {"error":{"message":"This model\'s maximum context length is 262144 tokens. However, you requested ... at least 262145 input tokens..."}}',
    )
    const out = learnContextOverflowFromError('qwen3827-smoke-1', err)
    expect(out).not.toBeNull()
    expect(out!.limit).toBe(262_144)
    expect(getObservedContextLimit('qwen3827-smoke-1')).toBe(262_144)
    // next-turn budget uses it even when config advertises more
    setSessionSettingsCache({
      settings: {
        modelContextWindows: { 'qwen3827-smoke-1': 300_000 },
      } as never,
      errors: [],
    })
    expect(getContextWindowForModel('qwen3827-smoke-1')).toBe(262_144)
  })

  test('non-overflow errors do not pollute observed', () => {
    const auth = new Error('401 incorrect API key')
    expect(learnContextOverflowFromError('qwen3827-smoke-2', auth)).toBeNull()
    expect(getObservedContextLimit('qwen3827-smoke-2')).toBeUndefined()
    const rate = new Error('429 Too Many Requests')
    expect(learnContextOverflowFromError('qwen3827-smoke-2', rate)).toBeNull()
    expect(getObservedContextLimit('qwen3827-smoke-2')).toBeUndefined()
    const network = new Error('fetch failed: ECONNREFUSED')
    expect(
      learnContextOverflowFromError('qwen3827-smoke-2', network),
    ).toBeNull()
    expect(getObservedContextLimit('qwen3827-smoke-2')).toBeUndefined()
  })

  test('threshold moves down after learning (observed < advertised)', () => {
    // advertised 300k, real 262144 → auto-compact threshold computed from 262144
    const err = new Error(
      "This model's maximum context length is 262144 tokens",
    )
    learnContextOverflowFromError('qwen3827-smoke-3', err)
    setSessionSettingsCache({
      settings: {
        modelContextWindows: { 'qwen3827-smoke-3': 300_000 },
      } as never,
      errors: [],
    })
    expect(getContextWindowForModel('qwen3827-smoke-3')).toBe(262_144)
  })
})

describe('openai overflow learning key (P1-1)', () => {
  beforeEach(() => {
    for (const key of OPENAI_ENV_KEYS) {
      savedEnv[key] = process.env[key]
      delete process.env[key]
    }
    clearObservedContextLimits()
    clearOpenAIClientCache()
    setSessionSettingsCache({ settings: {}, errors: [] } as never)
  })

  afterEach(() => {
    for (const key of OPENAI_ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = savedEnv[key]
      }
    }
    clearObservedContextLimits()
    clearOpenAIClientCache()
    setSessionSettingsCache({ settings: {}, errors: [] } as never)
  })

  const OVERFLOW_BODY = JSON.stringify({
    error: {
      message:
        "This model's maximum context length is 262144 tokens. However, you requested 300000 tokens.",
      type: 'invalid_request_error',
    },
  })

  async function runWithOverflow(options: {
    sessionModel: string
  }): Promise<AssistantMessage> {
    process.env.OPENAI_API_KEY = 'smoke-key'
    process.env.OPENAI_BASE_URL = 'http://127.0.0.1:9/v1'
    const fetchOverride = (async () =>
      new Response(OVERFLOW_BODY, {
        status: 400,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch

    const outputs: unknown[] = []
    for await (const output of queryModelOpenAI(
      [{ type: 'user', message: { role: 'user', content: 'hi' } }] as never,
      [] as never,
      [] as never,
      new AbortController().signal,
      {
        model: options.sessionModel,
        agents: [],
        querySource: 'repl_main_thread',
        fetchOverride,
      } as never,
    )) {
      outputs.push(output)
    }
    return outputs.at(-1) as AssistantMessage
  }

  const scenarios: Array<[string, () => void, string, string]> = [
    [
      'OPENAI_MODEL override',
      () => {
        process.env.OPENAI_MODEL = 'qwen3827-upstream'
      },
      'claude-sonnet-4-6',
      'qwen3827-upstream',
    ],
    [
      'claude alias mapped through DEFAULT_MODEL_MAP',
      () => {},
      'claude-sonnet-4-6',
      'gpt-4o',
    ],
    [
      'family default env var',
      () => {
        process.env.OPENAI_DEFAULT_SONNET_MODEL = 'qwen3827-family'
      },
      'claude-sonnet-4-6',
      'qwen3827-family',
    ],
  ]

  for (const [name, setup, sessionModel, upstreamModel] of scenarios) {
    test(`${name}: learning lands on the upstream model and drives the next budget`, async () => {
      setup()
      const last = await runWithOverflow({ sessionModel })

      expect(getObservedContextLimit(upstreamModel)).toBe(262_144)
      expect(getObservedContextLimit(sessionModel)).toBeUndefined()
      expect(getContextWindowForModel(upstreamModel)).toBe(262_144)

      const budget = getRequestBudget(upstreamModel, 'x'.repeat(4_000), 32_000)
      expect(budget.window).toBe(262_144)
      expect(budget.windowSource).toBe('observed')
    })
  }

  test('identical session and upstream model keeps the previous behavior', async () => {
    process.env.OPENAI_MODEL = 'qwen3827-same'
    const last = await runWithOverflow({ sessionModel: 'qwen3827-same' })
    expect(isPromptTooLongMessage(last)).toBe(true)
    expect(getObservedContextLimit('qwen3827-same')).toBe(262_144)
  })
})

describe('openai overflow PTL contract (P1-3)', () => {
  beforeEach(() => {
    for (const key of OPENAI_ENV_KEYS) {
      savedEnv[key] = process.env[key]
      delete process.env[key]
    }
    clearObservedContextLimits()
    clearOpenAIClientCache()
    setSessionSettingsCache({ settings: {}, errors: [] } as never)
  })

  afterEach(() => {
    for (const key of OPENAI_ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = savedEnv[key]
      }
    }
    clearObservedContextLimits()
    clearOpenAIClientCache()
    setSessionSettingsCache({ settings: {}, errors: [] } as never)
  })

  async function runWithStatus(status: number, body: string) {
    process.env.OPENAI_MODEL = 'qwen3827-ptl'
    process.env.OPENAI_API_KEY = 'smoke-key'
    process.env.OPENAI_BASE_URL = 'http://127.0.0.1:9/v1'
    const fetchOverride = (async () =>
      new Response(body, {
        status,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch

    const outputs: unknown[] = []
    for await (const output of queryModelOpenAI(
      [{ type: 'user', message: { role: 'user', content: 'hi' } }] as never,
      [] as never,
      [] as never,
      new AbortController().signal,
      {
        model: 'qwen3827-ptl',
        agents: [],
        querySource: 'repl_main_thread',
        fetchOverride,
      } as never,
    )) {
      outputs.push(output)
    }
    return outputs.at(-1) as AssistantMessage
  }

  test('overflow yields the shared prompt-too-long message and keeps details', async () => {
    const last = await runWithStatus(
      400,
      JSON.stringify({
        error: {
          message: "This model's maximum context length is 262144 tokens.",
        },
      }),
    )
    expect(isPromptTooLongMessage(last)).toBe(true)
    expect(last.error).toBe('invalid_request')
    expect(last.errorDetails).toContain('262144')
    // The old wording promised recovery "next turn"; recovery now happens in
    // this turn through reactive compact, so the text must not say otherwise.
    const text = (last.message.content as Array<{ text?: string }>)[0]?.text
    expect(text).toBe(PROMPT_TOO_LONG_ERROR_MESSAGE)
    expect(text).not.toContain('next turn')
    expect(getObservedContextLimit('qwen3827-ptl')).toBe(262_144)
  })

  test('non-overflow errors stay ordinary API errors', async () => {
    const last = await runWithStatus(
      401,
      JSON.stringify({ error: { message: 'incorrect API key provided' } }),
    )
    expect(isPromptTooLongMessage(last)).toBe(false)
    expect(last.apiError).toBe('api_error')
    expect(getObservedContextLimit('qwen3827-ptl')).toBeUndefined()
  })
})

describe('compact summary think-prefix strip (batch 1)', () => {
  test('strips leading Thinking Process dump up to close tag', () => {
    const raw =
      'Thinking Process:\n1. Analyze the request\n2. Write summary\n</think>\n<analysis>x</analysis><summary>\nKey facts\n</summary>'
    const out = formatCompactSummary(raw)
    expect(out).not.toContain('Thinking Process')
    expect(out).toContain('Key facts')
  })

  test('strips dump up to structural marker when no close tag', () => {
    const raw =
      'Thinking Process:\nlots of reasoning here\nmore reasoning\nSummary:\n- actual content line'
    const out = formatCompactSummary(raw)
    expect(out).not.toContain('lots of reasoning')
    expect(out).toContain('actual content line')
  })

  test('normal summary untouched (no think prefix)', () => {
    const raw = '<analysis>draft</analysis>\nSummary:\n- keep this\n- and this'
    const out = formatCompactSummary(raw)
    expect(out).toContain('keep this')
    expect(out).toContain('and this')
  })

  test('mid-text "thinking" mention is not stripped', () => {
    const raw =
      'Summary:\nThe user was thinking about options. <summary>body</summary>'
    const out = formatCompactSummary(raw)
    expect(out).toContain('was thinking about options')
  })
})
