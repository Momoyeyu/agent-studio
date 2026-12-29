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
  const toast = { info: vi.fn(), error: vi.fn() }
  const send = vi.fn()
  const caret = options.caret === undefined ? { id: 'caret-1' } : options.caret
  const controller = createVoiceInputController<FakeCaret>({
    bridge,
    isDisabled: () => Boolean(options.disabled),
    captureCaret: () => caret,
    insertTranscript: (text, saved) => inserted.push({ text, caret: saved }),
    toast,
  })
  return {
    bridge,
    controller,
    inserted,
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
    expect(h.controller.getSnapshot()).toEqual({ phase: 'recording', elapsedMs: 7000, level: 0.6 })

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
    })
    scoped.controller.toggle()
    await flush()
    expect(scoped.inserted).toEqual([{ text: '你好世界', caret: null }])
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
