/**
 * P1-7：自建 Anthropic 端点的长上下文超时。
 *
 * 契约：
 * 1. 非流式回退默认超时：自建 600s，官方 300s，remote 120s，API_TIMEOUT_MS 最高优先级。
 * 2. stream watchdog 默认关闭；显式开启时自建默认 600s，显式
 *    CLAUDE_STREAM_IDLE_TIMEOUT_MS 覆盖默认值。
 *
 * 发送次数预算（原契约 3/4）已移除：它按用户轮累计所有工具回环的请求，
 * 会让 ≥100k 会话在第 4 次正常调用时直接失败。自建端点现在与官方一样，
 * 只受 withRetry 自身的重试上限约束。
 */
import { describe, expect, test } from 'bun:test'
import { APIConnectionError } from '@anthropic-ai/sdk'
import {
  createStreamIdleWatchdog,
  getNonstreamingFallbackTimeoutMs,
  getStreamIdleTimeoutMs,
  isStreamWatchdogEnabled,
} from '../../src/services/api/longContext'
import { withRetry } from '../../src/services/api/withRetry'

describe('non-streaming fallback timeout', () => {
  test('self-hosted gets 10 minutes, official keeps 300s, remote 120s', () => {
    expect(
      getNonstreamingFallbackTimeoutMs({ isSelfHosted: true, isRemote: false }),
    ).toBe(600_000)
    expect(
      getNonstreamingFallbackTimeoutMs({
        isSelfHosted: false,
        isRemote: false,
      }),
    ).toBe(300_000)
    expect(
      getNonstreamingFallbackTimeoutMs({ isSelfHosted: true, isRemote: true }),
    ).toBe(120_000)
  })

  test('API_TIMEOUT_MS always wins', () => {
    expect(
      getNonstreamingFallbackTimeoutMs({
        isSelfHosted: true,
        isRemote: false,
        env: { API_TIMEOUT_MS: '45000' } as NodeJS.ProcessEnv,
      }),
    ).toBe(45_000)
  })
})

describe('stream idle watchdog', () => {
  test('watchdog stays off unless explicitly enabled', () => {
    expect(isStreamWatchdogEnabled({} as NodeJS.ProcessEnv)).toBe(false)
    expect(
      isStreamWatchdogEnabled({
        CLAUDE_ENABLE_STREAM_WATCHDOG: '1',
      } as NodeJS.ProcessEnv),
    ).toBe(true)
  })

  test('self-hosted idle default is 600s, official stays 90s', () => {
    expect(getStreamIdleTimeoutMs({ isSelfHosted: true })).toBe(600_000)
    expect(getStreamIdleTimeoutMs({ isSelfHosted: false })).toBe(90_000)
  })

  test('explicit CLAUDE_STREAM_IDLE_TIMEOUT_MS overrides both', () => {
    expect(
      getStreamIdleTimeoutMs({
        isSelfHosted: true,
        env: {
          CLAUDE_STREAM_IDLE_TIMEOUT_MS: '120000',
        } as NodeJS.ProcessEnv,
      }),
    ).toBe(120_000)
  })

  test('a 103s first chunk does not abort a self-hosted stream', async () => {
    const fired: number[] = []
    const watchdog = createStreamIdleWatchdog({
      enabled: true,
      idleTimeoutMs: getStreamIdleTimeoutMs({ isSelfHosted: true }),
      onTimeout: ms => fired.push(ms),
    })
    watchdog.reset()
    await new Promise(resolve => setTimeout(resolve, 20))
    watchdog.clear()
    expect(fired).toEqual([])
  })

  test('a disabled watchdog never fires', async () => {
    let fired = false
    const watchdog = createStreamIdleWatchdog({
      enabled: false,
      idleTimeoutMs: 1,
      onTimeout: () => {
        fired = true
      },
    })
    watchdog.reset()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(fired).toBe(false)
  })

  test('an enabled watchdog fires once the idle budget is spent', async () => {
    let fired = false
    const watchdog = createStreamIdleWatchdog({
      enabled: true,
      idleTimeoutMs: 5,
      onTimeout: () => {
        fired = true
      },
    })
    watchdog.reset()
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(fired).toBe(true)
    watchdog.clear()
  })
})

describe('withRetry retry chain', () => {
  const fakeClient = {} as never
  const retryOptions = {
    model: 'smoke-long-context',
    thinkingConfig: { type: 'disabled' } as never,
    maxRetries: 10,
  }

  test('short requests keep the full retry chain', async () => {
    let sends = 0
    const gen = withRetry(
      async () => fakeClient,
      async () => {
        sends++
        if (sends < 4) {
          throw new APIConnectionError({ message: 'fetch failed' })
        }
        return 'ok'
      },
      { ...retryOptions, maxRetries: 5 } as never,
    )
    for await (const _ of gen) {
      // no yields
    }
    expect(sends).toBe(4)
  })
})
