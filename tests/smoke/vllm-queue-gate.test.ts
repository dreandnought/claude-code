/**
 * P3-3：排队 gate 的短路与收场。
 *
 * 契约：
 * 1. queueDisplay=off / 非私有端点 / 后台请求 / 非 openai 通道 / 已取消请求
 *    全部短路：不建 timer、不登记在途、不推进 probe 计数。
 * 2. maxWaitMs 到期后安静停止：不登记指标、不创建新定时器。
 * 3. 手动取消（signal abort 与 dispose）在相同阶段保持一致且幂等。
 * 4. metricsProbe=false 时零 fetch，但仍有明确的排队状态。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { withQueueHints } from '../../src/services/api/vllmQueue/gate'
import {
  __resetProbeStateForTests,
  foregroundInFlightCount,
  getSnapshot,
  type ProbeFetch,
} from '../../src/services/api/vllmQueue/probe'
import {
  __resetQueueStatusForTests,
  getQueueStatusSnapshot,
} from '../../src/services/api/vllmQueue/statusStore'
import {
  resetSettingsCache,
  setSessionSettingsCache,
} from '../../src/utils/settings/settingsCache'

const BASE = 'http://127.0.0.1:8000/v1'
const METRICS = `vllm:num_requests_running{model_name="dsv3"} 1
vllm:num_requests_waiting{model_name="dsv3"} 3
vllm:kv_cache_usage_perc{model_name="dsv3"} 0.5
vllm:prompt_tokens_total 1000
vllm:generation_tokens_total 500
`

let clock = 1_000_000
let fetches = 0
const fetchImpl: ProbeFetch = (async () => {
  fetches++
  return {
    ok: true,
    status: 200,
    text: async () => METRICS,
  }
}) as unknown as ProbeFetch

const deps = { fetchImpl, now: () => clock }

function setSettings(settings: Record<string, unknown>): void {
  setSessionSettingsCache({ settings, errors: [] } as never)
}

beforeEach(() => {
  clock = 1_000_000
  fetches = 0
  __resetProbeStateForTests()
  __resetQueueStatusForTests()
  resetSettingsCache()
  setSettings({ queueDisplay: 'vllm', vllmQueueHints: { thresholdMs: 0 } })
})

afterEach(() => {
  __resetProbeStateForTests()
  __resetQueueStatusForTests()
  resetSettingsCache()
})

describe('gate short-circuits', () => {
  test('queueDisplay=off → inactive, zero fetch', async () => {
    setSettings({ queueDisplay: 'off' })
    const handle = withQueueHints({
      baseUrl: BASE,
      querySource: 'repl_main_thread',
      deps,
    })
    expect(handle.active).toBe(false)
    await new Promise(r => setTimeout(r, 20))
    expect(fetches).toBe(0)
    handle.dispose()
  })

  test('non-private endpoint → inactive, zero fetch', () => {
    const handle = withQueueHints({
      baseUrl: 'https://api.example.com/v1',
      querySource: 'repl_main_thread',
      deps,
    })
    expect(handle.active).toBe(false)
  })

  test('background query source → inactive, zero fetch', () => {
    const handle = withQueueHints({
      baseUrl: BASE,
      querySource: 'auto_mode',
      deps,
    })
    expect(handle.active).toBe(false)
  })

  test('non-openai channel → inactive, zero fetch', () => {
    const handle = withQueueHints({
      baseUrl: BASE,
      querySource: 'repl_main_thread',
      channel: 'anthropic',
      deps,
    })
    expect(handle.active).toBe(false)
    expect(foregroundInFlightCount(BASE)).toBe(0)
  })

  test('an already aborted request → inactive, no timer, no in-flight', () => {
    const controller = new AbortController()
    controller.abort()
    const handle = withQueueHints({
      baseUrl: BASE,
      querySource: 'repl_main_thread',
      signal: controller.signal,
      deps,
    })
    expect(handle.active).toBe(false)
    expect(foregroundInFlightCount(BASE)).toBe(0)
  })
})

describe('gate teardown', () => {
  test('aborting mid-flight stops polling and releases in-flight', async () => {
    const controller = new AbortController()
    const handle = withQueueHints({
      baseUrl: BASE,
      querySource: 'repl_main_thread',
      signal: controller.signal,
      deps,
    })
    expect(handle.active).toBe(true)
    expect(foregroundInFlightCount(BASE)).toBe(1)

    controller.abort()
    expect(foregroundInFlightCount(BASE)).toBe(0)
    const fetchesAtAbort = fetches
    await new Promise(r => setTimeout(r, 30))
    expect(fetches).toBe(fetchesAtAbort)
    // dispose 幂等
    handle.dispose()
    handle.dispose()
  })

  test('max wait expiry stops quietly without new timers', async () => {
    const handle = withQueueHints({
      baseUrl: BASE,
      querySource: 'repl_main_thread',
      maxWaitMs: 0,
      deps,
    })
    expect(handle.active).toBe(true)
    // 首拍到期即超限：零 fetch，句柄已收场。
    await new Promise(r => setTimeout(r, 40))
    expect(fetches).toBe(0)
    expect(foregroundInFlightCount(BASE)).toBe(0)
    handle.dispose()
  })

  test('manual dispose matches abort: no metrics, no in-flight, idempotent', async () => {
    const handle = withQueueHints({
      baseUrl: BASE,
      querySource: 'repl_main_thread',
      deps,
    })
    handle.dispose()
    expect(foregroundInFlightCount(BASE)).toBe(0)
    const fetchesAtDispose = fetches
    await new Promise(r => setTimeout(r, 30))
    expect(fetches).toBe(fetchesAtDispose)
    handle.dispose()
  })

  test('a live gate publishes a queue line and clears it on dispose', async () => {
    const handle = withQueueHints({
      baseUrl: BASE,
      querySource: 'repl_main_thread',
      deps,
    })
    await new Promise(r => setTimeout(r, 60))
    expect(fetches).toBeGreaterThan(0)
    expect(getQueueStatusSnapshot()).not.toBeNull()
    handle.dispose()
    expect(getQueueStatusSnapshot()).toBeNull()
  })
})

describe('gate with metrics probe disabled', () => {
  test('publishes an explicit status and sends zero fetch', async () => {
    setSettings({
      queueDisplay: 'vllm',
      vllmQueueHints: { metricsProbe: false, thresholdMs: 0 },
    })
    const handle = withQueueHints({
      baseUrl: BASE,
      querySource: 'repl_main_thread',
      deps,
    })
    expect(handle.active).toBe(true)
    await new Promise(r => setTimeout(r, 40))
    expect(fetches).toBe(0)
    const status = getQueueStatusSnapshot()
    expect(status?.line).toContain('metrics probe off')
    handle.dispose()
  })

  test('getSnapshot stays fetch-free as well', async () => {
    setSettings({
      queueDisplay: 'vllm',
      vllmQueueHints: { metricsProbe: false },
    })
    expect(await getSnapshot(BASE, deps)).toBeNull()
    expect(fetches).toBe(0)
  })
})
