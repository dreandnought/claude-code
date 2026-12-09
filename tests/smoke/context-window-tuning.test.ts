/**
 * 批次2冒烟（2026-12-08 收尾）：G6 单轮增长上界分档 + G8 配置语义提示。
 *
 * 契约：
 * 1. estimateMaxTurnGrowth 按窗口分档（<200k→15k, 200k–400k→60k, ≥400k→90k
 *    的工具结果增长），260K 形态不再低估单轮增长导致预测式预压缩偏晚。
 * 2. contextWindowSettingWarnings 对 maxContextTokens 高于所有声明窗口给出
 *    非致命提示；非数字窗口值告警。
 * 3. openaiCompatWindowHint 在 cap>200K 且无 modelContextWindows 时提示
 *    端点窗口需显式声明（maxContextTokens 只向下钳制）。
 */
import { beforeEach, describe, expect, test } from 'bun:test'
import {
  estimateMaxTurnGrowth,
  estimateToolResultGrowth,
  getEffectiveContextWindowSize,
  getToolResultGrowthEstimate,
} from '../../src/services/compact/autoCompact'
import {
  clearObservedContextLimits,
  recordObservedContextLimit,
} from '../../src/utils/contextLimitOverride'
import {
  contextWindowSettingWarnings,
  openaiCompatWindowHint,
  sanitizeContextWindowSettings,
} from '../../src/utils/settings/validation'
import { setSessionSettingsCache } from '../../src/utils/settings/settingsCache'

/** Reserved summary output inside the effective window (default 32k → 20k). */
const RESERVED_OUTPUT = 20_000

/** Predictive compaction point for a declared window, default output ceiling. */
function predictivePoint(window: number): number {
  const effective = window - RESERVED_OUTPUT
  return effective - RESERVED_OUTPUT - estimateToolResultGrowth(effective)
}

describe('G6: continuous turn growth estimate', () => {
  beforeEach(() => {
    clearObservedContextLimits()
    setSessionSettingsCache({ settings: {}, errors: [] } as never)
  })

  test('anchors: 15k below 200k, 60k at the 260K-class window, 90k at 400k+', () => {
    expect(estimateToolResultGrowth(0)).toBe(15_000)
    expect(estimateToolResultGrowth(199_999)).toBe(15_000)
    expect(estimateToolResultGrowth(200_000)).toBe(15_000)
    expect(estimateToolResultGrowth(240_000)).toBe(60_000)
    expect(estimateToolResultGrowth(400_000)).toBe(90_000)
    expect(estimateToolResultGrowth(900_000)).toBe(90_000)
  })

  test('growth is monotonic non-decreasing and continuous at every joint', () => {
    let previous = estimateToolResultGrowth(0)
    for (let e = 1; e <= 500_000; e++) {
      const growth = estimateToolResultGrowth(e)
      expect(growth).toBeGreaterThanOrEqual(previous)
      expect(growth - previous).toBeLessThanOrEqual(2)
      previous = growth
    }
  })

  test('predictive point never moves more than 2 tokens per token of window', () => {
    let previous = predictivePoint(100_000)
    for (let w = 100_001; w <= 450_000; w++) {
      const point = predictivePoint(w)
      expect(Math.abs(point - previous)).toBeLessThanOrEqual(2)
      previous = point
    }
  })

  test('no cliff at 200k: 219999 and 220000 differ by one token', () => {
    expect(predictivePoint(219_999)).toBe(164_999)
    expect(predictivePoint(220_000)).toBe(165_000)
  })

  test('260K-class windows keep the 160000 predictive point', () => {
    expect(predictivePoint(260_000)).toBe(160_000)
    expect(predictivePoint(262_144)).toBe(161_742)
  })

  test('observed limit sweeping 300k → 199k produces no jump over 2 tokens', () => {
    setSessionSettingsCache({ settings: {}, errors: [] } as never)
    const model = 'smoke-g6-observed-sweep'
    let previous: number | undefined
    for (let window = 300_000; window >= 199_000; window--) {
      recordObservedContextLimit(model, window)
      const effective = getEffectiveContextWindowSize(model)
      const point =
        effective - RESERVED_OUTPUT - estimateToolResultGrowth(effective)
      if (previous !== undefined) {
        expect(Math.abs(point - previous)).toBeLessThanOrEqual(2)
      }
      previous = point
    }
  })

  test('model path matches the pure function', () => {
    setSessionSettingsCache({
      settings: {
        modelContextWindows: {
          'smoke-g6-small': 131_072,
          'smoke-g6-220k': 220_000,
          'smoke-g6-260k': 262_144,
          'smoke-g6-400k': 420_000,
        },
      } as never,
      errors: [],
    })
    expect(getToolResultGrowthEstimate('smoke-g6-small')).toBe(15_000)
    expect(getToolResultGrowthEstimate('smoke-g6-220k')).toBe(15_000)
    expect(getToolResultGrowthEstimate('smoke-g6-260k')).toBe(60_402)
    expect(getToolResultGrowthEstimate('smoke-g6-400k')).toBe(90_000)
  })

  test('estimateMaxTurnGrowth composes output + continuous tool growth', () => {
    setSessionSettingsCache({
      settings: {
        modelContextWindows: { 'smoke-g6-260k-b': 262_144 },
      } as never,
      errors: [],
    })
    expect(estimateMaxTurnGrowth('smoke-g6-260k-b')).toBe(20_000 + 60_402)
  })

  test('220k window: 165000 does not compact predictively, 165001 does', () => {
    setSessionSettingsCache({
      settings: { modelContextWindows: { 'smoke-g6-gate': 220_000 } } as never,
      errors: [],
    })
    const model = 'smoke-g6-gate'
    const threshold =
      getEffectiveContextWindowSize(model) - estimateMaxTurnGrowth(model)
    expect(threshold).toBe(165_000)
    // query.ts compares `currentTokens > predictiveThreshold`.
    expect(165_000 > threshold).toBe(false)
    expect(165_001 > threshold).toBe(true)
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
