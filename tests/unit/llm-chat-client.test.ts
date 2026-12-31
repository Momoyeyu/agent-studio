import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type ChatCompletionRequest,
  LLM_TEST_MAX_TOKENS,
  streamChatCompletion,
  testLlmConnection,
} from '../../src/kernel/llm/chat-client.ts'
import type { LlmProviderConfig } from '../../src/shared/llm.ts'

const SECRET = 'test-secret-key-9f8e7d6c'

const cloudConfig: LlmProviderConfig = {
  base_url: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
  api_key: SECRET,
}

const baseRequest: ChatCompletionRequest = {
  model: 'gpt-4o-mini',
  messages: [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'hello' },
  ],
  maxTokens: 256,
  temperature: 0,
  stream: true,
  firstChunkTimeoutMs: 3000,
  hardTimeoutMs: 5000,
  idleTimeoutMs: 1500,
}

const encoder = new TextEncoder()

interface ManualStream {
  stream: ReadableStream<Uint8Array>
  push: (text: string) => void
  close: () => void
}

const createManualStream = (): ManualStream => {
  let ctrl!: ReadableStreamDefaultController<Uint8Array>
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      ctrl = controller
    },
  })
  return {
    stream,
    push: (text) => ctrl.enqueue(encoder.encode(text)),
    close: () => ctrl.close(),
  }
}

const sseResponse = (stream: ReadableStream<Uint8Array>, status = 200): Response =>
  new Response(stream, { status, headers: { 'content-type': 'text/event-stream' } })

const deltaFrame = (content: string): string =>
  `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`

const reasoningFrame = (reasoning: string): string =>
  `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: reasoning } }] })}\n\n`

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

const TEMPERATURE_400_BODY = JSON.stringify({
  error: {
    message: 'invalid temperature: only 1 is allowed for this model',
    type: 'invalid_request_error',
  },
})

const requestBodyAt = (
  fetchImpl: ReturnType<typeof vi.fn>,
  index: number
): Record<string, unknown> => {
  const [, init] = fetchImpl.mock.calls[index] as unknown as [string, RequestInit]
  return JSON.parse(String(init.body)) as Record<string, unknown>
}

