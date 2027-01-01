/**
 * P3-5：文档数值与实现一致性（无模型、无 vLLM）。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  estimateCompactionPointFromBudget,
  getAutoCompactThreshold,
  getCompactionTriggerThreshold,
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
  maxOutputEnv?: string
  effective: number
  point: number
  acThreshold: number
}

const ROWS: Row[] = [
  {
    label: 'slot cap off, output 32k',
    model: 'doc-262144-cap-off',
    window: 262_144,
    effective: 242_144,
    point: 181_675,
    acThreshold: 229_144,
  },
  {
    label: 'slot cap on, output 8k',
    model: 'doc-262144-cap-on',
    window: 262_144,
    maxOutputEnv: '8000',
    effective: 254_144,
    point: 191_050,
    acThreshold: 241_144,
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
    test(`${row.label}: pure function reproduces the documented values`, () => {
      expect(estimateCompactionPointFromBudget(row.effective)).toBe(row.point)
    })

    test(`${row.label}: model path reproduces the documented values`, () => {
      if (row.maxOutputEnv !== undefined) {
        process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = row.maxOutputEnv
      }
      declareWindow(row.model, row.window)
      expect(getEffectiveContextWindowSize(row.model)).toBe(row.effective)
      expect(getCompactionTriggerThreshold(row.model)).toBe(row.point)
      expect(getAutoCompactThreshold(row.model)).toBe(row.acThreshold)
    })

    test(`${row.label}: every documented number appears in the doc`, () => {
      for (const value of [row.effective, row.point, row.acThreshold]) {
        expect(DOC).toContain(String(value))
      }
    })
  }

  test('the 131072 worked example matches the unified curve and UI state', () => {
    declareWindow('doc-131072', 131_072)
    expect(getEffectiveContextWindowSize('doc-131072')).toBe(111_072)
    expect(getCompactionTriggerThreshold('doc-131072')).toBe(77_424)
    expect(getAutoCompactThreshold('doc-131072')).toBe(98_072)
    for (const value of [111072, 77424, 98072, 108072, 57424]) {
      expect(DOC).toContain(String(value))
    }
  })

  test('curve anchors quoted in the doc match the implementation', () => {
    expect(estimateCompactionPointFromBudget(200_000)).toBe(160_000)
    expect(estimateCompactionPointFromBudget(240_000)).toBe(180_000)
    expect(estimateCompactionPointFromBudget(400_000)).toBe(305_000)
    expect(DOC).toContain('P(E) = 0.5E')
    expect(DOC).toContain('60000 < E ≤ 200000')
    expect(DOC).toContain('200000 < E ≤ 240000')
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
