import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type ChatCompletionRequest,
  streamChatCompletion,
  testLlmConnection,
} from '../../src/kernel/llm/chat-client.ts'
import type { LlmProviderConfig } from '../../src/shared/llm.ts'

const SECRET = 'synthetic-test-value'
const MARKER = 'fixture-provider-error'

const config: LlmProviderConfig = {
  base_url: 'https://example.test/v1',
  model: 'gpt-4o-mini',
  api_key: SECRET,
}

const baseRequest: ChatCompletionRequest = {
  model: 'gpt-4o-mini',
  messages: [{ role: 'user', content: 'hello' }],
  maxTokens: 256,
  temperature: 0,
  stream: true,
  firstChunkTimeoutMs: 3000,
  hardTimeoutMs: 5000,
  idleTimeoutMs: 1500,
}

const encoder = new TextEncoder()

const deltaFrame = (content: unknown): string =>
  `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`

const sseResponse = (stream: ReadableStream<Uint8Array>, status = 200): Response =>
  new Response(stream, { status, headers: { 'content-type': 'text/event-stream' } })

const asFetch = (fn: unknown): typeof fetch => fn as typeof fetch

interface TrackedStream {
  stream: ReadableStream<Uint8Array>
  isCancelled: () => boolean
}

const stalledStream = (initial?: string): TrackedStream => {
  let cancelled = false
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (initial !== undefined) controller.enqueue(encoder.encode(initial))
    },
    cancel() {
      cancelled = true
    },
  })
  return { stream, isCancelled: () => cancelled }
}

