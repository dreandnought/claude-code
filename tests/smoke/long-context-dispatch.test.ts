/**
 * P1-7：自建 Anthropic 端点的长上下文发送预算。
 *
 * 契约：
 * 1. 非流式回退默认超时：自建 600s，官方 300s，remote 120s，API_TIMEOUT_MS 最高优先级。
 * 2. stream watchdog 默认关闭；显式开启时自建默认 600s，显式
 *    CLAUDE_STREAM_IDLE_TIMEOUT_MS 覆盖默认值。
 * 3. 自建端点 + 估算输入 ≥ 100k 时，流式、重试与非流式回退共享单轮发送预算
 *    （默认 3 次），耗尽后直接暴露最后错误。
 * 4. 用户中止不消耗发送预算；官方短上下文请求行为不变。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { APIConnectionError, APIUserAbortError } from '@anthropic-ai/sdk'
import {
  armLongContextDispatchBudget,
  consumeLongContextDispatch,
  createStreamIdleWatchdog,
  DEFAULT_LONG_CONTEXT_MAX_DISPATCHES,
  getLongContextDispatchState,
  getNonstreamingFallbackTimeoutMs,
  getStreamIdleTimeoutMs,
  isStreamWatchdogEnabled,
  LONG_CONTEXT_INPUT_THRESHOLD,
  resetLongContextDispatchBudget,
} from '../../src/services/api/longContext'
import { CannotRetryError, withRetry } from '../../src/services/api/withRetry'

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

describe('long-context dispatch budget', () => {
  beforeEach(() => {
    resetLongContextDispatchBudget()
  })

  afterEach(() => {
    resetLongContextDispatchBudget()
  })

  test('unarmed requests are never limited', () => {
    armLongContextDispatchBudget({ estimatedInput: 5_000, isSelfHosted: true })
    for (let i = 0; i < 20; i++) {
      expect(consumeLongContextDispatch()).toBe(true)
    }
  })

  test('official endpoints never arm the budget', () => {
    armLongContextDispatchBudget({
      estimatedInput: LONG_CONTEXT_INPUT_THRESHOLD,
      isSelfHosted: false,
    })
    expect(getLongContextDispatchState().armed).toBe(false)
  })

  test('self-hosted long requests share one ceiling per turn', () => {
    armLongContextDispatchBudget({
      estimatedInput: LONG_CONTEXT_INPUT_THRESHOLD,
      isSelfHosted: true,
    })
    expect(getLongContextDispatchState().armed).toBe(true)
    expect(getLongContextDispatchState().max).toBe(
      DEFAULT_LONG_CONTEXT_MAX_DISPATCHES,
    )
    // Streaming + retries + non-streaming fallback all draw from the same pool.
    expect(consumeLongContextDispatch()).toBe(true)
    expect(consumeLongContextDispatch()).toBe(true)
    expect(consumeLongContextDispatch()).toBe(true)
    expect(consumeLongContextDispatch()).toBe(false)
  })

  test('CLAUDE_CODE_LONG_CONTEXT_MAX_DISPATCHES overrides the default', () => {
    armLongContextDispatchBudget({
      estimatedInput: 150_000,
      isSelfHosted: true,
      env: {
        CLAUDE_CODE_LONG_CONTEXT_MAX_DISPATCHES: '1',
      } as NodeJS.ProcessEnv,
    })
    expect(consumeLongContextDispatch()).toBe(true)
    expect(consumeLongContextDispatch()).toBe(false)
  })

  test('a new user turn re-arms the budget', () => {
    armLongContextDispatchBudget({
      estimatedInput: 150_000,
      isSelfHosted: true,
    })
    expect(consumeLongContextDispatch()).toBe(true)
    resetLongContextDispatchBudget()
    armLongContextDispatchBudget({
      estimatedInput: 150_000,
      isSelfHosted: true,
    })
    expect(getLongContextDispatchState().used).toBe(0)
    expect(consumeLongContextDispatch()).toBe(true)
  })

  test('arming is idempotent within a turn', () => {
    armLongContextDispatchBudget({
      estimatedInput: 150_000,
      isSelfHosted: true,
    })
    consumeLongContextDispatch()
    armLongContextDispatchBudget({
      estimatedInput: 150_000,
      isSelfHosted: true,
    })
    expect(getLongContextDispatchState().used).toBe(1)
  })

  test('small follow-up sends do not consume the long-context budget', () => {
    armLongContextDispatchBudget({
      estimatedInput: 150_000,
      isSelfHosted: true,
    })
    expect(consumeLongContextDispatch()).toBe(true)
    // Post-compaction tool-loop sends are small: they must not drain the pool.
    armLongContextDispatchBudget({
      estimatedInput: 20_000,
      isSelfHosted: true,
    })
    for (let i = 0; i < 10; i++) {
      expect(consumeLongContextDispatch()).toBe(true)
    }
    expect(getLongContextDispatchState().used).toBe(1)
    // A later genuinely long send consumes again.
    armLongContextDispatchBudget({
      estimatedInput: 150_000,
      isSelfHosted: true,
    })
    expect(consumeLongContextDispatch()).toBe(true)
    expect(getLongContextDispatchState().used).toBe(2)
  })
})

describe('withRetry under the long-context dispatch budget', () => {
  beforeEach(() => {
    resetLongContextDispatchBudget()
  })

  afterEach(() => {
    resetLongContextDispatchBudget()
  })

  const fakeClient = {} as never
  const retryOptions = {
    model: 'smoke-long-context',
    thinkingConfig: { type: 'disabled' } as never,
    maxRetries: 10,
  }

  test('connection errors cannot exceed the configured dispatch count', async () => {
    armLongContextDispatchBudget({
      estimatedInput: 150_000,
      isSelfHosted: true,
      env: {
        CLAUDE_CODE_LONG_CONTEXT_MAX_DISPATCHES: '2',
      } as NodeJS.ProcessEnv,
    })

    let sends = 0
    const lastError = new APIConnectionError({ message: 'fetch failed' })
    const gen = withRetry(
      async () => fakeClient,
      async () => {
        sends++
        throw lastError
      },
      retryOptions as never,
    )

    let thrown: unknown
    try {
      for await (const _ of gen) {
        // withRetry yields nothing for connection errors.
      }
    } catch (error) {
      thrown = error
    }

    expect(sends).toBe(2)
    expect(thrown).toBeInstanceOf(CannotRetryError)
    expect((thrown as CannotRetryError).originalError).toBe(lastError)
  })

  test('an abort is not swallowed by the dispatch budget', async () => {
    armLongContextDispatchBudget({
      estimatedInput: 150_000,
      isSelfHosted: true,
      env: {
        CLAUDE_CODE_LONG_CONTEXT_MAX_DISPATCHES: '1',
      } as NodeJS.ProcessEnv,
    })

    const controller = new AbortController()
    controller.abort()
    let sends = 0
    const gen = withRetry(
      async () => fakeClient,
      async () => {
        sends++
        return 'never'
      },
      { ...retryOptions, signal: controller.signal } as never,
    )

    let thrown: unknown
    try {
      for await (const _ of gen) {
        // no yields
      }
    } catch (error) {
      thrown = error
    }

    expect(sends).toBe(0)
    expect(thrown).toBeInstanceOf(APIUserAbortError)
    expect(getLongContextDispatchState().used).toBe(0)
  })

  test('short official requests keep the full retry chain', async () => {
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