describe('streamChatCompletion (injected fetch + fake timers)', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('assembles SSE chunks split mid-JSON-frame and stops at [DONE]', async () => {
    const frame = deltaFrame('你好，')
    const splitAt = Math.floor(frame.length / 2)
    const manual = createManualStream()
    manual.push(frame.slice(0, splitAt))
    manual.push(`${frame.slice(splitAt)}${deltaFrame('世界')}`)
    manual.push(': keep-alive comment\n\n')
    manual.push('data: [DONE]\n\n')
    manual.push(deltaFrame('ignored after done'))

    const fetchImpl = vi.fn(async () => sseResponse(manual.stream))
    const outcome = await streamChatCompletion(cloudConfig, baseRequest, {
      deps: { fetchImpl: fetchImpl as unknown as typeof fetch },
    })

    expect(outcome).toMatchObject({ ok: true, text: '你好，世界' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.openai.com/v1/chat/completions')
    expect(init.redirect).toBe('error')
    expect(init.headers).toEqual({
      'content-type': 'application/json',
      authorization: `Bearer ${SECRET}`,
    })
    const body = JSON.parse(String(init.body))
    expect(body).toEqual({
      model: 'gpt-4o-mini',
      stream: true,
      temperature: 0,
      max_tokens: 256,
      messages: baseRequest.messages,
    })
    expect('enable_thinking' in body).toBe(false)
  })

  it('omits Authorization when no key is set (loopback)', async () => {
    const manual = createManualStream()
    manual.push('data: [DONE]\n\n')
    const fetchImpl = vi.fn(async () => sseResponse(manual.stream))
    const outcome = await streamChatCompletion(
      { base_url: 'http://127.0.0.1:11434/v1', model: 'local-model', api_key: '' },
      baseRequest,
      { deps: { fetchImpl: fetchImpl as unknown as typeof fetch } }
    )
    expect(outcome.ok).toBe(true)
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(init.headers).toEqual({ 'content-type': 'application/json' })
  })

  it('times out at TTFT (3000 ms) when the first data payload never arrives', async () => {
    vi.useFakeTimers()
    const fetchImpl = vi.fn(() => new Promise<Response>(() => undefined))
    const pending = streamChatCompletion(cloudConfig, baseRequest, {
      deps: { fetchImpl: fetchImpl as unknown as typeof fetch, now: () => Date.now() },
    })

    let settled = false
    void pending.then(() => {
      settled = true
    })
    await vi.advanceTimersByTimeAsync(2999)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await pending).toMatchObject({ ok: false, error_code: 'timeout', latency_ms: 3000 })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('enforces the 5000 ms hard cap even while SSE data keeps renewing the idle timer', async () => {
    vi.useFakeTimers()
    const manual = createManualStream()
    const fetchImpl = vi.fn(async () => sseResponse(manual.stream))
    const pending = streamChatCompletion(cloudConfig, baseRequest, {
      deps: { fetchImpl: fetchImpl as unknown as typeof fetch, now: () => Date.now() },
    })

    for (let t = 0; t < 4000; t += 1000) {
      await vi.advanceTimersByTimeAsync(1000)
      manual.push(deltaFrame('字'))
    }
    await vi.advanceTimersByTimeAsync(999)
    let settled = false
    void pending.then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await pending).toMatchObject({ ok: false, error_code: 'timeout', latency_ms: 5000 })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('renews the 1500 ms idle timer on reasoning-only frames without returning reasoning text', async () => {
    vi.useFakeTimers()
    const manual = createManualStream()
    const fetchImpl = vi.fn(async () => sseResponse(manual.stream))
    const pending = streamChatCompletion(cloudConfig, baseRequest, {
      deps: { fetchImpl: fetchImpl as unknown as typeof fetch, now: () => Date.now() },
    })

    await vi.advanceTimersByTimeAsync(1000)
    manual.push(deltaFrame('答'))
    await vi.advanceTimersByTimeAsync(1000)
    manual.push(reasoningFrame('hidden chain of thought'))
    await vi.advanceTimersByTimeAsync(1000)
    manual.push(reasoningFrame('more hidden reasoning'))
    await vi.advanceTimersByTimeAsync(1499)
    let settled = false
    void pending.then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)

    const outcome = await pending
    expect(outcome).toMatchObject({ ok: false, error_code: 'timeout' })
    expect(JSON.stringify(outcome)).not.toContain('hidden chain of thought')
  })

  it('times out when only SSE comments arrive before the TTFT deadline', async () => {
    vi.useFakeTimers()
    const manual = createManualStream()
    const fetchImpl = vi.fn(async () => sseResponse(manual.stream))
    const pending = streamChatCompletion(cloudConfig, baseRequest, {
      deps: { fetchImpl: fetchImpl as unknown as typeof fetch, now: () => Date.now() },
    })
    for (let t = 0; t < 2000; t += 500) {
      await vi.advanceTimersByTimeAsync(500)
      manual.push(': ping\n\n')
    }
    await vi.advanceTimersByTimeAsync(1000)
    expect(await pending).toMatchObject({ ok: false, error_code: 'timeout' })
  })

  it('reads non-streaming JSON and raw non-JSON data lines', async () => {
    const jsonFetch = vi.fn(async () =>
      jsonResponse({ choices: [{ message: { content: 'pong' } }] })
    )
    const jsonOutcome = await streamChatCompletion(
      cloudConfig,
      { ...baseRequest, stream: false },
      { deps: { fetchImpl: jsonFetch as unknown as typeof fetch } }
    )
    expect(jsonOutcome).toMatchObject({ ok: true, text: 'pong' })

    const manual = createManualStream()
    manual.push('data: hello \n\ndata: world\n\ndata: [DONE]\n\n')
    manual.close()
    const rawFetch = vi.fn(async () => sseResponse(manual.stream))
    const rawOutcome = await streamChatCompletion(cloudConfig, baseRequest, {
      deps: { fetchImpl: rawFetch as unknown as typeof fetch },
    })
    expect(rawOutcome).toMatchObject({ ok: true, text: 'helloworld' })
  })

  it('maps HTTP error statuses with exactly one attempt and never echoes the body', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const cases: Array<[number, string]> = [
      [400, 'bad_request'],
      [401, 'unauthorized'],
      [403, 'forbidden'],
      [404, 'not_found'],
      [429, 'rate_limited'],
      [500, 'server_error'],
      [503, 'server_error'],
    ]
    for (const [status, code] of cases) {
      const fetchImpl = vi.fn(
        async () => new Response(`provider body leaking ${SECRET}`, { status })
      )
      const outcome = await streamChatCompletion(cloudConfig, baseRequest, {
        deps: { fetchImpl: fetchImpl as unknown as typeof fetch },
      })
      expect(outcome).toMatchObject({ ok: false, error_code: code, status })
      expect(fetchImpl).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(outcome)).not.toContain(SECRET)

      const testResult = await testLlmConnection(cloudConfig, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
      })
      expect(testResult).toMatchObject({ ok: false, error_code: code, status })
      expect(testResult.message).not.toContain(SECRET)
      expect(testResult.message).not.toContain('provider body')
      expect(fetchImpl).toHaveBeenCalledTimes(2)
    }
    for (const call of warn.mock.calls) {
      expect(JSON.stringify(call)).not.toContain(SECRET)
      expect(JSON.stringify(call)).not.toContain('provider body')
    }
  })

  it('treats an SSE error object and an unparseable body as bad_response', async () => {
    const errStream = createManualStream()
    errStream.push('data: {"error":{"message":"boom"}}\n\n')
    const errFetch = vi.fn(async () => sseResponse(errStream.stream))
    expect(
      await streamChatCompletion(cloudConfig, baseRequest, {
        deps: { fetchImpl: errFetch as unknown as typeof fetch },
      })
    ).toMatchObject({ ok: false, error_code: 'bad_response' })

    const garbageFetch = vi.fn(
      async () => new Response('<html>proxy</html>', { headers: { 'content-type': 'text/html' } })
    )
    expect(
      await streamChatCompletion(cloudConfig, baseRequest, {
        deps: { fetchImpl: garbageFetch as unknown as typeof fetch },
      })
    ).toMatchObject({ ok: false, error_code: 'bad_response' })
  })

  it('propagates external abort and skips fetch when pre-aborted or unconfigured', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const fetchImpl = vi.fn(() => new Promise<Response>(() => undefined))
    const pending = streamChatCompletion(cloudConfig, baseRequest, {
      signal: controller.signal,
      deps: { fetchImpl: fetchImpl as unknown as typeof fetch },
    })
    await vi.advanceTimersByTimeAsync(500)
    controller.abort()
    expect(await pending).toMatchObject({ ok: false, error_code: 'aborted' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    fetchImpl.mockClear()
    expect(
      await streamChatCompletion(cloudConfig, baseRequest, {
        signal: controller.signal,
        deps: { fetchImpl: fetchImpl as unknown as typeof fetch },
      })
    ).toMatchObject({ ok: false, error_code: 'aborted' })
    expect(
      await streamChatCompletion({ ...cloudConfig, api_key: '' }, baseRequest, {
        deps: { fetchImpl: fetchImpl as unknown as typeof fetch },
      })
    ).toMatchObject({ ok: false, error_code: 'not_configured' })
    expect(
      await streamChatCompletion(
        { ...cloudConfig, base_url: 'http://api.openai.com/v1' },
        baseRequest,
        { deps: { fetchImpl: fetchImpl as unknown as typeof fetch } }
      )
    ).toMatchObject({ ok: false, error_code: 'invalid_endpoint' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('testLlmConnection sends a minimal non-streaming probe', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ choices: [{ message: { content: '' } }] }))
    const result = await testLlmConnection(cloudConfig, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    expect(result.ok).toBe(true)
    expect(LLM_TEST_MAX_TOKENS).toBe(16)
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    const body = JSON.parse(String(init.body))
    expect(body).toEqual({
      model: 'gpt-4o-mini',
      stream: false,
      temperature: 0,
      max_tokens: LLM_TEST_MAX_TOKENS,
      messages: [{ role: 'user', content: 'Hi' }],
    })
  })
})

describe('streamChatCompletion temperature 400-retry', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('retries once with temperature omitted for both streaming and non-streaming calls', async () => {
    for (const stream of [false, true]) {
      const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        if ('temperature' in body) return new Response(TEMPERATURE_400_BODY, { status: 400 })
        if (!stream) return jsonResponse({ choices: [{ message: { content: 'pong' } }] })
        const manual = createManualStream()
        manual.push(`${deltaFrame('你好')}data: [DONE]\n\n`)
        return sseResponse(manual.stream)
      })
      const outcome = await streamChatCompletion(
        cloudConfig,
        { ...baseRequest, stream },
        { deps: { fetchImpl: fetchImpl as unknown as typeof fetch } }
      )

      expect(outcome).toMatchObject({ ok: true, text: stream ? '你好' : 'pong' })
      expect(fetchImpl).toHaveBeenCalledTimes(2)
      expect(requestBodyAt(fetchImpl, 0).temperature).toBe(0)
      expect(Object.keys(requestBodyAt(fetchImpl, 1))).toEqual([
        'model',
        'stream',
        'max_tokens',
        'messages',
      ])
    }
  })

  it('lets testLlmConnection succeed via the retry without logging a warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      if ('temperature' in body) return new Response(TEMPERATURE_400_BODY, { status: 400 })
      return jsonResponse({ choices: [{ message: { content: '' } }] })
    })
    const result = await testLlmConnection(cloudConfig, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    expect(result.ok).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect('temperature' in requestBodyAt(fetchImpl, 1)).toBe(false)
    expect(warn).not.toHaveBeenCalled()
  })

  it('does not retry a 400 unrelated to temperature or with an empty body', async () => {
    const unrelated = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: 'unknown model specified' } }), {
          status: 400,
        })
    )
    expect(
      await streamChatCompletion(cloudConfig, baseRequest, {
        deps: { fetchImpl: unrelated as unknown as typeof fetch },
      })
    ).toMatchObject({ ok: false, error_code: 'bad_request', status: 400 })
    expect(unrelated).toHaveBeenCalledTimes(1)

    const empty = vi.fn(async () => new Response(null, { status: 400 }))
    expect(
      await streamChatCompletion(cloudConfig, baseRequest, {
        deps: { fetchImpl: empty as unknown as typeof fetch },
      })
    ).toMatchObject({ ok: false, error_code: 'bad_request', status: 400 })
    expect(empty).toHaveBeenCalledTimes(1)
  })

  it('keeps the retry inside the original hardTimeoutMs budget', async () => {
    vi.useFakeTimers()
    let call = 0
    const fetchImpl = vi.fn(() => {
      call += 1
      if (call === 1) {
        return new Promise<Response>((resolve) => {
          setTimeout(() => resolve(new Response(TEMPERATURE_400_BODY, { status: 400 })), 3000)
        })
      }
      return new Promise<Response>(() => undefined)
    })
    const pending = streamChatCompletion(
      cloudConfig,
      { ...baseRequest, firstChunkTimeoutMs: 4000, hardTimeoutMs: 5000, idleTimeoutMs: 4000 },
      { deps: { fetchImpl: fetchImpl as unknown as typeof fetch, now: () => Date.now() } }
    )

    let settled = false
    void pending.then(() => {
      settled = true
    })
    await vi.advanceTimersByTimeAsync(4999)
    expect(settled).toBe(false)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(await pending).toMatchObject({ ok: false, error_code: 'timeout', latency_ms: 5000 })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('re-arms the TTFT timer for the retry without extending the hard cap', async () => {
    vi.useFakeTimers()
    let call = 0
    const fetchImpl = vi.fn(() => {
      call += 1
      const first = call === 1
      return new Promise<Response>((resolve) => {
        setTimeout(
          () =>
            resolve(
              first
                ? new Response(TEMPERATURE_400_BODY, { status: 400 })
                : jsonResponse({ choices: [{ message: { content: 'ok' } }] })
            ),
          first ? 2500 : 1000
        )
      })
    })
    const pending = streamChatCompletion(
      cloudConfig,
      { ...baseRequest, stream: false, firstChunkTimeoutMs: 3000, hardTimeoutMs: 5000 },
      { deps: { fetchImpl: fetchImpl as unknown as typeof fetch, now: () => Date.now() } }
    )
    await vi.advanceTimersByTimeAsync(3500)
    expect(await pending).toMatchObject({ ok: true, text: 'ok', latency_ms: 3500 })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('returns the second failure without a third request when the retry also fails', async () => {
    const cases: Array<[number, string, string]> = [
      [400, 'bad_request', TEMPERATURE_400_BODY],
      [500, 'server_error', `second failure ${SECRET}`],
    ]
    for (const [secondStatus, secondCode, secondBody] of cases) {
      let call = 0
      const fetchImpl = vi.fn(async () => {
        call += 1
        if (call === 1) return new Response(TEMPERATURE_400_BODY, { status: 400 })
        return new Response(secondBody, { status: secondStatus })
      })
      const outcome = await streamChatCompletion(cloudConfig, baseRequest, {
        deps: { fetchImpl: fetchImpl as unknown as typeof fetch },
      })
      expect(outcome).toMatchObject({ ok: false, error_code: secondCode, status: secondStatus })
      expect(fetchImpl).toHaveBeenCalledTimes(2)
      expect(JSON.stringify(outcome)).not.toContain(SECRET)
    }
  })

  it('never retries non-400 statuses even when the body mentions temperature', async () => {
    const cases: Array<[number, string]> = [
      [401, 'unauthorized'],
      [403, 'forbidden'],
      [404, 'not_found'],
      [429, 'rate_limited'],
      [500, 'server_error'],
    ]
    for (const [status, code] of cases) {
      const fetchImpl = vi.fn(async () => new Response(TEMPERATURE_400_BODY, { status }))
      const outcome = await streamChatCompletion(cloudConfig, baseRequest, {
        deps: { fetchImpl: fetchImpl as unknown as typeof fetch },
      })
      expect(outcome).toMatchObject({ ok: false, error_code: code, status })
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    }
  })

  it('cancels immediately on external abort during the 400 probe or the retry', async () => {
    const probeController = new AbortController()
    const stalledBody = createManualStream()
    const probeFetch = vi.fn(async () => sseResponse(stalledBody.stream, 400))
    const duringProbe = streamChatCompletion(cloudConfig, baseRequest, {
      signal: probeController.signal,
      deps: { fetchImpl: probeFetch as unknown as typeof fetch },
    })
    await vi.waitFor(() => expect(probeFetch).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 10))
    probeController.abort()
    expect(await duringProbe).toMatchObject({ ok: false, error_code: 'aborted' })
    expect(probeFetch).toHaveBeenCalledTimes(1)

    const retryController = new AbortController()
    let call = 0
    const retryFetch = vi.fn(() => {
      call += 1
      if (call === 1) return Promise.resolve(new Response(TEMPERATURE_400_BODY, { status: 400 }))
      return new Promise<Response>(() => undefined)
    })
    const duringRetry = streamChatCompletion(cloudConfig, baseRequest, {
      signal: retryController.signal,
      deps: { fetchImpl: retryFetch as unknown as typeof fetch },
    })
    await vi.waitFor(() => expect(retryFetch).toHaveBeenCalledTimes(2))
    retryController.abort()
    expect(await duringRetry).toMatchObject({ ok: false, error_code: 'aborted' })
    expect(retryFetch).toHaveBeenCalledTimes(2)
  })

  it('never leaks the 400 body into the outcome, testLlmConnection message, or console output', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => undefined)
    )
    const marker = 'sensitive-upstream-detail-7c3a'
    const body = JSON.stringify({
      error: {
        message: `invalid temperature: ${marker} ${SECRET}`,
        type: 'invalid_request_error',
      },
    })
    const fetchImpl = vi.fn(async () => new Response(body, { status: 400 }))

    const outcome = await streamChatCompletion(cloudConfig, baseRequest, {
      deps: { fetchImpl: fetchImpl as unknown as typeof fetch },
    })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(outcome)).not.toContain(marker)
    expect(JSON.stringify(outcome)).not.toContain(SECRET)

    const result = await testLlmConnection(cloudConfig, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    expect(result.message).not.toContain(marker)
    expect(result.message).not.toContain(SECRET)
    for (const spy of spies) {
      for (const call of spy.mock.calls) {
        const serialized = JSON.stringify(call)
        expect(serialized).not.toContain(marker)
        expect(serialized).not.toContain(SECRET)
        expect(serialized).not.toContain('invalid temperature')
      }
    }
  })

  it('caps the 400 body probe at 4 KB and cancels the stream', async () => {
    let cancelled = false
    let pulls = 0
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1
        controller.enqueue(encoder.encode('x'.repeat(1024)))
      },
      cancel() {
        cancelled = true
      },
    })
    const endlessFetch = vi.fn(async () => new Response(endless, { status: 400 }))
    expect(
      await streamChatCompletion(cloudConfig, baseRequest, {
        deps: { fetchImpl: endlessFetch as unknown as typeof fetch },
      })
    ).toMatchObject({ ok: false, error_code: 'bad_request', status: 400 })
    expect(cancelled).toBe(true)
    expect(pulls).toBeLessThanOrEqual(6)
    expect(endlessFetch).toHaveBeenCalledTimes(1)

    let hugeCancelled = false
    const huge = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`${TEMPERATURE_400_BODY}${' '.repeat(1024 * 1024)}`))
      },
      cancel() {
        hugeCancelled = true
      },
    })
    let call = 0
    const hugeFetch = vi.fn(async () => {
      call += 1
      if (call === 1) return new Response(huge, { status: 400 })
      return jsonResponse({ choices: [{ message: { content: 'ok' } }] })
    })
    expect(
      await streamChatCompletion(
        cloudConfig,
        { ...baseRequest, stream: false },
        { deps: { fetchImpl: hugeFetch as unknown as typeof fetch } }
      )
    ).toMatchObject({ ok: true, text: 'ok' })
    expect(hugeCancelled).toBe(true)
    expect(hugeFetch).toHaveBeenCalledTimes(2)
  })
})

