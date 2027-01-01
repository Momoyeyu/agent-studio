import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { updateLlmProviderConfig } from '../../src/kernel/llm/provider-store.ts'
import { buildVoicePolishMessages } from '../../src/kernel/voice-polish/voice-polish-prompt.ts'
import { VoicePolishService } from '../../src/kernel/voice-polish/voice-polish-service.ts'
import { updateVoiceSettings } from '../../src/kernel/voice-polish/voice-settings-store.ts'
import { VOICE_POLISH_LIMITS, voicePolishMaxTokens } from '../../src/shared/voice-polish.ts'

const RAW = '嗯那个今天下午三点我们开个会讨论一下发布计划'

const encoder = new TextEncoder()

const sseFrame = (choice: Record<string, unknown>): string =>
  `data: ${JSON.stringify({ choices: [choice] })}\n\n`

const sseResponseFrom = (frames: string[]): Response => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame))
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

const sseService = (db: StudioDb, fetchImpl: ReturnType<typeof vi.fn>): VoicePolishService =>
  new VoicePolishService({ db, chatDeps: { fetchImpl: fetchImpl as unknown as typeof fetch } })

const setupDb = (options: { configureLlm?: boolean; enablePolish?: boolean } = {}): StudioDb => {
  const db = new StudioDb(':memory:')
  if (options.configureLlm ?? true) {
    updateLlmProviderConfig(db, { base_url: 'http://127.0.0.1:11434/v1', model: 'local-model' })
  }
  if (options.enablePolish ?? true) {
    updateVoiceSettings(db, { polish_enabled: true })
  }
  return db
}

const hangingChat = () =>
  vi.fn(
    (
      _config: unknown,
      _request: unknown,
      options: { signal?: AbortSignal } = {}
    ): Promise<{ ok: false; error_code: 'aborted'; latency_ms: number }> =>
      new Promise((resolve) => {
        options.signal?.addEventListener(
          'abort',
          () => resolve({ ok: false, error_code: 'aborted', latency_ms: 1 }),
          { once: true }
        )
      })
  )

