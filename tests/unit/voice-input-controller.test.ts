import { beforeEach, describe, expect, it, vi } from 'vitest'
import { hasOpenChatOverlay } from '../../src/renderer/src/components/chat/composer-action.ts'
import {
  createVoiceInputController,
  EMPTY_TRANSCRIPT_TOAST,
  formatVoiceElapsed,
  shouldCancelRecordingOnEscape,
  shouldSkipPolishOnEscape,
  type VoiceInputPhase,
  voiceErrorToast,
} from '../../src/renderer/src/components/chat/voice-input-controller.ts'
import type {
  VoicePolishOutcome,
  VoicePolishRunnerDeps,
} from '../../src/renderer/src/components/chat/voice-polish-runner.ts'
import type { VoiceErrorCode, VoiceStateEvent, VoiceTranscript } from '../../src/shared/voice.ts'
import type { VoicePolishResult } from '../../src/shared/voice-polish.ts'
import {
  createHostOrderedVoiceBridge,
  type HostOrderedVoiceOptions,
  idleVoiceState as idleState,
} from './helpers/voice-bridge-fake.ts'

interface FakeCaret {
  id: string
}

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

const createHarness = (
  options: {
    disabled?: boolean
    caret?: FakeCaret | null
    polish?: VoicePolishRunnerDeps
    voice?: HostOrderedVoiceOptions
    withOutcomeLog?: boolean
  } = {}
) => {
  const { bridge, emit, unsubscribe } = createHostOrderedVoiceBridge(options.voice)
  const outcomes: VoicePolishOutcome[] = []
  const inserted: Array<{ text: string; caret: FakeCaret | null }> = []
  const partials: Array<{ text: string; caret: FakeCaret | null }> = []
  const order: string[] = []
  const toast = { info: vi.fn(), error: vi.fn() }
  const send = vi.fn()
  const caret = options.caret === undefined ? { id: 'caret-1' } : options.caret
  const phases: VoiceInputPhase[] = []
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
    ...(options.polish ? { polish: options.polish } : {}),
    ...(options.withOutcomeLog ? { onPolishOutcome: (o) => outcomes.push(o) } : {}),
  })
  controller.subscribe(() => {
    const { phase } = controller.getSnapshot()
    if (phases.at(-1) !== phase) phases.push(phase)
  })
  return {
    bridge,
    controller,
    inserted,
    partials,
    phases,
    order,
    toast,
    send,
    outcomes,
    unsubscribe,
    caret,
    emit,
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
        host: '麦克风被其他应用占用',
        expected: '麦克风被其他应用占用',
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

  it('surfaces a host engine-failed idle event and resets to idle', async () => {
    h.controller.toggle()
    await flush()
    h.emit(
      idleState({
        status: 'idle',
        error: { code: 'engine-failed', message: '麦克风被其他应用占用' },
      })
    )
    expect(h.toast.error).toHaveBeenCalledWith('麦克风被其他应用占用')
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
    const deferred = createDeferred<VoiceTranscript>()
    h.bridge.voiceStop.mockReturnValueOnce(deferred.promise)
    h.controller.toggle()
    await flush()
    h.controller.toggle()
    h.controller.dispose()
    deferred.resolve({
      sessionId: 'vs-1',
      text: '迟到文本',
      durationMs: 500,
      elapsedMs: 20,
    })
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

    h.emit(recording('你好', { elapsedMs: 500, level: 0.3 }))
    expect(h.partials).toHaveLength(1)
    expect(listener).toHaveBeenCalledTimes(1)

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
    const deferred = createDeferred<VoiceTranscript>()
    h.bridge.voiceStop.mockReturnValueOnce(deferred.promise)
    await startRecording(h)
    h.emit(recording('临时文本'))

    h.controller.toggle()
    expect(h.controller.getSnapshot()).toMatchObject({ phase: 'transcribing', partialText: '' })
    expect(h.partials).toEqual([{ text: '临时文本', caret: h.caret }])

    h.emit(recording('迟到片段', { elapsedMs: 900 }))
    expect(h.controller.getSnapshot().partialText).toBe('')
    expect(h.partials).toHaveLength(1)

    deferred.resolve({
      sessionId: 'vs-1',
      text: '你好世界',
      durationMs: 1200,
      elapsedMs: 80,
    })
    await flush()
    expect(h.inserted).toEqual([{ text: '你好世界', caret: h.caret }])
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
    await startRecording(h)
    h.emit(recording('出错前'))
    h.emit(idleState({ status: 'idle', error: { code: 'engine-failed', message: '引擎崩了' } }))
    expect(h.toast.error).toHaveBeenCalledWith('引擎崩了')
    expect(h.controller.getSnapshot().partialText).toBe('')
    expect(h.partials.at(-1)).toEqual({ text: '', caret: null })

    const cancelled = createHarness()
    cancelled.controller.mount()
    await startRecording(cancelled)
    cancelled.emit(recording('取消前'))
    cancelled.controller.cancel()
    expect(cancelled.controller.getSnapshot().partialText).toBe('')
    expect(cancelled.partials.at(-1)).toEqual({ text: '', caret: null })
    expect(cancelled.inserted).toEqual([])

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
  it('formats elapsed milliseconds as unbounded m:ss past two minutes and past an hour', () => {
    expect(formatVoiceElapsed(0)).toBe('0:00')
    expect(formatVoiceElapsed(7_400)).toBe('0:07')
    expect(formatVoiceElapsed(65_000)).toBe('1:05')
    expect(formatVoiceElapsed(120_000)).toBe('2:00')
    expect(formatVoiceElapsed(185_900)).toBe('3:05')
    expect(formatVoiceElapsed(3_599_999)).toBe('59:59')
    expect(formatVoiceElapsed(3_600_000)).toBe('60:00')
    expect(formatVoiceElapsed(7_259_000)).toBe('120:59')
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

describe('shouldSkipPolishOnEscape', () => {
  const phases: VoiceInputPhase[] = ['idle', 'starting', 'recording', 'transcribing', 'polishing']

  it('is true only for unmodified Escape while polishing with no overlay open', () => {
    for (const phase of phases) {
      for (const overlayOpen of [false, true]) {
        expect(shouldSkipPolishOnEscape({ key: 'Escape' }, { phase, overlayOpen })).toBe(
          phase === 'polishing' && !overlayOpen
        )
      }
    }
    expect(
      shouldSkipPolishOnEscape(
        { key: 'Escape', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false },
        { phase: 'polishing', overlayOpen: false }
      )
    ).toBe(true)
  })

  it.each([
    ['shiftKey', { key: 'Escape', shiftKey: true }],
    ['ctrlKey', { key: 'Escape', ctrlKey: true }],
    ['metaKey', { key: 'Escape', metaKey: true }],
    ['altKey', { key: 'Escape', altKey: true }],
    ['IME composing', { key: 'Escape', isComposing: true }],
    ['IME keyCode 229', { key: 'Escape', keyCode: 229 }],
    ['IME Process key', { key: 'Process' }],
    ['already handled', { key: 'Escape', defaultPrevented: true }],
    ['non-Escape key', { key: 'Enter' }],
  ])('returns false for %s', (_label, event) => {
    expect(shouldSkipPolishOnEscape(event, { phase: 'polishing', overlayOpen: false })).toBe(false)
  })
})

describe('voice polish integration', () => {
  const polished = (text: string, requestId = 'req-1'): VoicePolishResult => ({
    request_id: requestId,
    text,
    polished: true,
    reason: null,
    elapsed_ms: 90,
  })

  const createPolishDeps = (overrides: Partial<VoicePolishRunnerDeps> = {}) => ({
    isPolishActive: vi.fn(async () => true),
    polish: vi.fn(async () => polished('润色后的文本。')),
    cancelPolish: vi.fn(async () => undefined),
    createRequestId: () => 'req-1',
    ...overrides,
  })

  const flushPolish = async () => {
    for (let tick = 0; tick < 10; tick += 1) await Promise.resolve()
  }

  const startAndStop = async (h: ReturnType<typeof createHarness>, partial = '临时') => {
    h.controller.toggle()
    await flush()
    h.emit(
      idleState({
        sessionId: 'vs-1',
        status: 'recording',
        elapsedMs: 900,
        level: 0.5,
        partialText: partial,
      })
    )
    h.controller.toggle()
    expect(h.controller.getSnapshot().phase).toBe('transcribing')
  }

  const reachPolishing = async (h: ReturnType<typeof createHarness>) => {
    await startAndStop(h)
    await flush()
    expect(h.controller.getSnapshot().phase).toBe('polishing')
  }

  it('orders recording → transcribing → polishing → idle, holds the span, and inserts polished text once', async () => {
    const pending = createDeferred<VoicePolishResult>()
    const polish = createPolishDeps({ polish: vi.fn(() => pending.promise) })
    const h = createHarness({ polish })
    h.controller.mount()
    await reachPolishing(h)

    expect(h.controller.getSnapshot()).toEqual({
      phase: 'polishing',
      elapsedMs: 900,
      level: 0,
      partialText: '',
    })
    expect(h.order).toEqual(['partial:临时'])
    expect(h.inserted).toEqual([])

    pending.resolve(polished('润色后的文本。'))
    await flushPolish()
    expect(h.phases).toEqual(['starting', 'recording', 'transcribing', 'polishing', 'idle'])
    expect(h.order).toEqual(['partial:临时', 'insert:润色后的文本。', 'clear'])
    expect(h.inserted).toEqual([{ text: '润色后的文本。', caret: h.caret }])
    expect(polish.polish).toHaveBeenCalledWith(
      { request_id: 'req-1', text: '你好世界' },
      expect.any(AbortSignal)
    )
    expect(polish.cancelPolish).not.toHaveBeenCalled()
    expect(h.toast.info).not.toHaveBeenCalled()
    expect(h.toast.error).not.toHaveBeenCalled()
    expect(h.send).not.toHaveBeenCalled()
  })

  it('commits raw ASR without flashing polishing when polish is inactive (#25 flash fix)', async () => {
    const polish = createPolishDeps({ isPolishActive: vi.fn(async () => false) })
    const h = createHarness({ polish, withOutcomeLog: true })
    h.controller.mount()
    await startAndStop(h)
    await flushPolish()
    expect(h.inserted).toEqual([{ text: '你好世界', caret: h.caret }])
    expect(polish.polish).not.toHaveBeenCalled()
    expect(polish.cancelPolish).not.toHaveBeenCalled()
    expect(h.phases).toEqual(['starting', 'recording', 'transcribing', 'idle'])
    expect(h.outcomes).toEqual([
      { text: '你好世界', raw: '你好世界', polished: false, reason: 'inactive', elapsedMs: 0 },
    ])
    expect(h.controller.getSnapshot().phase).toBe('idle')
  })

  it('stays in transcribing while activation resolves and enters polishing only when polish starts (#25)', async () => {
    const active = createDeferred<boolean>()
    const pending = createDeferred<VoicePolishResult>()
    const polish = createPolishDeps({
      isPolishActive: vi.fn(() => active.promise),
      polish: vi.fn(() => pending.promise),
    })
    const h = createHarness({ polish, withOutcomeLog: true })
    h.controller.mount()
    await startAndStop(h)
    await flushPolish()
    expect(h.controller.getSnapshot().phase).toBe('transcribing')
    expect(h.phases).not.toContain('polishing')

    active.resolve(true)
    await flushPolish()
    expect(h.controller.getSnapshot().phase).toBe('polishing')
    pending.resolve({
      request_id: 'req-1',
      text: '你好世界',
      polished: false,
      reason: 'timeout',
      elapsed_ms: 5000,
    })
    await flushPolish()
    expect(h.inserted).toEqual([{ text: '你好世界', caret: h.caret }])
    expect(h.outcomes.at(-1)).toEqual({
      text: '你好世界',
      raw: '你好世界',
      polished: false,
      reason: 'timeout',
      elapsedMs: 5000,
    })
  })

  it('propagates fallback reasons (auth/timeout/truncated/guard_rejected) + elapsedMs and marks user skips (#25)', async () => {
    const cases: Array<{
      reason: 'unauthorized' | 'truncated' | 'guard_rejected'
      elapsed: number
    }> = [
      { reason: 'unauthorized', elapsed: 210 },
      { reason: 'truncated', elapsed: 640 },
      { reason: 'guard_rejected', elapsed: 410 },
    ]
    for (const tc of cases) {
      const polish = createPolishDeps({
        polish: vi.fn(async () => ({
          request_id: 'req-1',
          text: '你好世界',
          polished: false,
          reason: tc.reason,
          elapsed_ms: tc.elapsed,
        })),
      })
      const h = createHarness({ polish, withOutcomeLog: true })
      h.controller.mount()
      await startAndStop(h)
      await flushPolish()
      expect(h.outcomes.at(-1)).toMatchObject({
        polished: false,
        reason: tc.reason,
        elapsedMs: tc.elapsed,
      })
    }

    const hung = createDeferred<VoicePolishResult>()
    const polish = createPolishDeps({ polish: vi.fn(() => hung.promise) })
    const h = createHarness({ polish, withOutcomeLog: true })
    h.controller.mount()
    await reachPolishing(h)
    // Shortcut parity (#25): toggle() during polishing skips polish (same path as Skip/Esc).
    h.controller.toggle()
    await flushPolish()
    expect(polish.cancelPolish).toHaveBeenCalledTimes(1)
    expect(h.outcomes.at(-1)).toMatchObject({ polished: false, reason: 'skipped' })
    expect(h.inserted).toEqual([{ text: '你好世界', caret: h.caret }])
  })

  it('never emits polish outcomes after dispose (unmounted/stale) and keeps toggle() inert during transcribing (#25)', async () => {
    const pending = createDeferred<VoicePolishResult>()
    const polish = createPolishDeps({ polish: vi.fn(() => pending.promise) })
    const disposed = createHarness({ polish, withOutcomeLog: true })
    disposed.controller.mount()
    await reachPolishing(disposed)
    disposed.controller.dispose()
    pending.resolve(polished('迟到'))
    await flushPolish()
    expect(disposed.outcomes).toEqual([])

    const stop = createDeferred<VoiceTranscript>()
    const slow = createHarness({ polish: createPolishDeps(), withOutcomeLog: true })
    slow.bridge.voiceStop.mockReturnValueOnce(stop.promise)
    slow.controller.mount()
    slow.controller.toggle()
    await flush()
    slow.controller.toggle()
    slow.controller.toggle()
    slow.controller.toggle()
    expect(slow.controller.getSnapshot().phase).toBe('transcribing')
    expect(slow.bridge.voiceStart).toHaveBeenCalledTimes(1)
    expect(slow.bridge.voiceStop).toHaveBeenCalledTimes(1)
    expect(slow.bridge.voiceCancel).not.toHaveBeenCalled()
    stop.resolve({ sessionId: 'vs-1', text: '你好世界', durationMs: 900, elapsedMs: 60 })
    await flushPolish()
    expect(slow.inserted).toHaveLength(1)
  })

  it('commits raw ASR once with no toast when isPolishActive rejects', async () => {
    const polish = createPolishDeps({
      isPolishActive: vi.fn(async () => {
        throw new Error('settings unavailable')
      }),
    })
    const h = createHarness({ polish })
    h.controller.mount()
    await startAndStop(h)
    await flushPolish()
    expect(h.inserted).toEqual([{ text: '你好世界', caret: h.caret }])
    expect(polish.polish).not.toHaveBeenCalled()
    expect(polish.cancelPolish).not.toHaveBeenCalled()
    expect(h.toast.info).not.toHaveBeenCalled()
    expect(h.toast.error).not.toHaveBeenCalled()
    expect(h.controller.getSnapshot().phase).toBe('idle')
  })

  it.each([
    [
      'rejects',
      () =>
        vi.fn(async () => {
          throw new Error('provider down')
        }),
    ],
    ['returns empty text', () => vi.fn(async () => polished(''))],
  ])('silently commits raw ASR with no toast when polish %s', async (_label, makePolish) => {
    const polish = createPolishDeps({ polish: makePolish() })
    const h = createHarness({ polish })
    h.controller.mount()
    await startAndStop(h)
    await flushPolish()
    expect(h.inserted).toEqual([{ text: '你好世界', caret: h.caret }])
    expect(h.toast.info).not.toHaveBeenCalled()
    expect(h.toast.error).not.toHaveBeenCalled()
  })

  it('never invokes polish for an empty final transcript', async () => {
    const polish = createPolishDeps()
    const h = createHarness({ polish })
    h.bridge.voiceStop.mockResolvedValueOnce({
      sessionId: 'vs-1',
      text: '   ',
      durationMs: 900,
      elapsedMs: 60,
    })
    h.controller.mount()
    h.controller.toggle()
    await flush()
    h.controller.toggle()
    await flush()
    expect(polish.isPolishActive).not.toHaveBeenCalled()
    expect(polish.polish).not.toHaveBeenCalled()
    expect(h.inserted).toEqual([])
    expect(h.toast.info).toHaveBeenCalledWith(EMPTY_TRANSCRIPT_TOAST)
  })

  it('skipPolish() during polishing cancels once and commits raw text exactly once', async () => {
    const hung = createDeferred<VoicePolishResult>()
    const polish = createPolishDeps({ polish: vi.fn(() => hung.promise) })
    const h = createHarness({ polish })
    h.controller.mount()
    await reachPolishing(h)

    h.controller.skipPolish()
    h.controller.skipPolish()
    await flushPolish()
    expect(polish.cancelPolish).toHaveBeenCalledTimes(1)
    expect(polish.cancelPolish).toHaveBeenCalledWith('req-1')
    expect(h.inserted).toEqual([{ text: '你好世界', caret: h.caret }])
    expect(h.controller.getSnapshot().phase).toBe('idle')

    hung.resolve(polished('迟到'))
    h.controller.skipPolish()
    await flushPolish()
    expect(h.inserted).toHaveLength(1)
  })

  it('skipPolish() while idle or recording is a no-op', async () => {
    const polish = createPolishDeps()
    const h = createHarness({ polish })
    h.controller.mount()
    h.controller.skipPolish()
    h.controller.toggle()
    await flush()
    h.controller.skipPolish()
    expect(h.controller.getSnapshot().phase).toBe('recording')
    expect(polish.cancelPolish).not.toHaveBeenCalled()
    expect(h.inserted).toEqual([])
  })

  it('dispose() during polishing cancels the request and never inserts', async () => {
    const pending = createDeferred<VoicePolishResult>()
    const polish = createPolishDeps({ polish: vi.fn(() => pending.promise) })
    const h = createHarness({ polish })
    h.controller.mount()
    await reachPolishing(h)

    h.controller.dispose()
    expect(polish.cancelPolish).toHaveBeenCalledTimes(1)
    expect(h.controller.getSnapshot().phase).toBe('idle')
    pending.resolve(polished('迟到'))
    await flushPolish()
    expect(h.inserted).toEqual([])
  })

  it('a late polish resolution from a superseded session never inserts or mutates the new session', async () => {
    const stale = createDeferred<VoicePolishResult>()
    const polish = createPolishDeps({ polish: vi.fn(() => stale.promise) })
    const h = createHarness({ polish })
    h.controller.mount()
    await reachPolishing(h)

    h.controller.dispose()
    h.controller.mount()
    h.controller.toggle()
    await flush()
    h.emit(
      idleState({
        sessionId: 'vs-2',
        status: 'recording',
        elapsedMs: 300,
        level: 0.2,
        partialText: '新会话',
      })
    )

    stale.resolve(polished('旧会话润色'))
    await flushPolish()
    expect(h.inserted).toEqual([])
    expect(h.controller.getSnapshot()).toMatchObject({
      phase: 'recording',
      elapsedMs: 300,
      partialText: '新会话',
    })
  })

  it('a late voiceStop settle from a superseded session never polishes, inserts, or toasts', async () => {
    const lateStop = createDeferred<VoiceTranscript>()
    const polish = createPolishDeps()
    const h = createHarness({ polish })
    h.bridge.voiceStop.mockReturnValueOnce(lateStop.promise)
    h.controller.mount()
    await startAndStop(h)

    h.controller.dispose()
    h.controller.mount()
    h.controller.toggle()
    await flush()
    h.emit(
      idleState({
        sessionId: 'vs-2',
        status: 'recording',
        elapsedMs: 300,
        level: 0.2,
        partialText: '新会话',
      })
    )

    lateStop.resolve({
      sessionId: 'vs-1',
      text: '旧会话原文',
      durationMs: 900,
      elapsedMs: 60,
    })
    await flushPolish()
    expect(polish.isPolishActive).not.toHaveBeenCalled()
    expect(polish.polish).not.toHaveBeenCalled()
    expect(h.inserted).toEqual([])
    expect(h.toast.info).not.toHaveBeenCalled()
    expect(h.toast.error).not.toHaveBeenCalled()
    expect(h.controller.getSnapshot()).toMatchObject({
      phase: 'recording',
      elapsedMs: 300,
      partialText: '新会话',
    })
  })

  it('a late voiceStop rejection from a superseded session shows no toast in the new session', async () => {
    const lateStop = createDeferred<VoiceTranscript>()
    const h = createHarness()
    h.bridge.voiceStop.mockReturnValueOnce(lateStop.promise)
    h.controller.mount()
    await startAndStop(h)

    h.controller.dispose()
    h.controller.mount()
    lateStop.reject(new Error('engine gone'))
    await flushPolish()
    expect(h.inserted).toEqual([])
    expect(h.toast.error).not.toHaveBeenCalled()
    expect(h.controller.getSnapshot().phase).toBe('idle')
  })

  it('omitting deps.polish skips the polishing phase entirely', async () => {
    const h = createHarness()
    h.controller.mount()
    h.controller.toggle()
    await flush()
    h.controller.toggle()
    await flush()
    expect(h.phases).toEqual(['starting', 'recording', 'transcribing', 'idle'])
    expect(h.inserted).toEqual([{ text: '你好世界', caret: h.caret }])
  })

  it('stale host events / cancel() during polishing stay inert (toggle() skips — covered above)', async () => {
    const pending = createDeferred<VoicePolishResult>()
    const polish = createPolishDeps({ polish: vi.fn(() => pending.promise) })
    const h = createHarness({ polish })
    h.controller.mount()
    await reachPolishing(h)

    h.emit(idleState({ sessionId: 'vs-other', status: 'idle' }))
    h.emit(idleState({ sessionId: 'vs-1', status: 'idle' }))
    h.controller.cancel()
    await flushPolish()
    expect(h.bridge.voiceStart).toHaveBeenCalledTimes(1)
    expect(h.bridge.voiceCancel).not.toHaveBeenCalled()
    expect(h.controller.getSnapshot().phase).toBe('polishing')
    expect(h.order).toEqual(['partial:临时'])

    pending.resolve(polished('最终'))
    await flushPolish()
    expect(h.inserted).toEqual([{ text: '最终', caret: h.caret }])
  })

  describe('discard (user deleted the provisional span)', () => {
    it('is a no-op while idle', () => {
      const h = createHarness()
      h.controller.mount()
      h.controller.discard()
      expect(h.controller.getSnapshot().phase).toBe('idle')
      expect(h.bridge.voiceCancel).not.toHaveBeenCalled()
      expect(h.order).toEqual([])
    })

    it('releases a live mic and clears the span when discarded while recording', async () => {
      const h = createHarness()
      h.controller.mount()
      h.controller.toggle()
      await flush()
      h.emit(idleState({ sessionId: 'vs-1', status: 'recording', partialText: '临时' }))

      h.controller.discard()
      expect(h.controller.getSnapshot().phase).toBe('idle')
      expect(h.bridge.voiceCancel).toHaveBeenCalledWith('vs-1')
      expect(h.order).toEqual(['partial:临时', 'clear'])
      expect(h.inserted).toEqual([])
    })

    it('drops an in-flight voiceStop transcript without re-cancelling the ended host session', async () => {
      const lateStop = createDeferred<VoiceTranscript>()
      const h = createHarness()
      h.bridge.voiceStop.mockReturnValueOnce(lateStop.promise)
      h.controller.mount()
      await startAndStop(h)
      h.bridge.voiceCancel.mockClear()

      h.controller.discard()
      expect(h.controller.getSnapshot().phase).toBe('idle')
      expect(h.bridge.voiceCancel).not.toHaveBeenCalled()

      lateStop.resolve({
        sessionId: 'vs-1',
        text: '不该插入',
        durationMs: 900,
        elapsedMs: 40,
      })
      await flushPolish()
      expect(h.inserted).toEqual([])
      expect(h.toast.info).not.toHaveBeenCalled()
      expect(h.toast.error).not.toHaveBeenCalled()
      expect(h.controller.getSnapshot().phase).toBe('idle')
    })

    it('aborts an in-flight polish and drops its result', async () => {
      const pending = createDeferred<VoicePolishResult>()
      const polish = createPolishDeps({ polish: vi.fn(() => pending.promise) })
      const h = createHarness({ polish })
      h.controller.mount()
      await reachPolishing(h)

      h.controller.discard()
      expect(h.controller.getSnapshot().phase).toBe('idle')
      expect(polish.cancelPolish).toHaveBeenCalledWith('req-1')

      pending.resolve(polished('不该插入'))
      await flushPolish()
      expect(h.inserted).toEqual([])
      expect(h.controller.getSnapshot().phase).toBe('idle')
    })
  })
})

describe('long continuous dictation', () => {
  const tick = (sessionId: string, elapsedMs: number): VoiceStateEvent =>
    idleState({ sessionId, status: 'recording', elapsedMs, level: 0.2 })

  it('keeps recording past two minutes until the user stops, then inserts once with no notice', async () => {
    const h = createHarness({ voice: { transcript: '三分钟的内容', durationMs: 185_000 } })
    h.controller.mount()
    h.controller.toggle()
    await flush()

    for (const elapsedMs of [120_000, 125_000, 3_600_000, 3_725_000]) {
      h.emit(tick('vs-1', elapsedMs))
    }
    expect(h.bridge.voiceStop).not.toHaveBeenCalled()
    expect(h.controller.getSnapshot()).toMatchObject({ phase: 'recording', elapsedMs: 3_725_000 })

    h.controller.toggle()
    await flush()
    expect(h.bridge.voiceStop).toHaveBeenCalledTimes(1)
    expect(h.bridge.voiceStop).toHaveBeenCalledWith('vs-1')
    expect(h.inserted).toEqual([{ text: '三分钟的内容', caret: h.caret }])
    expect(h.toast.info).not.toHaveBeenCalled()
    expect(h.toast.error).not.toHaveBeenCalled()
    expect(h.controller.getSnapshot().phase).toBe('idle')
  })

  it('ignores recording events for another sessionId and keeps other nodes idle', async () => {
    const { bridge, emit } = createHostOrderedVoiceBridge({ transcript: 'A 的长录音' })
    const insertedA: string[] = []
    const insertedB: string[] = []
    const toastA = { info: vi.fn(), error: vi.fn() }
    const toastB = { info: vi.fn(), error: vi.fn() }
    const makeNode = (inserted: string[], toast: typeof toastA) =>
      createVoiceInputController<null>({
        bridge,
        isDisabled: () => false,
        captureCaret: () => null,
        insertTranscript: (text) => inserted.push(text),
        setPartialText: () => undefined,
        toast,
      })
    const nodeA = makeNode(insertedA, toastA)
    const nodeB = makeNode(insertedB, toastB)
    nodeA.mount()
    nodeB.mount()
    nodeA.toggle()
    await flush()
    expect(nodeA.getSnapshot().phase).toBe('recording')
    expect(nodeB.getSnapshot().phase).toBe('idle')

    emit(tick('vs-other', 150_000))
    expect(nodeA.getSnapshot().elapsedMs).toBe(0)
    expect(nodeB.getSnapshot().phase).toBe('idle')

    emit(tick('vs-1', 150_000))
    expect(nodeA.getSnapshot()).toMatchObject({ phase: 'recording', elapsedMs: 150_000 })
    expect(nodeB.getSnapshot().phase).toBe('idle')

    nodeA.toggle()
    await flush()
    expect(bridge.voiceStop).toHaveBeenCalledTimes(1)
    expect(bridge.voiceStop).toHaveBeenCalledWith('vs-1')
    expect(insertedA).toEqual(['A 的长录音'])
    expect(insertedB).toEqual([])
    expect(toastA.info).not.toHaveBeenCalled()
    expect(toastB.info).not.toHaveBeenCalled()
    expect(toastB.error).not.toHaveBeenCalled()
    expect(nodeB.getSnapshot().phase).toBe('idle')
  })
})