describe('streamChatCompletion finish_reason capture', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  const finishFrame = (reason: string): string =>
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: reason }] })}\n\n`

  it('captures finish_reason from a trailing empty-delta SSE chunk and drops reasoning deltas', async () => {
    const manual = createManualStream()
    manual.push(reasoningFrame('hidden reasoning step one'))
    manual.push(reasoningFrame('hidden reasoning step two'))
    manual.push(deltaFrame('最终文本'))
    manual.push(finishFrame('stop'))
    manual.push('data: [DONE]\n\n')

    const fetchImpl = vi.fn(async () => sseResponse(manual.stream))
    const outcome = await streamChatCompletion(cloudConfig, baseRequest, {
      deps: { fetchImpl: fetchImpl as unknown as typeof fetch },
    })
    expect(outcome).toMatchObject({ ok: true, text: '最终文本', finish_reason: 'stop' })
    expect(JSON.stringify(outcome)).not.toContain('hidden reasoning')
  })

  it('reports finish_reason length with empty content when reasoning exhausts max_tokens', async () => {
    const manual = createManualStream()
    manual.push(reasoningFrame('spent the entire budget thinking'))
    manual.push(finishFrame('length'))
    manual.push('data: [DONE]\n\n')

    const fetchImpl = vi.fn(async () => sseResponse(manual.stream))
    const outcome = await streamChatCompletion(cloudConfig, baseRequest, {
      deps: { fetchImpl: fetchImpl as unknown as typeof fetch },
    })
    expect(outcome).toMatchObject({ ok: true, text: '', finish_reason: 'length' })
    expect(JSON.stringify(outcome)).not.toContain('spent the entire budget')
  })

  it('parses finish_reason from non-streaming JSON and omits the key when absent', async () => {
    const withReason = vi.fn(async () =>
      jsonResponse({ choices: [{ message: { content: 'pong' }, finish_reason: 'stop' }] })
    )
    expect(
      await streamChatCompletion(
        cloudConfig,
        { ...baseRequest, stream: false },
        { deps: { fetchImpl: withReason as unknown as typeof fetch } }
      )
    ).toMatchObject({ ok: true, text: 'pong', finish_reason: 'stop' })

    const withoutReason = vi.fn(async () =>
      jsonResponse({ choices: [{ message: { content: 'pong' } }] })
    )
    const outcome = await streamChatCompletion(
      cloudConfig,
      { ...baseRequest, stream: false },
      { deps: { fetchImpl: withoutReason as unknown as typeof fetch } }
    )
    expect(outcome).toMatchObject({ ok: true, text: 'pong' })
    expect('finish_reason' in outcome).toBe(false)
  })

  it('treats a clean SSE EOF without [DONE] or finish_reason as bad_response', async () => {
    const manual = createManualStream()
    manual.push(`${deltaFrame('半句没说完')}data: {"choices":[{"delta":{"content":"，"}}]}\n\n`)
    manual.close()

    const fetchImpl = vi.fn(async () => sseResponse(manual.stream))
    const outcome = await streamChatCompletion(cloudConfig, baseRequest, {
      deps: { fetchImpl: fetchImpl as unknown as typeof fetch },
    })
    expect(outcome).toMatchObject({ ok: false, error_code: 'bad_response' })
    expect(JSON.stringify(outcome)).not.toContain('半句没说完')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('accepts an SSE stream that ends after finish_reason without [DONE]', async () => {
    for (const reason of ['stop', 'length']) {
      const withNewline = createManualStream()
      withNewline.push(`${deltaFrame('完整')}${finishFrame(reason)}`)
      withNewline.close()
      const outcome = await streamChatCompletion(cloudConfig, baseRequest, {
        deps: {
          fetchImpl: (async () => sseResponse(withNewline.stream)) as unknown as typeof fetch,
        },
      })
      expect(outcome).toMatchObject({ ok: true, text: '完整', finish_reason: reason })
    }

    const noNewline = createManualStream()
    noNewline.push(`${deltaFrame('完整')}${finishFrame('stop').trimEnd()}`)
    noNewline.close()
    expect(
      await streamChatCompletion(cloudConfig, baseRequest, {
        deps: { fetchImpl: (async () => sseResponse(noNewline.stream)) as unknown as typeof fetch },
      })
    ).toMatchObject({ ok: true, text: '完整', finish_reason: 'stop' })
  })

  it('accepts a [DONE] sentinel flushed at EOF without a trailing newline', async () => {
    const manual = createManualStream()
    manual.push(`${deltaFrame('完整')}data: [DONE]`)
    manual.close()
    expect(
      await streamChatCompletion(cloudConfig, baseRequest, {
        deps: { fetchImpl: (async () => sseResponse(manual.stream)) as unknown as typeof fetch },
      })
    ).toMatchObject({ ok: true, text: '完整' })
  })

  it('keeps the non-SSE JSON fallback intact for generic content types', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: 'pong' } }] }), {
          headers: { 'content-type': 'text/plain' },
        })
    )
    expect(
      await streamChatCompletion(
        cloudConfig,
        { ...baseRequest, stream: false },
        { deps: { fetchImpl: fetchImpl as unknown as typeof fetch } }
      )
    ).toMatchObject({ ok: true, text: 'pong' })
  })
})

interface RecordedRequest {
  method: string
  url: string
  headers: IncomingHttpHeaders
  body: string
}

const USE_COMPLETION_TOKENS_400 = JSON.stringify({
  error: {
    message:
      "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
    type: 'invalid_request_error',
  },
})

describe('streamChatCompletion reasoning-model parameter fallback', () => {
  const okSseFetch = () => {
    const manual = createManualStream()
    manual.push(`${deltaFrame('你好')}data: [DONE]\n\n`)
    return sseResponse(manual.stream)
  }

  it.each([
    false,
    true,
  ])('switches max_tokens to max_completion_tokens when a 400 asks for it (stream=%s)', async (stream) => {
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      if ('max_tokens' in body) return new Response(USE_COMPLETION_TOKENS_400, { status: 400 })
      return stream ? okSseFetch() : jsonResponse({ choices: [{ message: { content: 'pong' } }] })
    })
    const outcome = await streamChatCompletion(
      cloudConfig,
      { ...baseRequest, stream },
      { deps: { fetchImpl: fetchImpl as unknown as typeof fetch } }
    )
    expect(outcome).toMatchObject({ ok: true, text: stream ? '你好' : 'pong' })
    expect(JSON.stringify(outcome)).not.toContain(SECRET)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(requestBodyAt(fetchImpl, 0).max_tokens).toBe(256)
    const second = requestBodyAt(fetchImpl, 1)
    expect('max_tokens' in second).toBe(false)
    expect(second.max_completion_tokens).toBe(256)
    expect(second.temperature).toBe(0)
  })

  it('composes temperature and token-parameter fallbacks and never exceeds three attempts', async () => {
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      if ('temperature' in body) return new Response(TEMPERATURE_400_BODY, { status: 400 })
      if ('max_tokens' in body) return new Response(USE_COMPLETION_TOKENS_400, { status: 400 })
      return jsonResponse({ choices: [{ message: { content: 'ok' } }] })
    })
    const outcome = await streamChatCompletion(
      cloudConfig,
      { ...baseRequest, stream: false },
      { deps: { fetchImpl: fetchImpl as unknown as typeof fetch } }
    )
    expect(outcome).toMatchObject({ ok: true, text: 'ok' })
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    expect(Object.keys(requestBodyAt(fetchImpl, 2))).toEqual([
      'model',
      'stream',
      'max_completion_tokens',
      'messages',
    ])

    const alwaysTemperature = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      if ('temperature' in body) return new Response(TEMPERATURE_400_BODY, { status: 400 })
      return new Response(USE_COMPLETION_TOKENS_400, { status: 400 })
    })
    expect(
      await streamChatCompletion(cloudConfig, baseRequest, {
        deps: { fetchImpl: alwaysTemperature as unknown as typeof fetch },
      })
    ).toMatchObject({ ok: false, error_code: 'bad_request', status: 400 })
    expect(alwaysTemperature).toHaveBeenCalledTimes(3)
  })

  it('does not bounce back to max_tokens or switch on context-length 400s', async () => {
    const bounce = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      return 'max_tokens' in body
        ? new Response(USE_COMPLETION_TOKENS_400, { status: 400 })
        : new Response(
            JSON.stringify({
              error: {
                message: "Unsupported parameter: 'max_completion_tokens'. Use max_tokens instead.",
              },
            }),
            { status: 400 }
          )
    })
    expect(
      await streamChatCompletion(cloudConfig, baseRequest, {
        deps: { fetchImpl: bounce as unknown as typeof fetch },
      })
    ).toMatchObject({ ok: false, error_code: 'bad_request', status: 400 })
    expect(bounce).toHaveBeenCalledTimes(2)

    const contextLength = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: {
              message:
                'This model supports at most 8192 context tokens; you requested 5000 tokens and max_tokens=4096.',
            },
          }),
          { status: 400 }
        )
    )
    expect(
      await streamChatCompletion(cloudConfig, baseRequest, {
        deps: { fetchImpl: contextLength as unknown as typeof fetch },
      })
    ).toMatchObject({ ok: false, error_code: 'bad_request', status: 400 })
    expect(contextLength).toHaveBeenCalledTimes(1)
  })

  it('lets testLlmConnection succeed via the token-parameter switch without logging the 400 body', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const marker = `unsupported-max-tokens ${SECRET}`
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      if ('max_tokens' in body) {
        return new Response(
          JSON.stringify({ error: { message: `${marker} use max_completion_tokens` } }),
          { status: 400 }
        )
      }
      return jsonResponse({ choices: [{ message: { content: '' } }] })
    })
    const result = await testLlmConnection(cloudConfig, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    expect(result.ok).toBe(true)
    expect(requestBodyAt(fetchImpl, 1).max_completion_tokens).toBe(LLM_TEST_MAX_TOKENS)
    expect(JSON.stringify(result)).not.toContain(SECRET)
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe('streamChatCompletion against a loopback node:http fake SSE server', () => {
  const servers: Server[] = []

  afterEach(async () => {
    await Promise.all(
      servers
        .splice(0)
        .map((server) => new Promise<void>((resolve) => server.close(() => resolve())))
    )
  })

  const startServer = async (
    handler: (req: RecordedRequest, res: import('node:http').ServerResponse) => void
  ): Promise<{ baseUrl: string; requests: RecordedRequest[] }> => {
    const requests: RecordedRequest[] = []
    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const record: RecordedRequest = {
          method: req.method ?? '',
          url: req.url ?? '',
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }
        requests.push(record)
        handler(record, res)
      })
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    return { baseUrl: `http://127.0.0.1:${port}/v1`, requests }
  }

  it('streams a chunked SSE completion over real HTTP', async () => {
    const { baseUrl, requests } = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const frame = deltaFrame('你好世界')
      res.write(frame.slice(0, 12))
      setTimeout(() => {
        res.write(frame.slice(12))
        res.write(deltaFrame('。'))
        res.write('data: [DONE]\n\n')
        res.end()
      }, 20)
    })

    const outcome = await streamChatCompletion(
      { base_url: baseUrl, model: 'local-model', api_key: '' },
      { ...baseRequest, model: 'local-model' }
    )
    expect(outcome).toMatchObject({ ok: true, text: '你好世界。' })
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ method: 'POST', url: '/v1/chat/completions' })
    expect(requests[0]?.headers.authorization).toBeUndefined()
  })

  it('maps a loopback 401 without retrying', async () => {
    const { baseUrl, requests } = await startServer((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: `bad key ${SECRET}` } }))
    })
    const outcome = await streamChatCompletion(
      { base_url: baseUrl, model: 'local-model', api_key: SECRET },
      { ...baseRequest, model: 'local-model' }
    )
    expect(outcome).toMatchObject({ ok: false, error_code: 'unauthorized', status: 401 })
    expect(requests).toHaveLength(1)
    expect(requests[0]?.headers.authorization).toBe(`Bearer ${SECRET}`)
    expect(JSON.stringify(outcome)).not.toContain(SECRET)
  })
})
