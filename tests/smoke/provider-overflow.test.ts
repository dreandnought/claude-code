/**
 * 基础能力冒烟测试：provider 上下文溢出错误识别与自学习解析
 *
 * 这是自定义上下文窗口（5e20fdd7）闭环的输入端：第三方 OpenAI 兼容端点在
 * 请求超长时返回各家不同文案，系统必须①认出这是溢出错误（触发 reactive
 * compact 重试）②从中解析出真实上限（remember per model）。文案匹配表是
 * 纯字符串契约，重构时最容易被改坏，这里逐 provider 钉住。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { APIError } from '@anthropic-ai/sdk'
import {
  createPromptTooLongErrorMessage,
  detectContextOverflowError,
  getAssistantMessageFromError,
  getPromptTooLongTokenGap,
  isPromptTooLongMessage,
  parseAdvertisedContextLimit,
  parsePromptTooLongTokenCounts,
  recordProvisionalOverflowLimit,
  resetProvisionalOverflowDownscale,
} from '../../src/services/api/errors'
import {
  clearObservedContextLimits,
  getObservedContextLimit,
  getObservedContextLimitEntry,
} from '../../src/utils/contextLimitOverride'
import { setSessionSettingsCache } from '../../src/utils/settings/settingsCache'

describe('overflow detection: cross-provider message corpus', () => {
  const overflowCases: Array<[string, string, number | undefined]> = [
    [
      'openai',
      "This model's maximum context length is 131072 tokens. Your request has 150000 input tokens.",
      131_072,
    ],
    ['qwen-dashscope', 'Range of input length should be [1, 129024]', 129_024],
    [
      'generic-too-long',
      'Input messages are too long for this model.',
      undefined,
    ],
    [
      'exceeds-maximum',
      "Your input exceeds the model's maximum context window.",
      undefined,
    ],
    [
      'anthropic-style',
      'input length and `max_tokens` exceed context limit',
      undefined,
    ],
    ['glm-zhipu-cn', '错误：输入内容过长，请缩短后重试', undefined],
    ['context-length-exceeded', 'context_length_exceeded', undefined],
  ]

  for (const [name, message, limit] of overflowCases) {
    test(`recognizes ${name} overflow`, () => {
      const detected = detectContextOverflowError(new Error(message))
      expect(detected, message).not.toBeNull()
      expect(detected?.limit).toBe(limit)
    })
  }

  test('does not misclassify unrelated errors as overflow', () => {
    for (const message of [
      'invalid api key provided',
      '429 rate limit exceeded',
      '502 bad gateway',
      'insufficient credits',
    ]) {
      expect(detectContextOverflowError(new Error(message)), message).toBeNull()
    }
  })

  test('media-size 413 keeps its own recovery path', () => {
    const detected = detectContextOverflowError(
      new Error('The image is too large, maximum size is 5MB'),
    )
    expect(detected).toBeNull()
  })
})

describe('advertised limit parsing', () => {
  test('parses X tokens > Y maximum form (limit is second number)', () => {
    expect(
      parseAdvertisedContextLimit(
        'prompt is too long: 137500 tokens > 135000 maximum',
      ),
    ).toBe(135_000)
  })

  test('parses range form', () => {
    expect(
      parseAdvertisedContextLimit('Range of input length should be [1, 32768]'),
    ).toBe(32_768)
  })

  test('rejects implausible numbers (<4096)', () => {
    expect(
      parseAdvertisedContextLimit('maximum context length is 100 tokens'),
    ).toBeUndefined()
  })

  test('returns undefined when no number present', () => {
    expect(parseAdvertisedContextLimit('input is too long')).toBeUndefined()
  })

  test('parses vLLM engine wording without a "tokens" suffix', () => {
    expect(
      parseAdvertisedContextLimit(
        'The decoder prompt (length 300000) is longer than the maximum model length of 262144.',
      ),
    ).toBe(262_144)
  })
})

describe('overflow classification (P1-6)', () => {
  beforeEach(() => {
    resetProvisionalOverflowDownscale()
    clearObservedContextLimits()
    setSessionSettingsCache({ settings: {}, errors: [] })
  })

  afterEach(() => {
    resetProvisionalOverflowDownscale()
    clearObservedContextLimits()
    setSessionSettingsCache({ settings: {}, errors: [] })
  })

  test('bare 413 is a request-body rejection and yields PTL', () => {
    const err = new APIError(
      413,
      undefined,
      'Request Entity Too Large',
      new Headers(),
    )
    const detected = detectContextOverflowError(err)
    expect(detected?.kind).toBe('request_body')
    expect(detected?.limit).toBeUndefined()
    expect(isPromptTooLongMessage(getAssistantMessageFromError(err, 'm'))).toBe(
      true,
    )
  })

  test('nginx-style HTML 413 is a request-body rejection', () => {
    const err = new APIError(
      413,
      undefined,
      '<html><head><title>413 Request Entity Too Large</title></head></html>',
      new Headers(),
    )
    const detected = detectContextOverflowError(err)
    expect(detected?.kind).toBe('request_body')
    expect(detected?.limit).toBeUndefined()
  })

  test('a 413 that names the model window stays a model-context overflow', () => {
    const err = new APIError(
      413,
      undefined,
      "This model's maximum context length is 262144 tokens",
      new Headers(),
    )
    const detected = detectContextOverflowError(err)
    expect(detected?.kind).toBe('model_context')
    expect(detected?.limit).toBe(262_144)
  })

  test('vLLM engine wording yields PTL and learns the window', () => {
    const err = new Error(
      'ValueError: The decoder prompt (length 300000) is longer than the maximum model length of 262144.',
    )
    expect(detectContextOverflowError(err)?.kind).toBe('model_context')
    const message = getAssistantMessageFromError(err, 'smoke-engine-model')
    expect(isPromptTooLongMessage(message)).toBe(true)
    expect(getObservedContextLimit('smoke-engine-model')).toBe(262_144)
  })

  test('engine wording exposes the limit but never an invented actual count', () => {
    const detail = 'is longer than the maximum model length of 262144'
    const parsed = parsePromptTooLongTokenCounts(detail)
    expect(parsed.limitTokens).toBe(262_144)
    expect(parsed.actualTokens).toBeUndefined()
    expect(
      getPromptTooLongTokenGap(createPromptTooLongErrorMessage(detail)),
    ).toBeUndefined()
  })

  test('openai wording exposes both counts and the gap', () => {
    const detail =
      "This model's maximum context length is 131072 tokens. However, you requested 150000 tokens (137500 in the messages, 12500 in the completion)."
    const parsed = parsePromptTooLongTokenCounts(detail)
    expect(parsed.limitTokens).toBe(131_072)
    expect(parsed.actualTokens).toBe(150_000)
    expect(
      getPromptTooLongTokenGap(createPromptTooLongErrorMessage(detail)),
    ).toBe(18_928)
  })

  test('"input X tokens > maximum Y" exposes both counts', () => {
    const detail = 'input 150000 tokens > maximum 131072'
    const parsed = parsePromptTooLongTokenCounts(detail)
    expect(parsed.actualTokens).toBe(150_000)
    expect(parsed.limitTokens).toBe(131_072)
    expect(
      getPromptTooLongTokenGap(createPromptTooLongErrorMessage(detail)),
    ).toBe(18_928)
  })

  test('self-hosted request-body 413 downscales to 80% and marks provisional', () => {
    const err = new APIError(
      413,
      undefined,
      'Request Entity Too Large',
      new Headers(),
    )
    getAssistantMessageFromError(err, 'smoke-413-model', {
      contextWindow: 200_000,
      isOfficialEndpoint: false,
    })
    expect(getObservedContextLimit('smoke-413-model')).toBe(160_000)
    expect(getObservedContextLimitEntry('smoke-413-model')?.source).toBe(
      'provisional-413',
    )
  })

  test('at most one downscale per user turn', () => {
    const err = new APIError(
      413,
      undefined,
      'Request Entity Too Large',
      new Headers(),
    )
    getAssistantMessageFromError(err, 'smoke-413-turn', {
      contextWindow: 200_000,
      isOfficialEndpoint: false,
    })
    expect(getObservedContextLimit('smoke-413-turn')).toBe(160_000)

    // A second rejection in the same turn must not compound 0.8^n.
    getAssistantMessageFromError(err, 'smoke-413-turn', {
      contextWindow: 160_000,
      isOfficialEndpoint: false,
    })
    expect(getObservedContextLimit('smoke-413-turn')).toBe(160_000)

    resetProvisionalOverflowDownscale()
    getAssistantMessageFromError(err, 'smoke-413-turn', {
      contextWindow: 160_000,
      isOfficialEndpoint: false,
    })
    expect(getObservedContextLimit('smoke-413-turn')).toBe(128_000)
  })

  test('a 413 that names a window uses it, never a ratio', () => {
    const err = new APIError(
      413,
      undefined,
      "This model's maximum context length is 262144 tokens",
      new Headers(),
    )
    getAssistantMessageFromError(err, 'smoke-413-named', {
      contextWindow: 200_000,
      isOfficialEndpoint: false,
    })
    expect(getObservedContextLimit('smoke-413-named')).toBe(262_144)
    expect(getObservedContextLimitEntry('smoke-413-named')?.source).toBe(
      'error-limit',
    )
  })

  test('official endpoints never get the proportional downscale', () => {
    const err = new APIError(
      413,
      undefined,
      'Request Entity Too Large',
      new Headers(),
    )
    getAssistantMessageFromError(err, 'smoke-413-official', {
      contextWindow: 200_000,
      isOfficialEndpoint: true,
    })
    expect(getObservedContextLimit('smoke-413-official')).toBeUndefined()
  })

  test('the downscale never goes below the 4096 floor', () => {
    expect(recordProvisionalOverflowLimit('smoke-413-floor', 4_500)).toBe(4_096)
    expect(getObservedContextLimit('smoke-413-floor')).toBe(4_096)
  })
})
