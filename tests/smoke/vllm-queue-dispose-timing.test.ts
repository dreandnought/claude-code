/**
 * 排队行 dispose 触发点测试（P3-3 语义）
 *
 * 真机事实：vLLM（Anthropic/OpenAI 兼容端点）在请求仍处于 waiting 时就回
 * 200 + 响应头（实测 +0.15s），body 首块要等准入后才到（排队 100s+ 的请求
 * 首块在 +103s）。排队期间还会发 `ping` / `message_start` 心跳。
 *
 * 本测试钉死新语义：
 *   SSE   — 只在首个 content_block_delta、带 stop_reason 的 message_delta、
 *           流结束、读取出错或取消时释放；ping / message_start 不释放。
 *   非 SSE — body 读完或失败后释放，reader 保持惰性，res.json() 可用。
 *   OpenAI — 首个 text / reasoning / tool_call delta、finish_reason 或流终止。
 * 所有路径必须幂等。
 */
import { describe, expect, test } from 'bun:test'
import {
  attachQueueDisposeToBody,
  isReleaseEventBlock,
} from '../../src/services/api/client'
import {
  gateStreamUntilFirstChunk,
  isReleaseStreamChunk,
} from '../../src/services/api/openai/index'

function counter() {
  let n = 0
  return { dispose: () => n++, count: () => n }
}

/** 造一个 body：调用 read() 后由 push() 手动投喂，模拟"头先回、body 后到" */
function controlledBody() {
  let ctrl!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      ctrl = c
    },
  })
  return {
    body,
    push(data: string) {
      ctrl.enqueue(new TextEncoder().encode(data))
    },
    close() {
      ctrl.close()
    },
    error(e: unknown) {
      ctrl.error(e)
    },
  }
}

function sseResponse(src: { body: ReadableStream<Uint8Array> }) {
  return new Response(src.body, {
    headers: { 'content-type': 'text/event-stream' },
  })
}

describe('isReleaseEventBlock', () => {
  test('keep-alive events do not end the queue line', () => {
    expect(isReleaseEventBlock('event: ping\ndata: {"type":"ping"}')).toBe(
      false,
    )
    expect(
      isReleaseEventBlock(
        'event: message_start\ndata: {"type":"message_start","message":{"id":"1"}}',
      ),
    ).toBe(false)
    expect(
      isReleaseEventBlock(
        'event: content_block_start\ndata: {"type":"content_block_start","index":0}',
      ),
    ).toBe(false)
    expect(
      isReleaseEventBlock(
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":null}}',
      ),
    ).toBe(false)
  })

  test('real output ends the queue line', () => {
    expect(
      isReleaseEventBlock(
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"text":"hi"}}',
      ),
    ).toBe(true)
    expect(
      isReleaseEventBlock(
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}',
      ),
    ).toBe(true)
    expect(
      isReleaseEventBlock('event: message_stop\ndata: {"type":"message_stop"}'),
    ).toBe(true)
    expect(isReleaseEventBlock('event: error\ndata: {"type":"error"}')).toBe(
      true,
    )
  })
})

