/**
 * P3-5：文档数值与实现一致性（无模型、无 vLLM）。
 *
 * 契约：
 * 1. 文档里 262144 的两组数值（slot cap 关 / 开）由共享纯函数与真实模型路径
 *    双向校验，文档中出现的每个数字都能被重新算出来。
 * 2. 文档不再保留固定 60K 分档与固定 1K 请求余量的旧表述。
 * 3. 文档中的 JSON 配置示例可解析，且 modelContextWindows 条目落在合法区间。
 * 4. 清除命令、长上下文 dispatch 预算、metricsProbe、slot cap 前提都有说明。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  estimateMaxTurnGrowth,
  estimateToolResultGrowth,
  getAutoCompactThreshold,
  getEffectiveContextWindowSize,
} from '../../src/services/compact/autoCompact'
import { clearObservedContextLimits } from '../../src/utils/contextLimitOverride'
import { setSessionSettingsCache } from '../../src/utils/settings/settingsCache'

const DOC_PATH = join(
  import.meta.dir,
  '../../docs/features/custom-context-window.md',
)
const DOC = readFileSync(DOC_PATH, 'utf-8')

const MIN_WINDOW = 4_096
const MAX_WINDOW = 10_000_000

interface Row {
  label: string
  model: string
  window: number
  /** `CLAUDE_CODE_MAX_OUTPUT_TOKENS` used to emulate the slot cap. */
  maxOutputEnv?: string
  effective: number
  growth: number
  predictive: number
  threshold: number
}

/**
 * 两组前提：slot cap 关闭（默认输出 32k）与 slot cap 开启（输出 8k）。
 * 数值来自计划文档 §3.1 / P3-5，并由下面的纯函数与模型路径重新计算。
 */
const ROWS: Row[] = [
  {
    label: 'slot cap off, output 32k',
    model: 'doc-262144-cap-off',
    window: 262_144,
    effective: 242_144,
    growth: 60_402,
    predictive: 161_742,
    threshold: 229_144,
  },
  {
    label: 'slot cap on, output 8k',
    model: 'doc-262144-cap-on',
    window: 262_144,
    maxOutputEnv: '8000',
    effective: 254_144,
    growth: 62_652,
    predictive: 183_492,
    threshold: 241_144,
  },
]

function declareWindow(model: string, window: number): void {
  setSessionSettingsCache({
    settings: { modelContextWindows: { [model]: window } } as never,
    errors: [],
  })
}

beforeEach(() => {
  clearObservedContextLimits()
  delete process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS
  delete process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE
  delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
  setSessionSettingsCache({ settings: {}, errors: [] } as never)
})

afterEach(() => {
  delete process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS
  clearObservedContextLimits()
})

describe('P3-5: documented 262144 numbers', () => {
  for (const row of ROWS) {
    test(`${row.label}: pure functions reproduce the documented values`, () => {
      const maxOutput = Number(row.maxOutputEnv ?? 32_000)
      const reserved = Math.min(maxOutput, 20_000)
      const effective = row.window - reserved
      expect(effective).toBe(row.effective)
      expect(estimateToolResultGrowth(effective)).toBe(row.growth)
      expect(effective - reserved - row.growth).toBe(row.predictive)
    })

    test(`${row.label}: model path reproduces the documented values`, () => {
      if (row.maxOutputEnv !== undefined) {
        process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = row.maxOutputEnv
      }
      declareWindow(row.model, row.window)

      const effective = getEffectiveContextWindowSize(row.model)
      expect(effective).toBe(row.effective)
      expect(estimateToolResultGrowth(effective)).toBe(row.growth)
      expect(effective - estimateMaxTurnGrowth(row.model)).toBe(row.predictive)
      expect(getAutoCompactThreshold(row.model)).toBe(row.threshold)
    })

    test(`${row.label}: every documented number appears in the doc`, () => {
      for (const value of [
        row.effective,
        row.growth,
        row.predictive,
        row.threshold,
      ]) {
        expect(DOC).toContain(String(value))
      }
    })
  }

  test('the 131072 worked example still matches the formulas', () => {
    declareWindow('doc-131072', 131_072)
    const effective = getEffectiveContextWindowSize('doc-131072')
    expect(effective).toBe(111_072)
    expect(getAutoCompactThreshold('doc-131072')).toBe(98_072)
    expect(effective - 3_000).toBe(108_072)
    expect(estimateToolResultGrowth(effective)).toBe(15_000)
    expect(effective - estimateMaxTurnGrowth('doc-131072')).toBe(76_072)
    for (const value of [111_072, 98_072, 108_072, 15_000, 76_072]) {
      expect(DOC).toContain(String(value))
    }
  })

  test('growth anchors quoted in the doc match the implementation', () => {
    expect(estimateToolResultGrowth(200_000)).toBe(15_000)
    expect(estimateToolResultGrowth(240_000)).toBe(60_000)
    expect(estimateToolResultGrowth(400_000)).toBe(90_000)
    expect(DOC).toContain('E ≤ 200000')
    expect(DOC).toContain('240000 ≤ E < 400000')
    expect(DOC).toContain('E ≥ 400000')
  })
})