describe('streamChatCompletion SSE edge cases', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('joins ordered text parts in JSON and streaming replies without adding separators', async () => {
    const content = [
      { type: 'text', text: '新建' },
      { type: 'text', text: ' Agent ' },
      { type: 'text', text: '完成。' },
    ]
    const json = Response.json({ choices: [{ message: { content }, finish_reason: 'length' }] })
    const finish = 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'
    const sse = new Response(
      `${deltaFrame(null)}${deltaFrame('已')}${deltaFrame(content)}${finish}`,
      {
        headers: { 'content-type': 'text/event-stream' },
      }
    )
    for (const [response, expected, reason] of [
      [json, '新建 Agent 完成。', 'length'],
      [sse, '已新建 Agent 完成。', 'stop'],
    ] as const) {
      const result = await streamChatCompletion(
        config,
        { ...baseRequest, stream: response === sse },
        {
          deps: { fetchImpl: async () => response },
        }
      )
      expect(result).toMatchObject({ ok: true, text: expected, finish_reason: reason })
    }
  })

  it.each([
    { content: [] },
    { content: [{ type: 'text', text: '' }] },
    { content: [{ type: 'text', text: 1 }] },
    { content: [null] },
    { content: [{ type: 'text', text: MARKER }, { type: 'image_url' }] },
    { content: [{ type: 'reasoning', text: MARKER }] },
  ])('rejects invalid multipart content without returning partial text ($content)', async ({
    content,
  }) => {
    const json = Response.json({ choices: [{ message: { content }, text: MARKER }] })
    const sse = new Response(`${deltaFrame(MARKER)}${deltaFrame(content)}data: [DONE]\n\n`)
    for (const response of [json, sse]) {
      const result = await streamChatCompletion(config, baseRequest, {
        deps: { fetchImpl: async () => response },
      })
      expect(result).toMatchObject({ ok: false, error_code: 'bad_response' })
      expect(JSON.stringify(result)).not.toContain(MARKER)
    }
  })

  it('ignores trailing deltas and error frames after [DONE] in the same chunk', async () => {
    const trailingDelta = deltaFrame('should-not-appear')
    const trailingError = `data: {"error":{"message":"${MARKER}"}}\n\n`
    const body = `${deltaFrame('完整回答')}data: [DONE]\n\n${trailingDelta}${trailingError}`
    const fetchImpl = vi.fn(async () =>
      sseResponse(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(body))
            controller.close()
          },
        })
      )
    )
    const outcome = await streamChatCompletion(config, baseRequest, {
      deps: { fetchImpl: asFetch(fetchImpl) },
    })
    expect(outcome).toMatchObject({ ok: true, text: '完整回答' })
    expect(JSON.stringify(outcome)).not.toContain('should-not-appear')
    expect(JSON.stringify(outcome)).not.toContain(MARKER)
  })

  it('returns bad_response for malformed or truncated JSON frames without leaking raw payloads', async () => {
    const malformed = `data: {"choices":[{"delta":{"content":"${MARKER}"}\n\n`
    const truncatedAtEof = `data: {"error":{"message":"${MARKER}"}`
    for (const tail of [malformed, truncatedAtEof]) {
      const fetchImpl = vi.fn(async () =>
        sseResponse(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(deltaFrame('部分') + tail))
              controller.close()
            },
          })
        )
      )
      const outcome = await streamChatCompletion(config, baseRequest, {
        deps: { fetchImpl: asFetch(fetchImpl) },
      })
      expect(outcome).toMatchObject({ ok: false, error_code: 'bad_response' })
      expect(JSON.stringify(outcome)).not.toContain(MARKER)
      expect(JSON.stringify(outcome)).not.toContain(SECRET)
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    }
  })

  it('reassembles multi-byte unicode split across arbitrary byte boundaries with finish_reason', async () => {
    const text = '流式🎉🌍完成'
    const finish = `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`
    const bytes = encoder.encode(`${deltaFrame(text)}${finish}data: [DONE]\n\n`)
    const chunks: Uint8Array[] = []
    for (let i = 0; i < bytes.length; i += 3) chunks.push(bytes.subarray(i, i + 3))
    const fetchImpl = vi.fn(async () =>
      sseResponse(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk)
            controller.close()
          },
        })
      )
    )
    const outcome = await streamChatCompletion(config, baseRequest, {
      deps: { fetchImpl: asFetch(fetchImpl) },
    })
    expect(outcome).toMatchObject({ ok: true, text, finish_reason: 'stop' })
  })

  it('returns bad_response on HTTP 200 JSON error bodies without retrying or leaking text', async () => {
    const body = JSON.stringify({ error: { message: `temperature quota ${MARKER} ${SECRET}` } })
    const fetchImpl = vi.fn(
      async () => new Response(body, { headers: { 'content-type': 'application/json' } })
    )
    const outcome = await streamChatCompletion(config, baseRequest, {
      deps: { fetchImpl: asFetch(fetchImpl) },
    })
    expect(outcome).toMatchObject({ ok: false, error_code: 'bad_response' })
    expect(JSON.stringify(outcome)).not.toContain(MARKER)
    expect(JSON.stringify(outcome)).not.toContain(SECRET)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('cancels a stalled JSON response without waiting for more bytes', async () => {
    vi.useFakeTimers()
    const tracked = stalledStream('{"choices":[')
    const pending = streamChatCompletion(
      config,
      { ...baseRequest, stream: false },
      {
        deps: {
          fetchImpl: async () =>
            new Response(tracked.stream, { headers: { 'Content-Type': 'application/json' } }),
        },
      }
    )
    await vi.advanceTimersByTimeAsync(baseRequest.firstChunkTimeoutMs)
    expect(await pending).toMatchObject({ ok: false, error_code: 'timeout' })
    expect(tracked.isCancelled()).toBe(true)
  })

  it('does not wait for an unresponsive transport to finish cancelling after DONE', async () => {
    vi.useFakeTimers()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`${deltaFrame('ready')}data: [DONE]\n\n`))
      },
      cancel() {
        return new Promise<void>(() => {})
      },
    })
    const pending = streamChatCompletion(config, baseRequest, {
      deps: { fetchImpl: async () => sseResponse(stream) },
    })
    await vi.advanceTimersByTimeAsync(30)
    const outcome = await Promise.race([pending, Promise.resolve('still pending')])
    expect(outcome).toMatchObject({ ok: true, text: 'ready' })
  })

  it('cancels the SSE reader and abandons partial text when the hard deadline fires mid-body', async () => {
    vi.useFakeTimers()
    const tracked = stalledStream(deltaFrame('半截内容'))
    const fetchImpl = vi.fn(async () => sseResponse(tracked.stream))
    const pending = streamChatCompletion(
      config,
      { ...baseRequest, firstChunkTimeoutMs: 2000, idleTimeoutMs: 10000 },
      { deps: { fetchImpl: asFetch(fetchImpl), now: () => Date.now() } }
    )
    await vi.advanceTimersByTimeAsync(5000)
    const outcome = await pending
    expect(outcome).toMatchObject({ ok: false, error_code: 'timeout', latency_ms: 5000 })
    await vi.waitFor(() => expect(tracked.isCancelled()).toBe(true))
    expect(JSON.stringify(outcome)).not.toContain('半截内容')
  })

  it('cancels the SSE reader and returns aborted on external abort mid-body', async () => {
    const tracked = stalledStream(deltaFrame('partial'))
    const controller = new AbortController()
    const fetchImpl = vi.fn(async () => sseResponse(tracked.stream))
    const pending = streamChatCompletion(config, baseRequest, {
      signal: controller.signal,
      deps: { fetchImpl: asFetch(fetchImpl) },
    })
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1))
    controller.abort()
    const outcome = await pending
    expect(outcome).toMatchObject({ ok: false, error_code: 'aborted' })
    expect(tracked.isCancelled()).toBe(true)
    expect(JSON.stringify(outcome)).not.toContain('partial')
  })
})