describe('attachQueueDisposeToBody (anthropic SSE path)', () => {
  test('headers arrived but no body yet → gate stays alive', async () => {
    const c = counter()
    const src = controlledBody()
    const res = sseResponse(src)
    attachQueueDisposeToBody(res, c.dispose)

    await new Promise(r => setTimeout(r, 30))
    expect(c.count()).toBe(0)
  })

  test('ping and message_start keep the queue line alive', async () => {
    const c = counter()
    const src = controlledBody()
    const res = sseResponse(src)
    attachQueueDisposeToBody(res, c.dispose)

    const reader = (res.body as ReadableStream<Uint8Array>).getReader()
    let pending = reader.read()
    src.push('event: ping\ndata: {"type":"ping"}\n\n')
    await pending
    expect(c.count()).toBe(0)

    pending = reader.read()
    src.push(
      'event: message_start\ndata: {"type":"message_start","message":{}}\n\n',
    )
    await pending
    expect(c.count()).toBe(0)
  })

  test('first content_block_delta releases exactly once', async () => {
    const c = counter()
    const src = controlledBody()
    const res = sseResponse(src)
    attachQueueDisposeToBody(res, c.dispose)

    const reader = (res.body as ReadableStream<Uint8Array>).getReader()
    const pending = reader.read()
    src.push(
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"hi"}}\n\n',
    )
    await pending
    expect(c.count()).toBe(1)

    // 后续事件与关闭都不重复释放
    src.push(
      'event: content_block_delta\ndata: {"type":"content_block_delta"}\n\n',
    )
    await reader.read()
    src.close()
    expect((await reader.read()).done).toBe(true)
    expect(c.count()).toBe(1)
  })

  test('a partial event is buffered until the block is complete', async () => {
    const c = counter()
    const src = controlledBody()
    const res = sseResponse(src)
    attachQueueDisposeToBody(res, c.dispose)

    const reader = (res.body as ReadableStream<Uint8Array>).getReader()
    let pending = reader.read()
    src.push('event: content_block_delta\ndata: {"type":"content_block_')
    await pending
    expect(c.count()).toBe(0)

    pending = reader.read()
    src.push('delta","delta":{"text":"hi"}}\n\n')
    await pending
    expect(c.count()).toBe(1)
  })

  test('stream closed with zero data → dispose on close', async () => {
    const c = counter()
    const src = controlledBody()
    const res = sseResponse(src)
    attachQueueDisposeToBody(res, c.dispose)

    const reader = (res.body as ReadableStream<Uint8Array>).getReader()
    const pending = reader.read()
    src.close()
    expect((await pending).done).toBe(true)
    expect(c.count()).toBe(1)
  })

  test('body read error → dispose (never leaves gate polling)', async () => {
    const c = counter()
    const src = controlledBody()
    const res = sseResponse(src)
    attachQueueDisposeToBody(res, c.dispose)

    const reader = (res.body as ReadableStream<Uint8Array>).getReader()
    const pending = reader.read().catch(() => 'err')
    src.error(new Error('boom'))
    expect(await pending).toBe('err')
    expect(c.count()).toBe(1)
  })

  test('consumer cancels → dispose immediately', async () => {
    const c = counter()
    const src = controlledBody()
    const res = sseResponse(src)
    attachQueueDisposeToBody(res, c.dispose)

    await (res.body as ReadableStream<Uint8Array>).cancel('user aborted')
    expect(c.count()).toBe(1)
  })

  test('response without body → dispose immediately (no leak)', () => {
    const c = counter()
    const res = new Response(null)
    attachQueueDisposeToBody(res, c.dispose)
    expect(c.count()).toBe(1)
  })
})

describe('attachQueueDisposeToBody (non-SSE path)', () => {
  test('non-stream JSON body stays readable and releases on completion', async () => {
    const c = counter()
    const res = new Response(JSON.stringify({ ok: true }), {
      headers: { 'content-type': 'application/json' },
    })
    attachQueueDisposeToBody(res, c.dispose)

    // 读取器惰性：attach 不会锁住 body，classifier 的 res.json() 仍可用。
    const json = (await res.json()) as { ok: boolean }
    expect(json.ok).toBe(true)
    expect(c.count()).toBe(1)
  })

  test('non-SSE body releases after the last chunk, not on the first one', async () => {
    const c = counter()
    const src = controlledBody()
    const res = new Response(src.body, {
      headers: { 'content-type': 'application/json' },
    })
    attachQueueDisposeToBody(res, c.dispose)

    const reader = (res.body as ReadableStream<Uint8Array>).getReader()
    let pending = reader.read()
    src.push('{"a":')
    await pending
    expect(c.count()).toBe(0)

    src.close()
    expect((await reader.read()).done).toBe(true)
    expect(c.count()).toBe(1)
  })
})

