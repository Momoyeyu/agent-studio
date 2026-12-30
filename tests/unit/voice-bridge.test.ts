import { describe, expect, it, vi } from 'vitest'
import type { TauriEventListen, TauriInvoke } from '../../src/renderer/src/bridge/tauri-host.ts'
import {
  createVoiceCommands,
  listenVoiceState,
  parseVoiceError,
} from '../../src/renderer/src/bridge/tauri-voice.ts'
import type { VoiceErrorCode, VoiceStateEvent } from '../../src/shared/voice.ts'

const VOICE_ERROR_CODES: readonly VoiceErrorCode[] = [
  'permission-denied',
  'no-input-device',
  'model-missing',
  'engine-failed',
  'busy',
]

const IDLE_STATE: VoiceStateEvent = {
  sessionId: null,
  status: 'idle',
  elapsedMs: 0,
  level: 0,
  partialText: '',
  capReached: false,
  error: null,
}

const PARTIAL_TEXT_CASES: readonly (readonly [VoiceStateEvent['status'], unknown, string])[] = [
  ['recording', '你好世界', '你好世界'],
  ['recording', '  你好 世界  ', '  你好 世界  '],
  ['recording', '', ''],
  ['transcribing', '你好世界', ''],
  ['idle', 'stale partial', ''],
  ['recording', 42, ''],
  ['recording', null, ''],
  ['recording', undefined, ''],
  ['recording', {}, ''],
  ['recording', ['a'], ''],
  ['recording', true, ''],
]

const partialPayload = (status: VoiceStateEvent['status'], partialText: unknown) => {
  const base = { sessionId: 's-p', status, elapsedMs: 250, level: 0.3, error: null }
  return partialText === undefined ? base : { ...base, partialText }
}

const createCommands = (
  responder: (command: string, args?: Record<string, unknown>) => unknown = () => undefined
) => {
  const invoke = vi.fn(
    async (command: string, args?: Record<string, unknown>): Promise<unknown> =>
      responder(command, args)
  )
  const typedInvoke = invoke as unknown as TauriInvoke
  return { invoke, commands: createVoiceCommands(typedInvoke) }
}

const createListener = () => {
  const listeners = new Map<string, (event: { payload: unknown }) => void>()
  const listen = vi.fn(async (event: string, handler: (e: { payload: unknown }) => void) => {
    listeners.set(event, handler)
    return () => {
      listeners.delete(event)
    }
  })
  const typedListen = listen as unknown as TauriEventListen
  return { listen: typedListen, mockListen: listen, listeners }
}

describe('parseVoiceError', () => {
  it('preserves every frozen VoiceErrorCode with its message', () => {
    for (const code of VOICE_ERROR_CODES) {
      expect(parseVoiceError({ code, message: `m-${code}` })).toEqual({
        code,
        message: `m-${code}`,
      })
    }
  })

  it('falls back to the code string when a known code has an empty or missing message', () => {
    for (const code of VOICE_ERROR_CODES) {
      expect(parseVoiceError({ code, message: '' })).toEqual({ code, message: code })
    }
    expect(parseVoiceError({ code: 'busy' })).toEqual({ code: 'busy', message: 'busy' })
    expect(parseVoiceError({ code: 'model-missing', message: 42 })).toEqual({
      code: 'model-missing',
      message: 'model-missing',
    })
  })

  it('maps an unknown code with a message to engine-failed', () => {
    expect(parseVoiceError({ code: 'weird', message: 'mic exploded' })).toEqual({
      code: 'engine-failed',
      message: 'mic exploded',
    })
  })

  it('maps objects without code or message, strings, numbers, null and undefined safely', () => {
    for (const input of [{}, { code: 'unknown' }, 'mic unplugged', 42, null, undefined]) {
      const parsed = parseVoiceError(input)
      expect(parsed.code).toBe('engine-failed')
      expect(typeof parsed.message).toBe('string')
      expect(parsed.message.length).toBeGreaterThan(0)
    }
    expect(parseVoiceError('mic unplugged')).toEqual({
      code: 'engine-failed',
      message: 'mic unplugged',
    })
    expect(parseVoiceError(42)).toEqual({ code: 'engine-failed', message: '42' })
    expect(parseVoiceError(null)).toEqual({ code: 'engine-failed', message: 'Voice input failed' })
    expect(parseVoiceError(undefined)).toEqual({
      code: 'engine-failed',
      message: 'Voice input failed',
    })
  })

  it('maps a thrown Error to engine-failed with its message', () => {
    expect(parseVoiceError(new Error('boom'))).toEqual({
      code: 'engine-failed',
      message: 'boom',
    })
  })
})