describe('temperature retry edge cases', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('cancels the stalled 400 probe body on external abort without retrying', async () => {
    const tracked = stalledStream()
    const controller = new AbortController()
    const fetchImpl = vi.fn(async () => new Response(tracked.stream, { status: 400 }))
    const pending = streamChatCompletion(config, baseRequest, {
      signal: controller.signal,
      deps: { fetchImpl: asFetch(fetchImpl) },
    })
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1))
    controller.abort()
    expect(await pending).toMatchObject({ ok: false, error_code: 'aborted' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(tracked.isCancelled()).toBe(true))
  })

  it('cancels a trickling 400 probe body when the hard deadline fires and never starts a retry', async () => {
    vi.useFakeTimers()
    const tracked = stalledStream('{"error":{"message":"invalid temp')
    const fetchImpl = vi.fn(async () => new Response(tracked.stream, { status: 400 }))
    const pending = streamChatCompletion(
      config,
      { ...baseRequest, firstChunkTimeoutMs: 10000, hardTimeoutMs: 5000 },
      { deps: { fetchImpl: asFetch(fetchImpl), now: () => Date.now() } }
    )
    await vi.advanceTimersByTimeAsync(5000)
    const outcome = await pending
    expect(outcome).toMatchObject({ ok: false, error_code: 'timeout', latency_ms: 5000 })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(tracked.isCancelled()).toBe(true)
  })

  it('detects temperature across chunk boundaries and unicode in the 400 probe, retrying once', async () => {
    const chunks = ['{"error":{"message":"溫度温度 ', 'tempera', 'ture is unsupported"}}']
    let probeCall = 0
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      if ('temperature' in body) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (const piece of chunks) controller.enqueue(encoder.encode(piece))
              controller.close()
            },
          }),
          { status: 400 }
        )
      }
      probeCall += 1
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        headers: { 'content-type': 'application/json' },
      })
    })
    const outcome = await streamChatCompletion(
      config,
      { ...baseRequest, stream: false },
      { deps: { fetchImpl: asFetch(fetchImpl) } }
    )
    expect(outcome).toMatchObject({ ok: true, text: 'ok' })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(probeCall).toBe(1)
  })

  it('never retries or leaks when an HTTP 200 SSE error frame mentions temperature', async () => {
    const spies = (['log', 'info', 'warn', 'error'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => undefined)
    )
    const errorFrame = `data: {"error":{"message":"temperature ${MARKER} ${SECRET}"}}\n\n`
    const fetchImpl = vi.fn(async () =>
      sseResponse(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(deltaFrame('partial') + errorFrame))
            controller.close()
          },
        })
      )
    )
    const outcome = await streamChatCompletion(config, baseRequest, {
      deps: { fetchImpl: asFetch(fetchImpl) },
    })
    expect(outcome).toMatchObject({ ok: false, error_code: 'bad_response' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    const testResult = await testLlmConnection(config, { fetchImpl: asFetch(fetchImpl) })
    expect(testResult).toMatchObject({ ok: false, error_code: 'bad_response' })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(outcome)).not.toContain(MARKER)
    expect(testResult.message).not.toContain(MARKER)
    expect(testResult.message).not.toContain(SECRET)
    for (const spy of spies) {
      for (const call of spy.mock.calls) {
        expect(JSON.stringify(call)).not.toContain(MARKER)
        expect(JSON.stringify(call)).not.toContain(SECRET)
      }
    }
  })
})