describe('P3-5: stale statements are gone', () => {
  test('no fixed 1k request margin', () => {
    expect(DOC).not.toContain('estimatedInput − 1k')
    expect(DOC).not.toContain('estimatedInput - 1k')
  })

  test('no fixed 60k growth tier', () => {
    expect(DOC).not.toContain('a **60k** single-turn growth estimate')
    expect(DOC).not.toContain('− maxOutput − 60000')
  })

  test('no flat "remembered per model" claim', () => {
    expect(DOC).not.toContain('remembered per model and applied')
  })
})

describe('P3-5: documented behaviour is present', () => {
  test('clear command, dispatch budget, metrics probe and slot cap premise', () => {
    expect(DOC).toContain('/context clear-observed')
    expect(DOC).toContain('--all')
    expect(DOC).toContain('CLAUDE_CODE_PERSIST_CONTEXT_LIMITS')
    expect(DOC).toContain('metricsProbe')
    expect(DOC).toContain('tengu_otk_slot_v1')
    expect(DOC).toContain('CAPPED_DEFAULT_MAX_TOKENS = 8000')
    expect(DOC).toContain('100000')
    expect(DOC).toContain('safetyBuffer')
  })

  test('timeouts quoted in the doc match longContext constants', () => {
    expect(DOC).toContain('600000 ms')
    expect(DOC).toContain('300000 ms')
    expect(DOC).toContain('120000 ms')
    expect(DOC).toContain('90000 ms')
  })
})

describe('P3-5: JSON examples in the doc parse and stay in range', () => {
  const blocks = [...DOC.matchAll(/```json\n([\s\S]*?)```/g)].map(m => m[1]!)

  test('at least the configuration examples are present', () => {
    expect(blocks.length).toBeGreaterThanOrEqual(3)
  })

  test('every block is valid JSON', () => {
    for (const block of blocks) {
      expect(() => JSON.parse(block)).not.toThrow()
    }
  })

  test('declared windows stay inside the accepted range', () => {
    let seen = 0
    for (const block of blocks) {
      const parsed = JSON.parse(block) as Record<string, unknown>
      const table = parsed.modelContextWindows
      if (table === undefined) continue
      expect(typeof table).toBe('object')
      for (const [model, value] of Object.entries(
        table as Record<string, unknown>,
      )) {
        expect(typeof value).toBe('number')
        expect(Number(value)).toBeGreaterThanOrEqual(MIN_WINDOW)
        expect(Number(value)).toBeLessThanOrEqual(MAX_WINDOW)
        expect(model.length).toBeGreaterThan(0)
        seen++
      }
    }
    expect(seen).toBeGreaterThan(0)
  })

  test('the queue example disables the metrics probe explicitly', () => {
    const queueBlock = blocks.find(b => b.includes('vllmQueueHints'))
    expect(queueBlock).toBeDefined()
    const parsed = JSON.parse(queueBlock!) as {
      vllmQueueHints: { metricsProbe: boolean }
    }
    expect(parsed.vllmQueueHints.metricsProbe).toBe(false)
  })
})
