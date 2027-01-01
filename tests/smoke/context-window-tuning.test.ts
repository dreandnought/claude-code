/**
 * 压缩触发曲线与窗口配置语义冒烟测试。
 */
import { beforeEach, describe, expect, test } from 'bun:test'
import {
  estimateCompactionPointFromBudget,
  estimateMaxTurnGrowth,
  getCompactionTriggerThreshold,
  getEffectiveContextWindowSize,
} from '../../src/services/compact/autoCompact'
import { clearObservedContextLimits } from '../../src/utils/contextLimitOverride'
import {
  contextWindowSettingWarnings,
  openaiCompatWindowHint,
  sanitizeContextWindowSettings,
} from '../../src/utils/settings/validation'
import { setSessionSettingsCache } from '../../src/utils/settings/settingsCache'

describe('unified compaction point P(E)', () => {
  beforeEach(() => {
    clearObservedContextLimits()
    setSessionSettingsCache({ settings: {}, errors: [] } as never)
  })

  test('anchors and reserved-output defaults', () => {
    expect(estimateCompactionPointFromBudget(0)).toBe(0)
    expect(estimateCompactionPointFromBudget(60_000)).toBe(30_000)
    expect(estimateCompactionPointFromBudget(200_000)).toBe(160_000)
    expect(estimateCompactionPointFromBudget(240_000)).toBe(180_000)
    expect(estimateCompactionPointFromBudget(400_000)).toBe(305_000)
    expect(estimateCompactionPointFromBudget(800_000)).toBe(705_000)
  })

  test('220K–262144 windows follow the unified anchors', () => {
    expect(estimateCompactionPointFromBudget(200_000)).toBe(160_000)
    expect(estimateCompactionPointFromBudget(240_000)).toBe(180_000)
    expect(estimateCompactionPointFromBudget(242_144)).toBe(181_675)
  })

  test('model path resolves E from the model window and upstream key', () => {
    setSessionSettingsCache({
      settings: {
        modelContextWindows: {
          'smoke-p-220k': 220_000,
          'smoke-p-262144': 262_144,
        },
      } as never,
      errors: [],
    })
    const threshold220 = getCompactionTriggerThreshold('smoke-p-220k')
    const threshold262 = getCompactionTriggerThreshold('smoke-p-262144')
    expect(getEffectiveContextWindowSize('smoke-p-220k')).toBe(200_000)
    expect(threshold220).toBe(160_000)
    expect(threshold262).toBe(181_675)
    expect(estimateMaxTurnGrowth('smoke-p-220k')).toBe(200_000 - threshold220)
  })
})

describe('G8: context-window setting semantics', () => {
  beforeEach(() => {
    clearObservedContextLimits()
    setSessionSettingsCache({ settings: {}, errors: [] } as never)
  })

  test('cap above every declared window is flagged as inert', () => {
    const warnings = contextWindowSettingWarnings(
      {
        maxContextTokens: 300_000,
        modelContextWindows: { qwen3827: 262_144 },
      },
      'settings.json',
    )
    expect(warnings.length).toBe(1)
    expect(warnings[0]!.path).toBe('maxContextTokens')
    expect(warnings[0]!.message).toContain('no effect')
  })

  test('cap below declared window is silent', () => {
    const warnings = contextWindowSettingWarnings(
      {
        maxContextTokens: 240_000,
        modelContextWindows: { qwen3827: 262_144 },
      },
      'settings.json',
    )
    expect(warnings.length).toBe(0)
  })

  test('invalid entries are removed with a per-entry warning', () => {
    const data = {
      modelContextWindows: { qwen3827: 'big', good: 262_144 },
    } as Record<string, unknown>
    const warnings = sanitizeContextWindowSettings(data, 'settings.json')
    expect(warnings.length).toBe(1)
    expect(warnings[0]!.path).toBe('modelContextWindows.qwen3827')
    expect(warnings[0]!.message).toContain('removed')
    expect(
      (data.modelContextWindows as Record<string, unknown>).qwen3827,
    ).toBeUndefined()
    expect((data.modelContextWindows as Record<string, unknown>).good).toBe(
      262_144,
    )
  })

  test('openai-compat hint fires when cap>200K without declarations', () => {
    const hints = openaiCompatWindowHint(
      { maxContextTokens: 262_144 },
      'settings.json',
    )
    expect(hints.length).toBe(1)
    expect(hints[0]!.path).toBe('modelContextWindows')
  })

  test('openai-compat hint silent when declarations exist', () => {
    const hints = openaiCompatWindowHint(
      {
        maxContextTokens: 262_144,
        modelContextWindows: { qwen3827: 262_144 },
      },
      'settings.json',
    )
    expect(hints.length).toBe(0)
  })
})