describe('VoicePolishService', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('short-circuits with zero chat calls when polish is inactive, blank, or too long', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const chat = vi.fn()

    const offDb = setupDb({ enablePolish: false })
    const off = new VoicePolishService({ db: offDb, chat: chat as never })
    expect(await off.run({ request_id: 'r-off', text: RAW })).toMatchObject({
      request_id: 'r-off',
      text: RAW,
      polished: false,
      reason: 'inactive',
    })

    const unconfiguredDb = setupDb({ configureLlm: false, enablePolish: false })
    const unconfigured = new VoicePolishService({ db: unconfiguredDb, chat: chat as never })
    expect(await unconfigured.run({ request_id: 'r-unconf', text: RAW })).toMatchObject({
      polished: false,
      reason: 'inactive',
    })

    const activeDb = setupDb()
    const active = new VoicePolishService({ db: activeDb, chat: chat as never })
    expect(await active.run({ request_id: 'r-empty', text: '   \n ' })).toMatchObject({
      text: '   \n ',
      polished: false,
      reason: 'empty_input',
    })
    const huge = '字'.repeat(VOICE_POLISH_LIMITS.MAX_INPUT_CHARS + 1)
    expect(await active.run({ request_id: 'r-long', text: huge })).toMatchObject({
      text: huge,
      polished: false,
      reason: 'too_long',
    })

    expect(chat).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(4)
    offDb.close()
    unconfiguredDb.close()
    activeDb.close()
  })

  it('returns cleaned polished text with the frozen request parameters', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const db = setupDb()
    const chat = vi.fn(async () => ({
      ok: true as const,
      text: '<output>今天下午三点我们开个会讨论一下发布计划。</output>',
      latency_ms: 42,
    }))
    const service = new VoicePolishService({ db, chat: chat as never, now: () => 1000 })

    const result = await service.run({ request_id: 'r-ok', text: RAW })
    expect(result).toEqual({
      request_id: 'r-ok',
      text: '今天下午三点我们开个会讨论一下发布计划。',
      polished: true,
      reason: null,
      elapsed_ms: 0,
    })
    const [config, request, options] = chat.mock.calls[0] as unknown as [
      { base_url: string; model: string; api_key: string },
      Record<string, unknown>,
      { signal?: AbortSignal },
    ]
    expect(config.base_url).toBe('http://127.0.0.1:11434/v1')
    expect(request).toEqual({
      model: 'local-model',
      messages: buildVoicePolishMessages(RAW),
      maxTokens: voicePolishMaxTokens(RAW.length),
      temperature: 0,
      stream: true,
      firstChunkTimeoutMs: VOICE_POLISH_LIMITS.FIRST_CHUNK_TIMEOUT_MS,
      hardTimeoutMs: VOICE_POLISH_LIMITS.HARD_TIMEOUT_MS,
      idleTimeoutMs: VOICE_POLISH_LIMITS.SSE_IDLE_TIMEOUT_MS,
    })
    expect(options.signal).toBeInstanceOf(AbortSignal)
    db.close()
  })

  it('falls back to exact raw text on provider failure, guard rejection, and thrown chat', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const db = setupDb()

    const failing = new VoicePolishService({
      db,
      chat: vi.fn(async () => ({
        ok: false as const,
        error_code: 'rate_limited' as const,
        status: 429,
        latency_ms: 5,
      })) as never,
    })
    expect(await failing.run({ request_id: 'r-429', text: RAW })).toMatchObject({
      text: RAW,
      polished: false,
      reason: 'rate_limited',
    })

    const guarded = new VoicePolishService({
      db,
      chat: vi.fn(async () => ({
        ok: true as const,
        text: '好的，以下是整理后的内容：今天下午三点开会讨论发布计划。',
        latency_ms: 5,
      })) as never,
    })
    expect(await guarded.run({ request_id: 'r-guard', text: RAW })).toMatchObject({
      text: RAW,
      polished: false,
      reason: 'guard_rejected',
    })

    const throwing = new VoicePolishService({
      db,
      chat: vi.fn(async () => {
        throw new Error('unexpected')
      }) as never,
    })
    expect(await throwing.run({ request_id: 'r-throw', text: RAW })).toMatchObject({
      text: RAW,
      polished: false,
      reason: 'network_error',
    })
    db.close()
  })

  it('preempts the in-flight request so the newest request wins', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const db = setupDb()
    let call = 0
    const chat = vi.fn(
      (_config: unknown, _request: unknown, options: { signal?: AbortSignal } = {}) => {
        call += 1
        if (call === 1) return hangingChat()(_config, _request, options)
        return Promise.resolve({ ok: true as const, text: '第二条整理结果。', latency_ms: 3 })
      }
    )
    const service = new VoicePolishService({ db, chat: chat as never })

    const first = service.run({ request_id: 'r-1', text: '第一条嗯嗯原始口述内容' })
    const second = service.run({ request_id: 'r-2', text: '第二条嗯嗯原始口述内容' })

    expect(await first).toMatchObject({
      request_id: 'r-1',
      text: '第一条嗯嗯原始口述内容',
      polished: false,
      reason: 'aborted',
    })
    expect(await second).toMatchObject({
      request_id: 'r-2',
      text: '第二条整理结果。',
      polished: true,
      reason: null,
    })
    db.close()
  })

  it('cancel is generation-guarded by exact request_id and dispose aborts the active request', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const db = setupDb()
    const chat = hangingChat()
    const service = new VoicePolishService({ db, chat: chat as never })

    const pending = service.run({ request_id: 'r-live', text: RAW })
    expect(service.cancel('r-stale')).toEqual({ cancelled: false })
    expect(service.cancel('r-live')).toEqual({ cancelled: true })
    expect(service.cancel('r-live')).toEqual({ cancelled: false })
    expect(await pending).toMatchObject({ request_id: 'r-live', text: RAW, reason: 'aborted' })

    const next = service.run({ request_id: 'r-next', text: RAW })
    service.dispose()
    expect(await next).toMatchObject({ request_id: 'r-next', text: RAW, reason: 'aborted' })
    db.close()
  })

  it('never passes transcript text or model output to any console method', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => undefined)
    )
    const db = setupDb()
    const modelOutput = '好的，这是一个不该被记录的模型回复'
    const service = new VoicePolishService({
      db,
      chat: vi.fn(async () => ({ ok: true as const, text: modelOutput, latency_ms: 9 })) as never,
    })
    await service.run({ request_id: 'r-privacy', text: RAW })

    const failing = new VoicePolishService({
      db,
      chat: vi.fn(async () => ({
        ok: false as const,
        error_code: 'timeout' as const,
        latency_ms: 5000,
      })) as never,
    })
    await failing.run({ request_id: 'r-privacy-2', text: RAW })

    for (const spy of spies) {
      for (const args of spy.mock.calls) {
        const serialized = JSON.stringify(args)
        expect(serialized).not.toContain(RAW)
        expect(serialized).not.toContain('发布计划')
        expect(serialized).not.toContain(modelOutput)
      }
    }
    db.close()
  })

  it('polishes a reasoning-style stream within the raised budget and never leaks reasoning text', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const db = setupDb()
    const fetchImpl = vi.fn(async () =>
      sseResponseFrom([
        sseFrame({ delta: { reasoning_content: '先理解用户想约会议' }, finish_reason: null }),
        sseFrame({ delta: { reasoning_content: '去掉开头的语气词' }, finish_reason: null }),
        sseFrame({
          delta: { content: '<output>今天下午三点我们开个会讨论一下发布计划。</output>' },
          finish_reason: null,
        }),
        sseFrame({ delta: {}, finish_reason: 'stop' }),
        'data: [DONE]\n\n',
      ])
    )

    const result = await sseService(db, fetchImpl).run({ request_id: 'r-reasoning', text: RAW })
    expect(result).toMatchObject({
      text: '今天下午三点我们开个会讨论一下发布计划。',
      polished: true,
      reason: null,
    })
    expect(JSON.stringify(result)).not.toContain('先理解用户')

    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    const sent = JSON.parse(String(init.body)) as Record<string, unknown>
    expect(sent.max_tokens).toBe(voicePolishMaxTokens(RAW.length))
    expect(sent.max_tokens).toBeGreaterThanOrEqual(VOICE_POLISH_LIMITS.MIN_MAX_TOKENS)
    expect(warn).not.toHaveBeenCalled()
    db.close()
  })

  it('preserves the entire transcript when a multipart reply contains an unsupported part', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const db = setupDb()
    const content = [
      { type: 'text', text: '今天下午三点我们开个会讨论发布计划。' },
      { type: 'audio' },
    ]
    const service = sseService(
      db,
      vi.fn(async () => sseResponseFrom([sseFrame({ delta: { content }, finish_reason: 'stop' })]))
    )
    expect(await service.run({ request_id: 'multipart', text: RAW })).toMatchObject({
      text: RAW,
      polished: false,
      reason: 'bad_response',
    })
    db.close()
  })

  it('reports truncated instead of guard_rejected when finish_reason is length', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const db = setupDb()

    const exhausted = sseService(
      db,
      vi.fn(async () =>
        sseResponseFrom([
          sseFrame({ delta: { reasoning_content: '全部预算都用在思考上' }, finish_reason: null }),
          sseFrame({ delta: {}, finish_reason: 'length' }),
          'data: [DONE]\n\n',
        ])
      )
    )
    expect(await exhausted.run({ request_id: 'r-len-empty', text: RAW })).toMatchObject({
      text: RAW,
      polished: false,
      reason: 'truncated',
    })

    const partial = sseService(
      db,
      vi.fn(async () =>
        sseResponseFrom([
          sseFrame({ delta: { content: '今天下' }, finish_reason: 'length' }),
          'data: [DONE]\n\n',
        ])
      )
    )
    expect(await partial.run({ request_id: 'r-len-partial', text: RAW })).toMatchObject({
      text: RAW,
      polished: false,
      reason: 'truncated',
    })

    const stoppedEarly = sseService(
      db,
      vi.fn(async () =>
        sseResponseFrom([
          sseFrame({ delta: { content: '今天下' }, finish_reason: 'stop' }),
          'data: [DONE]\n\n',
        ])
      )
    )
    expect(await stoppedEarly.run({ request_id: 'r-stop-partial', text: RAW })).toMatchObject({
      text: RAW,
      polished: false,
      reason: 'guard_rejected',
    })

    for (const call of warn.mock.calls) {
      const serialized = JSON.stringify(call)
      expect(serialized).not.toContain(RAW)
      expect(serialized).not.toContain('全部预算都用在思考上')
      expect(serialized).not.toContain('今天下')
    }
    db.close()
  })

  it('rejects finish_reason length even when the partial output would pass the guard', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const db = setupDb()
    const looksComplete = '<output>今天下午三点我们开个会讨论一下发布计划。</output>'

    const mocked = new VoicePolishService({
      db,
      chat: vi.fn(async () => ({
        ok: true as const,
        text: looksComplete,
        finish_reason: 'length',
        latency_ms: 5,
      })) as never,
    })
    expect(await mocked.run({ request_id: 'r-len-mocked', text: RAW })).toMatchObject({
      text: RAW,
      polished: false,
      reason: 'truncated',
    })

    const streamed = sseService(
      db,
      vi.fn(async () =>
        sseResponseFrom([
          sseFrame({ delta: { content: looksComplete }, finish_reason: null }),
          sseFrame({ delta: {}, finish_reason: 'length' }),
          'data: [DONE]\n\n',
        ])
      )
    )
    expect(await streamed.run({ request_id: 'r-len-streamed', text: RAW })).toMatchObject({
      text: RAW,
      polished: false,
      reason: 'truncated',
    })

    expect(warn).toHaveBeenCalledTimes(2)
    db.close()
  })

  it('rejects a clean SSE EOF without [DONE] or finish_reason and accepts finish_reason without [DONE]', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const db = setupDb()
    const content = '<output>今天下午三点我们开个会讨论一下发布计划。</output>'

    const disconnected = sseService(
      db,
      vi.fn(async () => sseResponseFrom([sseFrame({ delta: { content }, finish_reason: null })]))
    )
    expect(await disconnected.run({ request_id: 'r-eof', text: RAW })).toMatchObject({
      text: RAW,
      polished: false,
      reason: 'bad_response',
    })

    const finishedWithoutDone = sseService(
      db,
      vi.fn(async () =>
        sseResponseFrom([
          sseFrame({ delta: { content }, finish_reason: null }),
          sseFrame({ delta: {}, finish_reason: 'stop' }),
        ])
      )
    )
    expect(await finishedWithoutDone.run({ request_id: 'r-no-done', text: RAW })).toMatchObject({
      text: '今天下午三点我们开个会讨论一下发布计划。',
      polished: true,
      reason: null,
    })
    db.close()
  })

  it('rejects digit-altering rewrites and accepts self-repair digit deletions', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const db = setupDb()

    const altered = new VoicePolishService({
      db,
      chat: vi.fn(async () => ({
        ok: true as const,
        text: '<output>5 pieces of good</output>',
        finish_reason: 'stop',
        latency_ms: 5,
      })) as never,
    })
    expect(await altered.run({ request_id: 'r-digit', text: '50 pieces of code' })).toMatchObject({
      text: '50 pieces of code',
      polished: false,
      reason: 'guard_rejected',
    })

    const repaired = new VoicePolishService({
      db,
      chat: vi.fn(async () => ({
        ok: true as const,
        text: '<output>5 个</output>',
        finish_reason: 'stop',
        latency_ms: 5,
      })) as never,
    })
    expect(await repaired.run({ request_id: 'r-repair', text: '3 个，不对，5 个' })).toMatchObject({
      text: '5 个',
      polished: true,
      reason: null,
    })
    db.close()
  })

  it('still enforces the hard timeout when a reasoning stream never finishes within the larger budget', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const db = setupDb()
    vi.useFakeTimers()
    let ctrl!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        ctrl = controller
      },
    })
    const fetchImpl = vi.fn(
      async () =>
        new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    )
    const service = new VoicePolishService({
      db,
      now: () => Date.now(),
      chatDeps: { fetchImpl: fetchImpl as unknown as typeof fetch, now: () => Date.now() },
    })

    const pending = service.run({ request_id: 'r-hard-timeout', text: RAW })
    const thinking = encoder.encode(
      sseFrame({ delta: { reasoning_content: '还在思考中' }, finish_reason: null })
    )
    for (let t = 0; t < 4000; t += 1000) {
      await vi.advanceTimersByTimeAsync(1000)
      ctrl.enqueue(thinking)
    }
    let settled = false
    void pending.then(() => {
      settled = true
    })
    await vi.advanceTimersByTimeAsync(999)
    await Promise.resolve()
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)

    expect(await pending).toMatchObject({ text: RAW, polished: false, reason: 'timeout' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    db.close()
  })

  it.each([
    'length',
    'LENGTH',
    'max_tokens',
    'MAX_TOKENS',
  ])('reports truncated for token-limit finish reason %s even when output passes the guard', async (finishReason) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const db = setupDb()
    const service = new VoicePolishService({
      db,
      chat: vi.fn(async () => ({
        ok: true as const,
        text: '<output>今天下午三点我们开个会讨论一下发布计划。</output>',
        finish_reason: finishReason,
        latency_ms: 5,
      })) as never,
    })
    expect(await service.run({ request_id: 'r-trunc', text: RAW })).toMatchObject({
      text: RAW,
      polished: false,
      reason: 'truncated',
    })
    db.close()
  })

  it('accepts stop finish reasons (and logs bounded request metadata on fallback)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const db = setupDb()
    const apiKey = 'test-secret-key-9f8e7d6c'
    updateLlmProviderConfig(db, { api_key: apiKey })

    const stopped = new VoicePolishService({
      db,
      chat: vi.fn(async () => ({
        ok: true as const,
        text: '<output>今天下午三点我们开个会讨论一下发布计划。</output>',
        finish_reason: 'stop',
        latency_ms: 5,
      })) as never,
    })
    expect(await stopped.run({ request_id: 'r-stop', text: RAW })).toMatchObject({
      polished: true,
      reason: null,
    })
    expect(warn).not.toHaveBeenCalled()

    let clock = 500
    const failing = new VoicePolishService({
      db,
      now: () => {
        const value = clock
        clock += 7
        return value
      },
      chat: vi.fn(async () => ({
        ok: false as const,
        error_code: 'timeout' as const,
        latency_ms: 5000,
      })) as never,
    })
    const longRequestId = `vp-${'x'.repeat(200)}`
    const result = await failing.run({ request_id: longRequestId, text: RAW })
    expect(result).toEqual({
      request_id: longRequestId,
      text: RAW,
      polished: false,
      reason: 'timeout',
      elapsed_ms: 7,
    })
    expect(warn).toHaveBeenCalledTimes(1)
    const [label, meta] = warn.mock.calls[0] ?? []
    expect(label).toBe('[voice-polish] fallback')
    expect(meta).toEqual({
      request_id: longRequestId.slice(0, 64),
      reason: 'timeout',
      input_chars: RAW.length,
      elapsed_ms: 7,
    })
    const serialized = JSON.stringify(warn.mock.calls)
    expect(serialized).not.toContain(apiKey)
    expect(serialized).not.toContain(RAW)
    db.close()
  })
})