describe('createVoiceCommands', () => {
  it('voiceGetState invokes host_voice_get_state with no args and normalizes a valid payload', async () => {
    const { invoke, commands } = createCommands(() => ({
      sessionId: 's-1',
      status: 'recording',
      elapsedMs: 1_250,
      level: 0.5,
      error: null,
    }))
    expect(await commands.voiceGetState()).toEqual({
      sessionId: 's-1',
      status: 'recording',
      elapsedMs: 1_250,
      level: 0.5,
      partialText: '',
      capReached: false,
      error: null,
    })
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(invoke).toHaveBeenCalledWith('host_voice_get_state')
  })

  it('voiceGetState clamps negative elapsedMs and out-of-range level', async () => {
    const clamped = createCommands(() => ({
      sessionId: 's-2',
      status: 'recording',
      elapsedMs: -50,
      level: 1.75,
      error: null,
    }))
    expect(await clamped.commands.voiceGetState()).toEqual({
      sessionId: 's-2',
      status: 'recording',
      elapsedMs: 0,
      level: 1,
      partialText: '',
      capReached: false,
      error: null,
    })
    const nonFinite = createCommands(() => ({
      sessionId: '   ',
      status: 'transcribing',
      elapsedMs: Number.NaN,
      level: -0.4,
      error: null,
    }))
    expect(await nonFinite.commands.voiceGetState()).toEqual({
      sessionId: null,
      status: 'transcribing',
      elapsedMs: 0,
      level: 0,
      partialText: '',
      capReached: false,
      error: null,
    })
  })

  it('voiceGetState returns the idle VoiceStateEvent on malformed payloads and rejected invokes', async () => {
    for (const malformed of [
      null,
      undefined,
      'recording',
      {},
      { status: 'paused' },
      { status: 3 },
    ]) {
      const { commands } = createCommands(() => malformed)
      expect(await commands.voiceGetState()).toEqual(IDLE_STATE)
    }
    const failing = createCommands(() => Promise.reject({ code: 'engine-failed', message: 'down' }))
    expect(await failing.commands.voiceGetState()).toEqual(IDLE_STATE)
  })

  it('voiceGetState keeps partialText verbatim only while recording', async () => {
    for (const [status, partialText, expected] of PARTIAL_TEXT_CASES) {
      const { commands } = createCommands(() => partialPayload(status, partialText))
      expect(await commands.voiceGetState()).toMatchObject({ status, partialText: expected })
    }
  })

  it('voiceStart invokes host_voice_start and returns { sessionId }', async () => {
    const { invoke, commands } = createCommands(() => ({ sessionId: 's-10' }))
    expect(await commands.voiceStart()).toEqual({ sessionId: 's-10' })
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(invoke).toHaveBeenCalledWith('host_voice_start')
  })

  it('voiceStart rejects with a parsed VoiceError when invoke rejects', async () => {
    const { commands } = createCommands(() =>
      Promise.reject({ code: 'permission-denied', message: 'Microphone access denied' })
    )
    await expect(commands.voiceStart()).rejects.toEqual({
      code: 'permission-denied',
      message: 'Microphone access denied',
    })
  })

  it('voiceStart rejects with a parsed VoiceError when sessionId is missing or blank', async () => {
    for (const payload of [null, {}, { sessionId: '' }, { sessionId: '   ' }, { sessionId: 7 }]) {
      const { commands } = createCommands(() => payload)
      await expect(commands.voiceStart()).rejects.toEqual({
        code: 'engine-failed',
        message: 'Voice session id missing',
      })
    }
  })

  it('voiceStop invokes host_voice_stop with { sessionId } and returns the normalized transcript', async () => {
    const { invoke, commands } = createCommands(() => ({
      sessionId: 's-20',
      text: 'hello world',
      durationMs: 2_400,
      elapsedMs: 310,
    }))
    expect(await commands.voiceStop('s-20')).toEqual({
      sessionId: 's-20',
      text: 'hello world',
      durationMs: 2_400,
      elapsedMs: 310,
      capReached: false,
    })
    expect(invoke).toHaveBeenCalledWith('host_voice_stop', { sessionId: 's-20' })
  })

  it('voiceStop defaults missing or non-finite timings to 0 and falls back sessionId', async () => {
    const missing = createCommands(() => ({
      text: '',
      durationMs: Number.POSITIVE_INFINITY,
    }))
    expect(await missing.commands.voiceStop('s-req')).toEqual({
      sessionId: 's-req',
      text: '',
      durationMs: 0,
      elapsedMs: 0,
      capReached: false,
    })
    const nonFinite = createCommands(() => ({
      sessionId: '  ',
      text: 'ok',
      durationMs: Number.NaN,
      elapsedMs: 'fast',
    }))
    expect(await nonFinite.commands.voiceStop('s-req-2')).toEqual({
      sessionId: 's-req-2',
      text: 'ok',
      durationMs: 0,
      elapsedMs: 0,
      capReached: false,
    })
  })

  it('forwards capReached only on recording events and on voiceStop transcripts', async () => {
    const capped = createCommands(() => ({
      sessionId: 's-cap',
      status: 'recording',
      elapsedMs: 120_000,
      level: 0.1,
      capReached: true,
      error: null,
    }))
    expect(await capped.commands.voiceGetState()).toMatchObject({
      status: 'recording',
      capReached: true,
    })
    // A stray `capReached` outside `recording` is normalized away.
    const idleCapped = createCommands(() => ({
      sessionId: null,
      status: 'idle',
      capReached: true,
      error: null,
    }))
    expect(await idleCapped.commands.voiceGetState()).toMatchObject({
      status: 'idle',
      capReached: false,
    })

    const stop = createCommands(() => ({
      sessionId: 's-cap',
      text: '两分钟的内容',
      durationMs: 120_000,
      elapsedMs: 640,
      capReached: true,
    }))
    expect(await stop.commands.voiceStop('s-cap')).toEqual({
      sessionId: 's-cap',
      text: '两分钟的内容',
      durationMs: 120_000,
      elapsedMs: 640,
      capReached: true,
    })

    const { listen, listeners } = createListener()
    const handler = vi.fn<(event: VoiceStateEvent) => void>()
    await listenVoiceState(listen)(handler)
    listeners.get('host://voice-state')?.({
      payload: {
        sessionId: 's-cap',
        status: 'recording',
        elapsedMs: 120_000,
        level: 0,
        capReached: true,
        error: null,
      },
    })
    expect(handler).toHaveBeenLastCalledWith(expect.objectContaining({ capReached: true }))
  })

  it('voiceStop rejects with a parsed VoiceError on malformed payloads and invoke rejection', async () => {
    for (const payload of [null, {}, { text: 42 }, 'plain text']) {
      const { commands } = createCommands(() => payload)
      await expect(commands.voiceStop('s-1')).rejects.toEqual({
        code: 'engine-failed',
        message: 'Malformed voice transcript',
      })
    }
    const failing = createCommands(() =>
      Promise.reject({ code: 'no-input-device', message: 'No microphone found' })
    )
    await expect(failing.commands.voiceStop('s-1')).rejects.toEqual({
      code: 'no-input-device',
      message: 'No microphone found',
    })
  })

  it('voiceCancel invokes host_voice_cancel with { sessionId } and resolves to undefined', async () => {
    const { invoke, commands } = createCommands(() => ({ ignored: true }))
    await expect(commands.voiceCancel('s-30')).resolves.toBeUndefined()
    expect(invoke).toHaveBeenCalledWith('host_voice_cancel', { sessionId: 's-30' })
  })

  it('voiceCancel rejects with a parsed VoiceError when invoke rejects', async () => {
    const { commands } = createCommands(() =>
      Promise.reject({ code: 'busy', message: 'Session already stopping' })
    )
    await expect(commands.voiceCancel('s-30')).rejects.toEqual({
      code: 'busy',
      message: 'Session already stopping',
    })
  })
})

