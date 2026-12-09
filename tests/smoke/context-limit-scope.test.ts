/**
 * P2-5：observed 学习表的 endpoint 隔离与持久化。
 *
 * 契约：
 * 1. 键是规范化 endpoint + model，同名模型在 200K / 260K 两个端点上互不影响。
 * 2. 尾斜杠、默认端口归一化后命中同一项；同主机不同路径不共享。
 * 3. 学习值落盘到项目缓存的 context-limits.json，重启后只恢复当前 endpoint。
 * 4. 清除命令同时清内存和磁盘（当前作用域 / 全部）。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  clearObservedContextLimitForScope,
  clearObservedContextLimits,
  getObservedContextLimit,
  getObservedContextLimitEntry,
  listObservedContextLimits,
  normalizeContextEndpoint,
  recordObservedContextLimit,
  resetObservedContextLimitsMemory,
} from '../../src/utils/contextLimitOverride'
import {
  createDiskObservedLimitStore,
  installContextLimitRuntime,
} from '../../src/utils/contextLimitRuntime'
import {
  getContextWindowForModel,
  getRequestBudget,
} from '../../src/utils/context'
import {
  resetSettingsCache,
  setSessionSettingsCache,
} from '../../src/utils/settings/settingsCache'

const ENV_KEYS = [
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_OPENAI',
  'OPENAI_BASE_URL',
] as const
const savedEnv: Record<string, string | undefined> = {}
let tempDir: string

const MODEL = 'qwen3827-scope'
const ENDPOINT_200K = 'http://127.0.0.1:8000/v1'
const ENDPOINT_260K = 'http://127.0.0.1:8001/v1'

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  tempDir = mkdtempSync(join(tmpdir(), 'ccb-context-limits-'))
  resetSettingsCache()
  setSessionSettingsCache({ settings: {}, errors: [] })
  clearObservedContextLimits()
  installContextLimitRuntime({ store: null })
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = savedEnv[key]
    }
  }
  rmSync(tempDir, { recursive: true, force: true })
  clearObservedContextLimits()
  installContextLimitRuntime({ store: null })
  resetSettingsCache()
  setSessionSettingsCache({ settings: {}, errors: [] })
})

describe('observed limits: endpoint isolation', () => {
  test('same model on a 200K and a 260K endpoint stay independent', () => {
    process.env.ANTHROPIC_BASE_URL = ENDPOINT_200K
    recordObservedContextLimit(MODEL, 200_000)
    expect(getContextWindowForModel(MODEL)).toBe(200_000)

    process.env.ANTHROPIC_BASE_URL = ENDPOINT_260K
    expect(getObservedContextLimit(MODEL)).toBeUndefined()
    expect(getContextWindowForModel(MODEL)).toBe(200_000) // default, not learned

    recordObservedContextLimit(MODEL, 260_000)
    expect(getContextWindowForModel(MODEL)).toBe(260_000)

    process.env.ANTHROPIC_BASE_URL = ENDPOINT_200K
    expect(getContextWindowForModel(MODEL)).toBe(200_000)
    expect(getRequestBudget(MODEL, 'x'.repeat(400), 32_000).window).toBe(
      200_000,
    )
  })

  test('trailing slash and default port normalize to one entry', () => {
    expect(normalizeContextEndpoint('HTTP://Example.COM:80/v1/')).toBe(
      'http://example.com/v1',
    )
    expect(normalizeContextEndpoint('https://example.com:443/v1')).toBe(
      'https://example.com/v1',
    )
    // Credentials and query never take part in the key.
    expect(normalizeContextEndpoint('http://u:p@example.com/v1?x=1')).toBe(
      'http://example.com/v1',
    )

    process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:8000/v1'
    recordObservedContextLimit(MODEL, 200_000)
    process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:8000/v1/'
    expect(getObservedContextLimit(MODEL)).toBe(200_000)
  })

  test('different gateway paths on one host do not share an entry', () => {
    process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:8000/gateway-a'
    recordObservedContextLimit(MODEL, 200_000)
    process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:8000/gateway-b'
    expect(getObservedContextLimit(MODEL)).toBeUndefined()
  })

  test('clearing one scope leaves the other endpoint untouched', () => {
    process.env.ANTHROPIC_BASE_URL = ENDPOINT_200K
    recordObservedContextLimit(MODEL, 200_000)
    process.env.ANTHROPIC_BASE_URL = ENDPOINT_260K
    recordObservedContextLimit(MODEL, 260_000)

    clearObservedContextLimitForScope(MODEL)
    expect(getObservedContextLimit(MODEL)).toBeUndefined()

    process.env.ANTHROPIC_BASE_URL = ENDPOINT_200K
    expect(getObservedContextLimit(MODEL)).toBe(200_000)
  })
})

describe('observed limits: persistence', () => {
  test('learned limits survive a restart for the current endpoint only', () => {
    const filePath = join(tempDir, 'context-limits.json')
    installContextLimitRuntime({
      store: createDiskObservedLimitStore(filePath),
    })

    process.env.ANTHROPIC_BASE_URL = ENDPOINT_200K
    recordObservedContextLimit(MODEL, 200_000)
    process.env.ANTHROPIC_BASE_URL = ENDPOINT_260K
    recordObservedContextLimit(MODEL, 260_000, { source: 'provisional-413' })

    expect(existsSync(filePath)).toBe(true)
    const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as {
      entries: Array<{ endpoint: string; model: string; limit: number }>
    }
    expect(raw.entries.length).toBe(2)

    // Simulated restart: fresh memory, fresh store instance.
    resetObservedContextLimitsMemory()
    installContextLimitRuntime({
      store: createDiskObservedLimitStore(filePath),
    })

    process.env.ANTHROPIC_BASE_URL = ENDPOINT_260K
    expect(getObservedContextLimit(MODEL)).toBe(260_000)
    expect(getObservedContextLimitEntry(MODEL)?.source).toBe('provisional-413')

    // A scope that was never read in this "process" is not hydrated.
    expect(listObservedContextLimits().length).toBe(1)

    process.env.ANTHROPIC_BASE_URL = ENDPOINT_200K
    expect(getObservedContextLimit(MODEL)).toBe(200_000)
  })

  test('corrupted or out-of-range rows never reach memory', () => {
    const filePath = join(tempDir, 'context-limits.json')
    installContextLimitRuntime({
      store: createDiskObservedLimitStore(filePath),
    })
    process.env.ANTHROPIC_BASE_URL = ENDPOINT_200K

    const store = createDiskObservedLimitStore(filePath)
    store.write(ENDPOINT_200K, MODEL, {
      limit: 200_000,
      source: 'error-limit',
      updatedAt: 1,
    })
    // Hand-corrupt the file with an out-of-range row and a broken row.
    const corrupted = {
      version: 1,
      entries: [
        { endpoint: ENDPOINT_200K, model: MODEL, limit: 200_000 },
        { endpoint: ENDPOINT_200K, model: 'too-small', limit: 10 },
        { endpoint: ENDPOINT_200K, model: 'broken', limit: 'nope' },
      ],
    }
    Bun.write(filePath, JSON.stringify(corrupted))
    resetObservedContextLimitsMemory()

    expect(getObservedContextLimit(MODEL)).toBe(200_000)
    expect(getObservedContextLimit('too-small')).toBeUndefined()
    expect(getObservedContextLimit('broken')).toBeUndefined()
  })

  test('clearing a scope removes it from disk too', () => {
    const filePath = join(tempDir, 'context-limits.json')
    installContextLimitRuntime({
      store: createDiskObservedLimitStore(filePath),
    })
    process.env.ANTHROPIC_BASE_URL = ENDPOINT_200K
    recordObservedContextLimit(MODEL, 200_000)

    clearObservedContextLimitForScope(MODEL)
    resetObservedContextLimitsMemory()
    expect(getObservedContextLimit(MODEL)).toBeUndefined()
  })

  test('clearing everything removes the cache file', () => {
    const filePath = join(tempDir, 'context-limits.json')
    installContextLimitRuntime({
      store: createDiskObservedLimitStore(filePath),
    })
    process.env.ANTHROPIC_BASE_URL = ENDPOINT_200K
    recordObservedContextLimit(MODEL, 200_000)
    expect(existsSync(filePath)).toBe(true)

    clearObservedContextLimits()
    expect(existsSync(filePath)).toBe(false)
  })
})
