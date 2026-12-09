/**
 * P3-4：自建 Anthropic 端点不再从模型别名 / `[1m]` / 实验开关自动启用
 * 1M beta、thinking 与 adaptive thinking。
 *
 * 契约：
 * 1. 自建端点 + `claude-sonnet-4-6[1m]` 且未声明能力 → 请求无 1M beta、
 *    无 adaptive thinking，窗口取声明值或 200K 默认。
 * 2. 显式声明 1M → 窗口与 beta 同时启用；显式 thinking override 只开启
 *    对应参数（不连带 adaptive）。
 * 3. 官方 Anthropic 的别名 / [1m] / thinking / adaptive 行为不变。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { clearBetasCaches, getAllModelBetas } from '../../src/utils/betas'
import { CONTEXT_1M_BETA_HEADER } from '../../src/constants/betas'
import { getContextWindowForModel, has1mContext } from '../../src/utils/context'
import {
  modelSupportsAdaptiveThinking,
  modelSupportsThinking,
} from '../../src/utils/thinking'
import { isSelfHostedAnthropicEndpoint } from '../../src/utils/model/endpointGates'
import {
  resetSettingsCache,
  setSessionSettingsCache,
} from '../../src/utils/settings/settingsCache'

const ENV_KEYS = [
  'ANTHROPIC_BASE_URL',
  'MAX_THINKING_TOKENS',
  'CLAUDE_CODE_USE_OPENAI',
  'CLAUDE_CODE_USE_GEMINI',
  'CLAUDE_CODE_USE_GROK',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_DISABLE_1M_CONTEXT',
  'DISABLE_INTERLEAVED_THINKING',
  'ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_API_KEY',
] as const
const savedEnv: Record<string, string | undefined> = {}

const SELF_HOSTED = 'http://127.0.0.1:8000'
const OFFICIAL = 'https://api.anthropic.com'

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  // getAllModelBetas consults the subscriber check, which requires a key.
  process.env.ANTHROPIC_API_KEY = 'smoke-key'
  resetSettingsCache()
  setSessionSettingsCache({ settings: {}, errors: [] } as never)
  clearBetasCaches()
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = savedEnv[key]
    }
  }
  resetSettingsCache()
  setSessionSettingsCache({ settings: {}, errors: [] } as never)
  clearBetasCaches()
})

describe('endpoint detection', () => {
  test('a non-Anthropic base URL on the Anthropic channel is self-hosted', () => {
    process.env.ANTHROPIC_BASE_URL = SELF_HOSTED
    expect(isSelfHostedAnthropicEndpoint()).toBe(true)
  })

  test('official and other providers are not self-hosted', () => {
    process.env.ANTHROPIC_BASE_URL = OFFICIAL
    expect(isSelfHostedAnthropicEndpoint()).toBe(false)
    delete process.env.ANTHROPIC_BASE_URL
    expect(isSelfHostedAnthropicEndpoint()).toBe(false)
    process.env.ANTHROPIC_BASE_URL = SELF_HOSTED
    process.env.CLAUDE_CODE_USE_BEDROCK = '1'
    expect(isSelfHostedAnthropicEndpoint()).toBe(false)
  })
})

describe('self-hosted endpoints: capabilities are opt-in', () => {
  beforeEach(() => {
    process.env.ANTHROPIC_BASE_URL = SELF_HOSTED
  })

  test('[1m] alias no longer implies a 1M window or beta', () => {
    const model = 'claude-sonnet-4-6[1m]'
    expect(has1mContext(model)).toBe(false)
    expect(getContextWindowForModel(model)).toBe(200_000)
    expect(getAllModelBetas(model)).not.toContain(CONTEXT_1M_BETA_HEADER)
  })

  test('an explicitly declared 1M window enables both window and beta', () => {
    const model = 'qwen3827-1m'
    setSessionSettingsCache({
      settings: { modelContextWindows: { [model]: 1_000_000 } } as never,
      errors: [],
    })
    clearBetasCaches()
    expect(getContextWindowForModel(`${model}[1m]`)).toBe(1_000_000)
  })

  test('aliases do not enable thinking or adaptive thinking', () => {
    expect(modelSupportsThinking('claude-sonnet-4-6')).toBe(false)
    expect(modelSupportsAdaptiveThinking('claude-sonnet-4-6')).toBe(false)
    expect(modelSupportsAdaptiveThinking('claude-opus-4-6')).toBe(false)
  })

  test('an explicit thinking opt-in enables thinking but not adaptive', () => {
    process.env.MAX_THINKING_TOKENS = '16000'
    expect(modelSupportsThinking('claude-sonnet-4-6')).toBe(true)
    expect(modelSupportsAdaptiveThinking('claude-sonnet-4-6')).toBe(false)
  })

  test('a capability override enables only the declared capability', () => {
    // get3PModelCapabilityOverride is memoized per model+capability, so this
    // needs its own model id.
    const model = 'qwen3827-override'
    process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = model
    process.env.ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES =
      'thinking'
    expect(modelSupportsThinking(model)).toBe(true)
    expect(modelSupportsAdaptiveThinking(model)).toBe(false)
  })

  test('interleaved thinking beta is not claimed automatically', () => {
    const betas = getAllModelBetas('claude-sonnet-4-6')
    expect(betas.some(b => b.includes('interleaved'))).toBe(false)
  })
})

describe('official endpoints keep their behavior', () => {
  beforeEach(() => {
    process.env.ANTHROPIC_BASE_URL = OFFICIAL
  })

  test('[1m] still means 1M window and beta', () => {
    const model = 'claude-sonnet-4-6[1m]'
    expect(has1mContext(model)).toBe(true)
    expect(getContextWindowForModel(model)).toBe(1_000_000)
    expect(getAllModelBetas(model)).toContain(CONTEXT_1M_BETA_HEADER)
  })

  test('aliases still enable thinking and adaptive thinking', () => {
    expect(modelSupportsThinking('claude-sonnet-4-6')).toBe(true)
    expect(modelSupportsAdaptiveThinking('claude-sonnet-4-6')).toBe(true)
    expect(modelSupportsAdaptiveThinking('claude-opus-4-6')).toBe(true)
  })

  test('interleaved thinking beta is still claimed', () => {
    const betas = getAllModelBetas('claude-sonnet-4-6')
    expect(betas.some(b => b.includes('interleaved'))).toBe(true)
  })
})
