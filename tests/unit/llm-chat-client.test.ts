import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type ChatCompletionRequest,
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
    // t=1000: idle deadline moves to 2500.
    await vi.advanceTimersByTimeAsync(1000)
    manual.push(reasoningFrame('hidden chain of thought'))
    // t=2000: idle deadline moves to 3500.
    await vi.advanceTimersByTimeAsync(1000)
    manual.push(reasoningFrame('more hidden reasoning'))
    // t=3000: idle deadline moves to 4500.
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
    manual.push('data: hello \n\ndata: world\n\n')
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
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    const body = JSON.parse(String(init.body))
    expect(body).toEqual({
      model: 'gpt-4o-mini',
      stream: false,
      temperature: 0,
      max_tokens: 1,
      messages: [{ role: 'user', content: 'Hi' }],
    })
  })
})

interface RecordedRequest {
  method: string
  url: string
  headers: IncomingHttpHeaders
  body: string
}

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