describe('listenVoiceState', () => {
  it('subscribes to host://voice-state and returns the unlisten handle', async () => {
    const { listen, mockListen, listeners } = createListener()
    const unlisten = await listenVoiceState(listen)(vi.fn())
    expect(mockListen).toHaveBeenCalledTimes(1)
    expect(mockListen.mock.calls[0]?.[0]).toBe('host://voice-state')
    expect(listeners.has('host://voice-state')).toBe(true)
    expect(typeof unlisten).toBe('function')
  })

  it('forwards a valid VoiceStateEvent and normalizes a non-null error through parseVoiceError', async () => {
    const { listen, listeners } = createListener()
    const handler = vi.fn<(event: VoiceStateEvent) => void>()
    await listenVoiceState(listen)(handler)
    const emit = listeners.get('host://voice-state')
    emit?.({
      payload: { sessionId: 's-40', status: 'recording', elapsedMs: 900, level: 0.25, error: null },
    })
    expect(handler).toHaveBeenCalledTimes(1)
    expect(handler).toHaveBeenLastCalledWith({
      sessionId: 's-40',
      status: 'recording',
      elapsedMs: 900,
      level: 0.25,
      partialText: '',
      capReached: false,
      error: null,
    })
    emit?.({
      payload: {
        sessionId: null,
        status: 'idle',
        elapsedMs: 0,
        level: 0,
        error: { code: 'model-missing', message: '' },
      },
    })
    expect(handler).toHaveBeenCalledTimes(2)
    expect(handler).toHaveBeenLastCalledWith({
      sessionId: null,
      status: 'idle',
      elapsedMs: 0,
      level: 0,
      partialText: '',
      capReached: false,
      error: { code: 'model-missing', message: 'model-missing' },
    })
    emit?.({
      payload: {
        sessionId: null,
        status: 'idle',
        elapsedMs: 0,
        level: 0,
        error: { code: 'mystery', message: 'engine crashed' },
      },
    })
    expect(handler).toHaveBeenCalledTimes(3)
    expect(handler).toHaveBeenLastCalledWith({
      sessionId: null,
      status: 'idle',
      elapsedMs: 0,
      level: 0,
      partialText: '',
      capReached: false,
      error: { code: 'engine-failed', message: 'engine crashed' },
    })
  })

  it('forwards partialText verbatim only while recording', async () => {
    const { listen, listeners } = createListener()
    const handler = vi.fn<(event: VoiceStateEvent) => void>()
    await listenVoiceState(listen)(handler)
    const emit = listeners.get('host://voice-state')
    for (const [status, partialText, expected] of PARTIAL_TEXT_CASES) {
      emit?.({ payload: partialPayload(status, partialText) })
      expect(handler.mock.lastCall?.[0]).toMatchObject({ status, partialText: expected })
    }
    expect(handler).toHaveBeenCalledTimes(PARTIAL_TEXT_CASES.length)
  })

  it('drops malformed payloads without calling the handler', async () => {
    const { listen, listeners } = createListener()
    const handler = vi.fn()
    await listenVoiceState(listen)(handler)
    const emit = listeners.get('host://voice-state')
    for (const payload of [
      null,
      undefined,
      'idle',
      42,
      {},
      { status: null },
      { status: 'paused' },
    ]) {
      emit?.({ payload })
    }
    expect(handler).not.toHaveBeenCalled()
  })
})
