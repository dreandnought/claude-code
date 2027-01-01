import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  estimateCompactionPointContinuous,
  estimateCompactionPointFromBudget,
  getAutoCompactThreshold,
  getCompactionTriggerThreshold,
  shouldAutoCompact,
} from '../../src/services/compact/autoCompact'
import { clearObservedContextLimits } from '../../src/utils/contextLimitOverride'
import { setSessionSettingsCache } from '../../src/utils/settings/settingsCache'
import { createUserMessage } from '../../src/utils/messages'

const ENV_KEYS = [
  'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
  'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
  'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
  'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE',
  'DISABLE_AUTO_COMPACT',
  'DISABLE_COMPACT',
] as const

function classicAc(E: number): number {
  const buffer =
    E <= 0
      ? 0
      : E < 52_000
        ? 0.25 * E
        : E < 400_000
          ? 13_000
          : E < 800_000
            ? 30_000
            : 50_000
  return E - buffer
}

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key]
  clearObservedContextLimits()
  setSessionSettingsCache({ settings: {}, errors: [] } as never)
})

afterEach(() => {
  for (const key of ENV_KEYS) delete process.env[key]
  clearObservedContextLimits()
  setSessionSettingsCache({ settings: {}, errors: [] } as never)
})

describe('unified compaction point curve', () => {
  test('integer P is non-decreasing by at most 1 over 1..450000 E, and P < AC for E > 0', () => {
    const violations: string[] = []
    for (let E = 1; E <= 450_000; E++) {
      const prev = estimateCompactionPointFromBudget(E - 1)
      const point = estimateCompactionPointFromBudget(E)
      const diff = point - prev
      if (diff < 0 || diff > 1) violations.push(`step at E=${E}: ${diff}`)
      if (point >= classicAc(E))
        violations.push(`P>=AC at E=${E}: ${point} >= ${classicAc(E)}`)
      if (violations.length >= 10) break
    }
    expect(violations).toEqual([])
  })

  test('continuous curve is strictly increasing and slope stays positive across joints', () => {
    const violations: string[] = []
    for (let E = -100; E <= 450_000; E += 1) {
      if (
        estimateCompactionPointContinuous(E + 0.25) <=
        estimateCompactionPointContinuous(E)
      ) {
        violations.push(String(E))
        if (violations.length >= 5) break
      }
    }
    expect(violations).toEqual([])
  })

  test('model window and output reserve variants follow the same E-axis curve', () => {
    for (const [window, maxOutput] of [
      [32_000, undefined],
      [64_000, '8000'],
      [128_000, '16000'],
      [220_000, undefined],
      [240_000, undefined],
      [260_000, undefined],
      [262_144, '64000'],
    ] as const) {
      if (maxOutput) process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = maxOutput
      else delete process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS
      const model = `monotonic-${window}-${maxOutput ?? 'default'}`
      setSessionSettingsCache({
        settings: { modelContextWindows: { [model]: window } } as never,
        errors: [],
      })
      const point = getCompactionTriggerThreshold(model)
      const ac = getAutoCompactThreshold(model)
      expect(point).toBeGreaterThanOrEqual(0)
      if (point > 0) expect(point).toBeLessThan(ac)
    }
  })

  test('small windows keep AC positive and avoid negative-threshold loops', () => {
    for (const window of [32_000, 40_000, 64_000]) {
      const model = `small-window-${window}`
      setSessionSettingsCache({
        settings: { modelContextWindows: { [model]: window } } as never,
        errors: [],
      })
      expect(getAutoCompactThreshold(model)).toBeGreaterThan(0)
    }
  })

  test('220K threshold boundary and auto-compact disable switch', async () => {
    const model = 'threshold-boundary-model'
    setSessionSettingsCache({
      settings: { modelContextWindows: { [model]: 220_000 } } as never,
      errors: [],
    })
    const messages = [createUserMessage({ content: 'test' })]
    expect(getCompactionTriggerThreshold(model)).toBe(160_000)
    expect(await shouldAutoCompact(messages, model, 'sdk', 0, 159_999)).toBe(
      false,
    )
    expect(await shouldAutoCompact(messages, model, 'sdk', 0, 160_000)).toBe(
      true,
    )

    process.env.DISABLE_AUTO_COMPACT = '1'
    expect(await shouldAutoCompact(messages, model, 'sdk', 0, 200_000)).toBe(
      false,
    )
  })
})