describe('streamChatCompletion JSON body streaming activity', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  const manualStream = () => {
    let ctrl!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        ctrl = controller
      },
    })
    return {
      stream,
      push: (text: string) => ctrl.enqueue(encoder.encode(text)),
      close: () => ctrl.close(),
    }
  }

  const settleFlag = (pending: Promise<unknown>) => {
    let settled = false
    void pending.then(() => {
      settled = true
    })
    return () => settled
  }

  it('clears TTFT and renews idle timers while application/json bytes keep streaming', async () => {
    vi.useFakeTimers()
    const body = manualStream()
    const fetchImpl = vi.fn(
      async () =>
        new Response(body.stream, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
    )
    const pending = streamChatCompletion(
      config,
      { ...baseRequest, stream: false },
      { deps: { fetchImpl: asFetch(fetchImpl), now: () => Date.now() } }
    )
    const isSettled = settleFlag(pending)
    const json = JSON.stringify({
      choices: [{ message: { content: 'pong' }, finish_reason: 'stop' }],
    })
    const stepSize = Math.ceil(json.length / 5)
    body.push(json.slice(0, stepSize))
    for (let step = 1; step < 5; step += 1) {
      await vi.advanceTimersByTimeAsync(900)
      await Promise.resolve()
      expect(isSettled()).toBe(false)
      body.push(json.slice(step * stepSize, (step + 1) * stepSize))
    }
    body.close()
    await vi.advanceTimersByTimeAsync(0)
    expect(await pending).toMatchObject({ ok: true, text: 'pong', finish_reason: 'stop' })
  })

  it('expires the idle timeout once a streaming JSON body starts then stalls', async () => {
    vi.useFakeTimers()
    const body = manualStream()
    const fetchImpl = vi.fn(
      async () =>
        new Response(body.stream, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
    )
    const pending = streamChatCompletion(
      config,
      { ...baseRequest, stream: false },
      { deps: { fetchImpl: asFetch(fetchImpl), now: () => Date.now() } }
    )
    const isSettled = settleFlag(pending)
    await vi.advanceTimersByTimeAsync(200)
    body.push('{"choices":[')
    await vi.advanceTimersByTimeAsync(1499)
    await Promise.resolve()
    expect(isSettled()).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await pending).toMatchObject({ ok: false, error_code: 'timeout', latency_ms: 1700 })
  })

  it('still expires TTFT for comment-only streams sent without an SSE content type', async () => {
    vi.useFakeTimers()
    const body = manualStream()
    const fetchImpl = vi.fn(async () => new Response(body.stream, { status: 200 }))
    const pending = streamChatCompletion(config, baseRequest, {
      deps: { fetchImpl: asFetch(fetchImpl), now: () => Date.now() },
    })
    for (let t = 0; t < 2500; t += 500) {
      await vi.advanceTimersByTimeAsync(500)
      body.push(': ping\n\n')
    }
    await vi.advanceTimersByTimeAsync(500)
    expect(await pending).toMatchObject({ ok: false, error_code: 'timeout', latency_ms: 3000 })
  })
})