describe('isReleaseStreamChunk (openai path)', () => {
  test('keep-alive chunks do not end the queue line', () => {
    expect(isReleaseStreamChunk({ choices: [{ delta: {} }] })).toBe(false)
    expect(
      isReleaseStreamChunk({ choices: [{ delta: { role: 'assistant' } }] }),
    ).toBe(false)
    expect(
      isReleaseStreamChunk({
        choices: [{ delta: { content: '' }, finish_reason: null }],
      }),
    ).toBe(false)
  })

  test('content, reasoning, tool calls and finish reasons release', () => {
    expect(
      isReleaseStreamChunk({ choices: [{ delta: { content: 'hi' } }] }),
    ).toBe(true)
    expect(
      isReleaseStreamChunk({
        choices: [{ delta: { reasoning_content: 'think' } }],
      }),
    ).toBe(true)
    expect(
      isReleaseStreamChunk({
        choices: [{ delta: { tool_calls: [{ index: 0 }] } }],
      }),
    ).toBe(true)
    expect(
      isReleaseStreamChunk({
        choices: [{ delta: {}, finish_reason: 'stop' }],
      }),
    ).toBe(true)
    expect(isReleaseStreamChunk('[DONE]')).toBe(true)
  })
})

describe('gateStreamUntilFirstChunk (openai path)', () => {
  function fakeStream(chunks: unknown[], mode: 'ok' | 'throw' = 'ok') {
    return {
      controller: { abort: () => {} },
      async *[Symbol.asyncIterator]() {
        for (const ch of chunks) {
          if (mode === 'throw') throw new Error('stream boom')
          yield ch
        }
      },
    }
  }

  test('not disposed before a chunk arrives', () => {
    const c = counter()
    gateStreamUntilFirstChunk(fakeStream(['a']), c.dispose)
    expect(c.count()).toBe(0)
  })

  test('keep-alive chunk keeps the queue line, first content releases once', async () => {
    const c = counter()
    const wrapped = gateStreamUntilFirstChunk(
      fakeStream([
        { choices: [{ delta: { role: 'assistant' } }] },
        { choices: [{ delta: { content: 'hi' } }] },
        { choices: [{ delta: { content: 'there' } }] },
      ]),
      c.dispose,
    )
    const it = wrapped[Symbol.asyncIterator]()
    await it.next()
    expect(c.count()).toBe(0)
    await it.next()
    expect(c.count()).toBe(1)
    await it.next()
    expect(c.count()).toBe(1)
  })

  test('stream end releases even without content', async () => {
    const c = counter()
    const wrapped = gateStreamUntilFirstChunk(
      fakeStream([{ choices: [{ delta: {} }] }]),
      c.dispose,
    )
    const it = wrapped[Symbol.asyncIterator]()
    await it.next()
    expect(c.count()).toBe(0)
    expect((await it.next()).done).toBe(true)
    expect(c.count()).toBe(1)
  })

  test('stream throws → dispose and error propagates', async () => {
    const c = counter()
    const wrapped = gateStreamUntilFirstChunk(
      fakeStream(['a'], 'throw'),
      c.dispose,
    )
    const it = wrapped[Symbol.asyncIterator]()
    await expect(it.next()).rejects.toThrow('stream boom')
    expect(c.count()).toBe(1)
  })

  test('early return (break) → dispose', async () => {
    const c = counter()
    const wrapped = gateStreamUntilFirstChunk(
      fakeStream([{ choices: [{ delta: { content: 'hi' } }] }]),
      c.dispose,
    )
    const it = wrapped[Symbol.asyncIterator]()
    await it.next()
    expect(c.count()).toBe(1)
    await it.return?.()
    expect(c.count()).toBe(1) // 幂等
  })

  test('non-iterator props pass through (SDK controller.abort intact)', () => {
    const c = counter()
    const src = fakeStream([])
    const wrapped = gateStreamUntilFirstChunk(src, c.dispose) as typeof src
    expect(typeof wrapped.controller.abort).toBe('function')
    wrapped.controller.abort()
    expect(c.count()).toBe(0)
  })
})
