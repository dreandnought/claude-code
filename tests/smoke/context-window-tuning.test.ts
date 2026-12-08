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
  getToolResultGrowthEstimate,
} from '../../src/services/compact/autoCompact'
import {
  contextWindowSettingWarnings,
  openaiCompatWindowHint,
} from '../../src/utils/settings/validation'
import { setSessionSettingsCache } from '../../src/utils/settings/settingsCache'

describe('G6: window-tiered turn growth estimate', () => {
  beforeEach(() => {
    setSessionSettingsCache({ settings: {}, errors: [] } as never)
  })

  test('small window keeps 15k tool growth', () => {
    setSessionSettingsCache({
      settings: { modelContextWindows: { 'smoke-g6-small': 131_072 } } as never,
      errors: [],
    })
    expect(getToolResultGrowthEstimate('smoke-g6-small')).toBe(15_000)
  })

  test('260K-class window uses 60k tool growth', () => {
    setSessionSettingsCache({
      settings: { modelContextWindows: { 'smoke-g6-260k': 262_144 } } as never,
      errors: [],
    })
    expect(getToolResultGrowthEstimate('smoke-g6-260k')).toBe(60_000)
  })

  test('400K+ window uses 90k tool growth', () => {
    setSessionSettingsCache({
      settings: { modelContextWindows: { 'smoke-g6-400k': 420_000 } } as never,
      errors: [],
    })
    expect(getToolResultGrowthEstimate('smoke-g6-400k')).toBe(90_000)
  })

  test('estimateMaxTurnGrowth composes output + tiered tool growth', () => {
    setSessionSettingsCache({
      settings: {
        modelContextWindows: { 'smoke-g6-260k-b': 262_144 },
      } as never,
      errors: [],
    })
    const growth = estimateMaxTurnGrowth('smoke-g6-260k-b')
    expect(growth).toBeGreaterThan(60_000)
  })
})

describe('G8: context-window setting semantics', () => {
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

  test('non-numeric window values warn', () => {
    const warnings = contextWindowSettingWarnings(
      { modelContextWindows: { qwen3827: 'big' } },
      'settings.json',
    )
    expect(warnings.length).toBe(1)
    expect(warnings[0]!.path).toBe('modelContextWindows.qwen3827')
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
