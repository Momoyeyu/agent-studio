import { beforeEach, describe, expect, it, vi } from 'vitest'
import { hasOpenChatOverlay } from '../../src/renderer/src/components/chat/composer-action.ts'
import {
  createVoiceInputController,
  EMPTY_TRANSCRIPT_TOAST,
  formatVoiceElapsed,
  shouldCancelRecordingOnEscape,
  voiceErrorToast,
} from '../../src/renderer/src/components/chat/voice-input-controller.ts'
import type { VoiceErrorCode, VoiceStateEvent } from '../../src/shared/voice.ts'

interface FakeCaret {
  id: string
}

const idleState = (overrides: Partial<VoiceStateEvent> = {}): VoiceStateEvent => ({
  sessionId: null,
  status: 'idle',
  elapsedMs: 0,
  level: 0,
  partialText: '',
  error: null,
  ...overrides,
})

const flush = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

const createDeferred = <T>() => {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const createHarness = (options: { disabled?: boolean; caret?: FakeCaret | null } = {}) => {
  let listener: ((event: VoiceStateEvent) => void) | null = null
  const unsubscribe = vi.fn(() => {
    listener = null
  })
  const bridge = {
    voiceGetState: vi.fn(async () => idleState()),
    voiceStart: vi.fn(async () => ({ sessionId: 'vs-1' })),
    voiceStop: vi.fn(async (sessionId: string) => ({
      sessionId,
      text: '你好世界',
      durationMs: 1200,
      elapsedMs: 80,
    })),
    voiceCancel: vi.fn(async () => undefined),
    onVoiceState: vi.fn((cb: (event: VoiceStateEvent) => void) => {
      listener = cb
      return unsubscribe
    }),
  }
  const inserted: Array<{ text: string; caret: FakeCaret | null }> = []
  const partials: Array<{ text: string; caret: FakeCaret | null }> = []
  const order: string[] = []
  const toast = { info: vi.fn(), error: vi.fn() }
  const send = vi.fn()
  const caret = options.caret === undefined ? { id: 'caret-1' } : options.caret
  const controller = createVoiceInputController<FakeCaret>({
    bridge,
    isDisabled: () => Boolean(options.disabled),
    captureCaret: () => caret,
    insertTranscript: (text, saved) => {
      inserted.push({ text, caret: saved })
      order.push(`insert:${text}`)
    },
    setPartialText: (text, saved) => {
      partials.push({ text, caret: saved })
      order.push(text ? `partial:${text}` : 'clear')
    },
    toast,
  })
  return {
    bridge,
    controller,
    inserted,
    partials,
    order,
    toast,
    send,
    unsubscribe,
    caret,
    emit: (event: VoiceStateEvent) => listener?.(event),
  }
}

describe('voice input controller', () => {
  let h: ReturnType<typeof createHarness>

  beforeEach(() => {
    h = createHarness()
    h.controller.mount()
  })

  it('starts on first toggle, mirrors host elapsed/level, and inserts at the saved caret on stop', async () => {
    h.controller.toggle()
    expect(h.controller.getSnapshot().phase).toBe('starting')
    await flush()
    expect(h.bridge.voiceStart).toHaveBeenCalledTimes(1)
    expect(h.controller.getSnapshot().phase).toBe('recording')

    h.emit(idleState({ sessionId: 'vs-1', status: 'recording', elapsedMs: 7000, level: 0.6 }))
    expect(h.controller.getSnapshot()).toEqual({
      phase: 'recording',
      elapsedMs: 7000,
      level: 0.6,
      partialText: '',
    })

    h.controller.toggle()
    expect(h.controller.getSnapshot().phase).toBe('transcribing')
    await flush()
    expect(h.bridge.voiceStop).toHaveBeenCalledWith('vs-1')
    expect(h.inserted).toEqual([{ text: '你好世界', caret: h.caret }])
    expect(h.send).not.toHaveBeenCalled()
    expect(h.controller.getSnapshot().phase).toBe('idle')
  })

  it('cancel during recording calls voiceCancel, returns to idle, and inserts nothing', async () => {
    h.controller.toggle()
    await flush()
    h.controller.cancel()
    expect(h.bridge.voiceCancel).toHaveBeenCalledWith('vs-1')
    expect(h.controller.getSnapshot().phase).toBe('idle')
    expect(h.inserted).toEqual([])
    expect(h.send).not.toHaveBeenCalled()
  })

  it('cancel while voiceStart is in flight cancels the session as soon as an id arrives', async () => {
    const deferred = createDeferred<{ sessionId: string }>()
    h.bridge.voiceStart.mockReturnValueOnce(deferred.promise)
    h.controller.toggle()
    h.controller.cancel()
    expect(h.controller.getSnapshot().phase).toBe('idle')
    deferred.resolve({ sessionId: 'vs-late' })
    await flush()
    expect(h.bridge.voiceCancel).toHaveBeenCalledWith('vs-late')
    expect(h.controller.getSnapshot().phase).toBe('idle')
    expect(h.inserted).toEqual([])
  })

  it('guards double-click races so voiceStart is only invoked once before it resolves', async () => {
    const deferred = createDeferred<{ sessionId: string }>()
    h.bridge.voiceStart.mockReturnValueOnce(deferred.promise)
    h.controller.toggle()
    h.controller.toggle()
    h.controller.toggle()
    expect(h.bridge.voiceStart).toHaveBeenCalledTimes(1)
    deferred.resolve({ sessionId: 'vs-once' })
    await flush()
    expect(h.bridge.voiceStart).toHaveBeenCalledTimes(1)
    expect(h.controller.getSnapshot().phase).toBe('recording')
  })

  it('does not start when the composer gate is disabled', async () => {
    const gated = createHarness({ disabled: true })
    gated.controller.mount()
    gated.controller.toggle()
    await flush()
    expect(gated.bridge.voiceStart).not.toHaveBeenCalled()
    expect(gated.controller.getSnapshot().phase).toBe('idle')
  })

  it('treats an empty or whitespace transcript as silence and inserts nothing', async () => {
    h.bridge.voiceStop.mockResolvedValueOnce({
      sessionId: 'vs-1',
      text: '   \n ',
      durationMs: 900,
      elapsedMs: 40,
    })
    h.controller.toggle()
    await flush()
    h.controller.toggle()
    await flush()
    expect(h.inserted).toEqual([])
    expect(h.toast.info).toHaveBeenCalledWith(EMPTY_TRANSCRIPT_TOAST)
    expect(h.controller.getSnapshot().phase).toBe('idle')
  })

  it('maps every VoiceErrorCode rejection to its Chinese toast copy', async () => {
    const cases: Array<{ code: VoiceErrorCode; host: string; expected: string; info?: boolean }> = [
      {
        code: 'permission-denied',
        host: 'denied',
        expected: '麦克风权限未开启，请在系统设置中允许访问麦克风',
      },
      { code: 'no-input-device', host: 'none', expected: '未检测到可用的麦克风' },
      { code: 'model-missing', host: 'gone', expected: '语音模型缺失，请重新安装或更新应用' },
      { code: 'engine-failed', host: '', expected: '语音识别失败，请重试' },
      {
        code: 'engine-failed',
        host: '录音已达 120 秒上限，已自动停止',
        expected: '录音已达 120 秒上限，已自动停止',
      },
      { code: 'busy', host: 'busy', expected: '正在录音中', info: true },
    ]
    for (const item of cases) {
      const scoped = createHarness()
      scoped.controller.mount()
      scoped.bridge.voiceStart.mockRejectedValueOnce({ code: item.code, message: item.host })
      scoped.controller.toggle()
      await flush()
      const sink = item.info ? scoped.toast.info : scoped.toast.error
      expect(sink, `${item.code}:${item.host}`).toHaveBeenCalledWith(item.expected)
      expect(scoped.controller.getSnapshot().phase).toBe('idle')
      expect(scoped.inserted).toEqual([])
    }
  })

  it('normalizes a non-VoiceError rejection into the generic engine-failed toast', async () => {
    h.bridge.voiceStart.mockRejectedValueOnce(new Error('Voice input failed'))
    h.controller.toggle()
    await flush()
    expect(h.toast.error).toHaveBeenCalledWith('语音识别失败，请重试')
  })

  it('surfaces the host 120s safety cap idle event and resets to idle', async () => {
    h.controller.toggle()
    await flush()
    h.emit(
      idleState({
        status: 'idle',
        error: { code: 'engine-failed', message: '录音已达 120 秒上限，已自动停止' },
      })
    )
    expect(h.toast.error).toHaveBeenCalledWith('录音已达 120 秒上限，已自动停止')
    expect(h.controller.getSnapshot().phase).toBe('idle')
    expect(h.inserted).toEqual([])
  })

  it('dispose during recording unsubscribes and cancels the open session', async () => {
    h.controller.toggle()
    await flush()
    h.controller.dispose()
    expect(h.unsubscribe).toHaveBeenCalledTimes(1)
    expect(h.bridge.voiceCancel).toHaveBeenCalledWith('vs-1')
  })

  it('dispose while transcribing never inserts into the torn-down composer', async () => {
    const deferred = createDeferred<{
      sessionId: string
      text: string
      durationMs: number
      elapsedMs: number
    }>()
    h.bridge.voiceStop.mockReturnValueOnce(deferred.promise)
    h.controller.toggle()
    await flush()
    h.controller.toggle()
    h.controller.dispose()
    deferred.resolve({ sessionId: 'vs-1', text: '迟到文本', durationMs: 500, elapsedMs: 20 })
    await flush()
    expect(h.inserted).toEqual([])
  })

  it('hydrates an already-recording host session on mount with no saved caret', async () => {
    const scoped = createHarness({ caret: null })
    scoped.bridge.voiceGetState.mockResolvedValueOnce(
      idleState({ sessionId: 'vs-live', status: 'recording', elapsedMs: 3000, level: 0.2 })
    )
    scoped.controller.mount()
    await flush()
    expect(scoped.controller.getSnapshot()).toEqual({
      phase: 'recording',
      elapsedMs: 3000,
      level: 0.2,
      partialText: '',
    })
    scoped.controller.toggle()
    await flush()
    expect(scoped.inserted).toEqual([{ text: '你好世界', caret: null }])
  })
})

describe('voice input provisional partialText', () => {
  let h: ReturnType<typeof createHarness>

  const startRecording = async (target: ReturnType<typeof createHarness>) => {
    target.controller.toggle()
    await flush()
    expect(target.controller.getSnapshot().phase).toBe('recording')
  }

  const recording = (partialText: string, overrides: Partial<VoiceStateEvent> = {}) =>
    idleState({
      sessionId: 'vs-1',
      status: 'recording',
      elapsedMs: 500,
      level: 0.3,
      partialText,
      ...overrides,
    })

  beforeEach(() => {
    h = createHarness()
    h.controller.mount()
  })

  it('pushes partialText to snapshot and provisional span with the saved caret while recording', async () => {
    await startRecording(h)
    const listener = vi.fn()
    h.controller.subscribe(listener)

    h.emit(recording('你好'))
    expect(h.controller.getSnapshot().partialText).toBe('你好')
    expect(h.partials).toEqual([{ text: '你好', caret: h.caret }])
    expect(listener).toHaveBeenCalledTimes(1)

    // Identical partial on the next 10 Hz tick: no extra DOM write and no snapshot notification.
    h.emit(recording('你好', { elapsedMs: 500, level: 0.3 }))
    expect(h.partials).toHaveLength(1)
    expect(listener).toHaveBeenCalledTimes(1)

    // Same partial with a newer tick updates elapsed/level without touching the provisional span.
    h.emit(recording('你好', { elapsedMs: 600, level: 0.4 }))
    expect(h.partials).toHaveLength(1)
    expect(h.controller.getSnapshot().elapsedMs).toBe(600)

    h.emit(recording('你好世界', { elapsedMs: 700 }))
    expect(h.partials).toEqual([
      { text: '你好', caret: h.caret },
      { text: '你好世界', caret: h.caret },
    ])
    expect(h.send).not.toHaveBeenCalled()
  })

  it('keeps the provisional span visible through transcribing and finalizes before clearing', async () => {
    const deferred = createDeferred<{
      sessionId: string
      text: string
      durationMs: number
      elapsedMs: number
    }>()
    h.bridge.voiceStop.mockReturnValueOnce(deferred.promise)
    await startRecording(h)
    h.emit(recording('临时文本'))

    h.controller.toggle()
    expect(h.controller.getSnapshot()).toMatchObject({ phase: 'transcribing', partialText: '' })
    // Span stays on screen during the final decode: snapshot is already '' but no clear was sent.
    expect(h.partials).toEqual([{ text: '临时文本', caret: h.caret }])

    // Late recording ticks during transcribing cannot overwrite the held span.
    h.emit(recording('迟到片段', { elapsedMs: 900 }))
    expect(h.controller.getSnapshot().partialText).toBe('')
    expect(h.partials).toHaveLength(1)

    deferred.resolve({ sessionId: 'vs-1', text: '你好世界', durationMs: 1200, elapsedMs: 80 })
    await flush()
    expect(h.inserted).toEqual([{ text: '你好世界', caret: h.caret }])
    // Finalize runs before teardown so a live span is replaced in place; the trailing clear is a no-op.
    expect(h.order).toEqual(['partial:临时文本', 'insert:你好世界', 'clear'])
    expect(h.controller.getSnapshot()).toEqual({
      phase: 'idle',
      elapsedMs: 0,
      level: 0,
      partialText: '',
    })
  })

  it('keeps the span on host transcribing and clears it on host idle', async () => {
    await startRecording(h)
    h.emit(recording('片段'))
    h.emit(idleState({ sessionId: 'vs-1', status: 'transcribing', elapsedMs: 800 }))
    expect(h.controller.getSnapshot()).toMatchObject({ phase: 'transcribing', partialText: '' })
    expect(h.partials).toEqual([{ text: '片段', caret: h.caret }])

    h.emit(idleState({ sessionId: 'vs-1', status: 'idle' }))
    expect(h.controller.getSnapshot().phase).toBe('idle')
    expect(h.controller.getSnapshot().partialText).toBe('')
    expect(h.partials.at(-1)).toEqual({ text: '', caret: null })
    expect(h.partials).toHaveLength(2)
  })

  it('clears the span on empty final transcript and on voiceStop rejection during transcribing', async () => {
    const silent = createHarness()
    silent.bridge.voiceStop.mockResolvedValueOnce({
      sessionId: 'vs-1',
      text: '  ',
      durationMs: 400,
      elapsedMs: 10,
    })
    silent.controller.mount()
    await startRecording(silent)
    silent.emit(recording('没听清'))
    silent.controller.toggle()
    expect(silent.partials).toEqual([{ text: '没听清', caret: silent.caret }])
    await flush()
    expect(silent.toast.info).toHaveBeenCalledWith(EMPTY_TRANSCRIPT_TOAST)
    expect(silent.partials.at(-1)).toEqual({ text: '', caret: null })
    expect(silent.inserted).toEqual([])

    const failed = createHarness()
    failed.bridge.voiceStop.mockRejectedValueOnce({ code: 'engine-failed', message: '解码失败' })
    failed.controller.mount()
    await startRecording(failed)
    failed.emit(recording('出错前的片段'))
    failed.controller.toggle()
    expect(failed.partials).toEqual([{ text: '出错前的片段', caret: failed.caret }])
    await flush()
    expect(failed.toast.error).toHaveBeenCalledWith('解码失败')
    expect(failed.partials.at(-1)).toEqual({ text: '', caret: null })
    expect(failed.inserted).toEqual([])
  })

  it('clears the span on a host error arriving after snapshot.partialText is already empty', async () => {
    await startRecording(h)
    h.emit(recording('片段'))
    h.emit(idleState({ sessionId: 'vs-1', status: 'transcribing', elapsedMs: 800 }))
    expect(h.controller.getSnapshot().partialText).toBe('')
    expect(h.partials).toHaveLength(1)

    h.emit(
      idleState({
        sessionId: 'vs-1',
        status: 'idle',
        error: { code: 'engine-failed', message: '解码崩了' },
      })
    )
    expect(h.toast.error).toHaveBeenCalledWith('解码崩了')
    expect(h.partials.at(-1)).toEqual({ text: '', caret: null })
    expect(h.controller.getSnapshot().phase).toBe('idle')
  })

  it('clears the partial on host error, cancel, empty final transcript, and dispose', async () => {
    // Host error event.
    await startRecording(h)
    h.emit(recording('出错前'))
    h.emit(idleState({ status: 'idle', error: { code: 'engine-failed', message: '引擎崩了' } }))
    expect(h.toast.error).toHaveBeenCalledWith('引擎崩了')
    expect(h.controller.getSnapshot().partialText).toBe('')
    expect(h.partials.at(-1)).toEqual({ text: '', caret: null })

    // Cancel.
    const cancelled = createHarness()
    cancelled.controller.mount()
    await startRecording(cancelled)
    cancelled.emit(recording('取消前'))
    cancelled.controller.cancel()
    expect(cancelled.controller.getSnapshot().partialText).toBe('')
    expect(cancelled.partials.at(-1)).toEqual({ text: '', caret: null })
    expect(cancelled.inserted).toEqual([])

    // Empty final transcript keeps the existing silence toast and leaves no partial behind.
    const silent = createHarness()
    silent.controller.mount()
    silent.bridge.voiceStop.mockResolvedValueOnce({
      sessionId: 'vs-1',
      text: '  ',
      durationMs: 400,
      elapsedMs: 10,
    })
    await startRecording(silent)
    silent.emit(recording('没听清'))
    silent.controller.toggle()
    await flush()
    expect(silent.toast.info).toHaveBeenCalledWith(EMPTY_TRANSCRIPT_TOAST)
    expect(silent.partials.at(-1)).toEqual({ text: '', caret: null })
    expect(silent.inserted).toEqual([])

    // Dispose (node/view switch).
    const switched = createHarness()
    switched.controller.mount()
    await startRecording(switched)
    switched.emit(recording('切换前'))
    switched.controller.dispose()
    expect(switched.controller.getSnapshot()).toEqual({
      phase: 'idle',
      elapsedMs: 0,
      level: 0,
      partialText: '',
    })
    expect(switched.partials.at(-1)).toEqual({ text: '', caret: null })
    switched.emit(recording('切换后'))
    expect(switched.partials).toHaveLength(2)
  })

  it('ignores stale-session events once a session id is active', async () => {
    await startRecording(h)
    h.emit(recording('当前'))
    h.emit(recording('旧会话', { sessionId: 'vs-old', elapsedMs: 999 }))
    h.emit(idleState({ sessionId: 'vs-old', status: 'idle' }))
    h.emit(
      idleState({
        sessionId: 'vs-old',
        status: 'idle',
        error: { code: 'engine-failed', message: '旧错误' },
      })
    )
    expect(h.controller.getSnapshot()).toMatchObject({
      phase: 'recording',
      elapsedMs: 500,
      partialText: '当前',
    })
    expect(h.partials).toEqual([{ text: '当前', caret: h.caret }])
    expect(h.toast.error).not.toHaveBeenCalled()
  })

  it('hydrates an in-progress host partial on mount with no saved caret', async () => {
    const scoped = createHarness({ caret: null })
    scoped.bridge.voiceGetState.mockResolvedValueOnce(
      idleState({
        sessionId: 'vs-live',
        status: 'recording',
        elapsedMs: 1500,
        level: 0.2,
        partialText: '恢复片段',
      })
    )
    scoped.controller.mount()
    await flush()
    expect(scoped.controller.getSnapshot()).toMatchObject({
      phase: 'recording',
      partialText: '恢复片段',
    })
    expect(scoped.partials).toEqual([{ text: '恢复片段', caret: null }])
  })
})

describe('voice input helpers', () => {
  it('formats elapsed milliseconds as compact m:ss', () => {
    expect(formatVoiceElapsed(0)).toBe('0:00')
    expect(formatVoiceElapsed(7_400)).toBe('0:07')
    expect(formatVoiceElapsed(65_000)).toBe('1:05')
    expect(formatVoiceElapsed(-500)).toBe('0:00')
  })

  it('maps every VoiceErrorCode in voiceErrorToast', () => {
    expect(voiceErrorToast({ code: 'permission-denied', message: 'x' })).toEqual({
      variant: 'error',
      message: '麦克风权限未开启，请在系统设置中允许访问麦克风',
    })
    expect(voiceErrorToast({ code: 'no-input-device', message: 'x' }).message).toBe(
      '未检测到可用的麦克风'
    )
    expect(voiceErrorToast({ code: 'model-missing', message: 'x' }).message).toBe(
      '语音模型缺失，请重新安装或更新应用'
    )
    expect(voiceErrorToast({ code: 'engine-failed', message: 'engine-failed' }).message).toBe(
      '语音识别失败，请重试'
    )
    expect(voiceErrorToast({ code: 'busy', message: 'x' })).toEqual({
      variant: 'info',
      message: '正在录音中',
    })
  })

  it('lets the @ mention popup keep Escape and ignores IME/defaultPrevented/non-recording', () => {
    const mentionOpen = hasOpenChatOverlay({
      querySelector: (selector) =>
        selector.includes('[data-testid="chat-mention-popup"]') ? {} : null,
    })
    expect(mentionOpen).toBe(true)
    expect(
      shouldCancelRecordingOnEscape({ key: 'Escape' }, { phase: 'recording', overlayOpen: true })
    ).toBe(false)
    expect(
      shouldCancelRecordingOnEscape({ key: 'Escape' }, { phase: 'recording', overlayOpen: false })
    ).toBe(true)
    expect(
      shouldCancelRecordingOnEscape({ key: 'Escape' }, { phase: 'starting', overlayOpen: false })
    ).toBe(true)
    expect(
      shouldCancelRecordingOnEscape({ key: 'Escape' }, { phase: 'idle', overlayOpen: false })
    ).toBe(false)
    expect(
      shouldCancelRecordingOnEscape(
        { key: 'Escape', isComposing: true },
        { phase: 'recording', overlayOpen: false }
      )
    ).toBe(false)
    expect(
      shouldCancelRecordingOnEscape(
        { key: 'Escape', defaultPrevented: true },
        { phase: 'recording', overlayOpen: false }
      )
    ).toBe(false)
    expect(
      shouldCancelRecordingOnEscape({ key: 'Enter' }, { phase: 'recording', overlayOpen: false })
    ).toBe(false)
  })
})
