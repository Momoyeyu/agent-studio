import { describe, expect, it, vi } from 'vitest'
import {
  createVoiceInputController,
  EMPTY_TRANSCRIPT_TOAST,
} from '../../src/renderer/src/components/chat/voice-input-controller.ts'
import type { VoiceError, VoiceStateEvent } from '../../src/shared/voice.ts'

const idleState = (overrides: Partial<VoiceStateEvent> = {}): VoiceStateEvent => ({
  sessionId: null,
  status: 'idle',
  elapsedMs: 0,
  level: 0,
  partialText: '',
  error: null,
  ...overrides,
})

const recordingState = (
  sessionId: string,
  overrides: Partial<VoiceStateEvent> = {}
): VoiceStateEvent =>
  idleState({
    sessionId,
    status: 'recording',
    elapsedMs: 500,
    level: 0.3,
    partialText: '',
    ...overrides,
  })

const flush = async () => {
  for (let tick = 0; tick < 6; tick += 1) await Promise.resolve()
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

const createHarness = () => {
  let listener: ((event: VoiceStateEvent) => void) | null = null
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
      return () => {
        if (listener === cb) listener = null
      }
    }),
  }
  const partials: string[] = []
  const toast = { info: vi.fn(), error: vi.fn() }
  const insertTranscript = vi.fn()
  const controller = createVoiceInputController<string>({
    bridge,
    isDisabled: () => false,
    captureCaret: () => 'caret-1',
    insertTranscript,
    setPartialText: (text) => partials.push(text),
    toast,
  })
  return {
    bridge,
    controller,
    partials,
    toast,
    insertTranscript,
    emit: (event: VoiceStateEvent) => listener?.(event),
  }
}

describe('voice input lifetime ownership', () => {
  it('binds a pre-resolution host recording session so cancel/Escape cancels it immediately and late events cannot reanimate it', async () => {
    const h = createHarness()
    const start = createDeferred<{ sessionId: string }>()
    h.bridge.voiceStart.mockReturnValueOnce(start.promise)
    h.controller.mount()

    h.controller.toggle()
    expect(h.controller.getSnapshot().phase).toBe('starting')
    h.emit(recordingState('vs-early', { partialText: '先到的片段' }))
    expect(h.controller.getSnapshot().phase).toBe('recording')

    h.controller.cancel()
    expect(h.bridge.voiceCancel).toHaveBeenCalledWith('vs-early')
    expect(h.controller.getSnapshot().phase).toBe('idle')
    expect(h.partials.at(-1)).toBe('')

    start.resolve({ sessionId: 'vs-early' })
    await flush()
    expect(h.bridge.voiceCancel).toHaveBeenCalledTimes(1)
    h.emit(recordingState('vs-early', { partialText: '迟到片段', elapsedMs: 900 }))
    h.emit(idleState({ sessionId: 'vs-early', status: 'transcribing' }))
    expect(h.controller.getSnapshot()).toEqual({
      phase: 'idle',
      elapsedMs: 0,
      level: 0,
      partialText: '',
    })
    expect(h.partials.at(-1)).toBe('')
    expect(h.insertTranscript).not.toHaveBeenCalled()
    expect(h.toast.error).not.toHaveBeenCalled()
  })

  it('ignores stale recording ticks arriving after a startup cancel once voiceStart resolves', async () => {
    const h = createHarness()
    const start = createDeferred<{ sessionId: string }>()
    h.bridge.voiceStart.mockReturnValueOnce(start.promise)
    h.controller.mount()

    h.controller.toggle()
    h.controller.cancel()
    start.resolve({ sessionId: 'vs-late' })
    await flush()
    expect(h.bridge.voiceCancel).toHaveBeenCalledWith('vs-late')

    h.emit(recordingState('vs-late', { partialText: '迟到片段' }))
    expect(h.controller.getSnapshot().phase).toBe('idle')
    expect(h.partials).not.toContain('迟到片段')
  })

  it('does not reanimate after cancelling an active recording and receiving queued host ticks', async () => {
    const h = createHarness()
    h.controller.mount()
    h.controller.toggle()
    await flush()
    h.emit(recordingState('vs-1', { partialText: '进行中' }))

    h.controller.cancel()
    expect(h.controller.getSnapshot().phase).toBe('idle')
    expect(h.bridge.voiceCancel).toHaveBeenCalledWith('vs-1')

    h.emit(recordingState('vs-1', { partialText: '取消后队列片段', elapsedMs: 700 }))
    expect(h.controller.getSnapshot().phase).toBe('idle')
    expect(h.partials.at(-1)).toBe('')
  })

  it('does not resurrect a session when host idle arrives between early recording and voiceStart resolution', async () => {
    const h = createHarness()
    const start = createDeferred<{ sessionId: string }>()
    h.bridge.voiceStart.mockReturnValueOnce(start.promise)
    h.controller.mount()

    h.controller.toggle()
    h.emit(recordingState('vs-1'))
    expect(h.controller.getSnapshot().phase).toBe('recording')
    h.emit(idleState({ sessionId: 'vs-1', status: 'idle' }))
    expect(h.controller.getSnapshot().phase).toBe('idle')

    start.resolve({ sessionId: 'vs-1' })
    await flush()
    expect(h.controller.getSnapshot().phase).toBe('idle')
    expect(h.controller.getSnapshot().phase).not.toBe('recording')
  })

  it('suppresses the host cancellation rejection toast after Escape/cancel during startup', async () => {
    const h = createHarness()
    const start = createDeferred<{ sessionId: string }>()
    h.bridge.voiceStart.mockReturnValueOnce(start.promise)
    h.controller.mount()

    h.controller.toggle()
    h.controller.cancel()
    start.reject({ code: 'engine-failed', message: '录音已取消' })
    await flush()

    expect(h.controller.getSnapshot().phase).toBe('idle')
    expect(h.toast.error).not.toHaveBeenCalled()
  })

  it('ignores mount-1 hydration resolving after dispose and mount-2, while mount-2 still reattaches', async () => {
    const h = createHarness()
    const first = createDeferred<VoiceStateEvent>()
    const second = createDeferred<VoiceStateEvent>()
    h.bridge.voiceGetState.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)

    h.controller.mount()
    h.controller.dispose()
    h.controller.mount()

    first.resolve(recordingState('vs-old', { partialText: '旧快照' }))
    await flush()
    expect(h.controller.getSnapshot().phase).toBe('idle')

    second.resolve(recordingState('vs-live', { partialText: '当前宿主片段', elapsedMs: 1200 }))
    await flush()
    expect(h.controller.getSnapshot()).toMatchObject({
      phase: 'recording',
      partialText: '当前宿主片段',
      elapsedMs: 1200,
    })
    expect(h.partials).not.toContain('旧快照')
    expect(h.partials.at(-1)).toBe('当前宿主片段')
  })

  it('ignores a stale hydration snapshot resolving after a newer host idle event', async () => {
    const h = createHarness()
    const snapshot = createDeferred<VoiceStateEvent>()
    h.bridge.voiceGetState.mockReturnValueOnce(snapshot.promise)
    h.controller.mount()

    h.emit(idleState({ sessionId: 'vs-live', status: 'idle' }))
    snapshot.resolve(recordingState('vs-live', { partialText: '过期片段' }))
    await flush()

    expect(h.controller.getSnapshot().phase).toBe('idle')
    expect(h.partials).not.toContain('过期片段')
  })

  it('does not let a pre-unmount voiceStart settle over a remount hydration or toast into the new mount', async () => {
    const h = createHarness()
    const staleStart = createDeferred<{ sessionId: string }>()
    h.bridge.voiceStart.mockReturnValueOnce(staleStart.promise)
    h.bridge.voiceGetState
      .mockResolvedValueOnce(idleState())
      .mockResolvedValueOnce(recordingState('vs-host', { partialText: '重新挂载恢复' }))
    h.controller.mount()
    h.controller.toggle()

    h.controller.dispose()
    h.controller.mount()
    await flush()
    expect(h.controller.getSnapshot()).toMatchObject({ phase: 'recording' })

    staleStart.reject({ code: 'engine-failed', message: '录音已取消' })
    await flush()
    expect(h.toast.error).not.toHaveBeenCalled()
    expect(h.controller.getSnapshot().phase).toBe('recording')
  })

  it('toasts once for a natural device failure delivered by both host idle and voiceStop rejection', async () => {
    const h = createHarness()
    const stop = createDeferred<never>()
    h.bridge.voiceStop.mockReturnValueOnce(stop.promise)
    h.controller.mount()
    h.controller.toggle()
    await flush()
    h.emit(recordingState('vs-1', { partialText: '断连前' }))

    h.controller.toggle()
    expect(h.controller.getSnapshot().phase).toBe('transcribing')
    const deviceError: VoiceError = { code: 'no-input-device', message: '麦克风已断开' }
    h.emit(idleState({ sessionId: 'vs-1', status: 'idle', error: deviceError }))
    stop.reject(deviceError)
    await flush()

    expect(h.toast.error).toHaveBeenCalledTimes(1)
    expect(h.toast.error).toHaveBeenCalledWith('未检测到可用的麦克风')
    expect(h.controller.getSnapshot().phase).toBe('idle')
    expect(h.insertTranscript).not.toHaveBeenCalled()
    expect(h.partials.at(-1)).toBe('')
  })

  it('toasts once when host idle error and voiceStart rejection report the same start failure', async () => {
    const h = createHarness()
    const start = createDeferred<{ sessionId: string }>()
    h.bridge.voiceStart.mockReturnValueOnce(start.promise)
    h.controller.mount()

    h.controller.toggle()
    const failure: VoiceError = { code: 'engine-failed', message: '录音设备启动失败' }
    h.emit(idleState({ sessionId: 'vs-fail', status: 'idle', error: failure }))
    start.reject(failure)
    await flush()

    expect(h.toast.error).toHaveBeenCalledTimes(1)
    expect(h.controller.getSnapshot().phase).toBe('idle')
  })

  it('still keeps host transcribing/stop ownership and ignores retired session events after normal stop', async () => {
    const h = createHarness()
    h.controller.mount()
    h.controller.toggle()
    await flush()
    h.emit(recordingState('vs-1', { partialText: '正文' }))
    h.controller.toggle()
    h.emit(idleState({ sessionId: 'vs-1', status: 'transcribing' }))
    h.emit(idleState({ sessionId: 'vs-1', status: 'idle' }))
    await flush()

    expect(h.insertTranscript).toHaveBeenCalledWith('你好世界', 'caret-1')
    expect(h.controller.getSnapshot().phase).toBe('idle')
    h.emit(recordingState('vs-1', { partialText: '结束后迟到片段' }))
    expect(h.controller.getSnapshot().phase).toBe('idle')
    expect(h.toast.info).not.toHaveBeenCalledWith(EMPTY_TRANSCRIPT_TOAST)
  })

  it('releases an early host id on start rejection even if the idle event was lost', async () => {
    const h = createHarness()
    const start = createDeferred<{ sessionId: string }>()
    h.bridge.voiceStart.mockReturnValueOnce(start.promise)
    h.controller.mount()
    h.controller.toggle()
    h.emit(recordingState('vs-early'))
    start.reject({ code: 'no-input-device', message: 'Disconnected' })
    await flush()
    h.controller.toggle()
    await flush()
    expect(h.bridge.voiceStart).toHaveBeenCalledTimes(2)
    expect(h.controller.getSnapshot().phase).toBe('recording')
    h.emit(idleState({ sessionId: 'vs-early' }))
    expect(h.controller.getSnapshot().phase).toBe('recording')
    expect(h.toast.error).toHaveBeenCalledTimes(1)
  })

  it('defers an early Stop until the host has finished opening the capture stream', async () => {
    const h = createHarness()
    const start = createDeferred<{ sessionId: string }>()
    h.bridge.voiceStart.mockReturnValueOnce(start.promise)
    h.controller.mount()
    h.controller.toggle()
    h.emit(recordingState('vs-early', { elapsedMs: 0 }))
    h.controller.toggle()
    expect(h.bridge.voiceStop).not.toHaveBeenCalled()
    h.emit(recordingState('vs-early'))
    expect(h.controller.getSnapshot().phase).toBe('transcribing')
    start.resolve({ sessionId: 'vs-early' })
    await flush()
    expect(h.bridge.voiceStop).toHaveBeenCalledTimes(1)
    expect(h.bridge.voiceStop).toHaveBeenCalledWith('vs-early')
    expect(h.insertTranscript).toHaveBeenCalledTimes(1)
    expect(h.controller.getSnapshot().phase).toBe('idle')
  })

  it('does not accept host recording ticks from an unrelated composer while idle', async () => {
    const h = createHarness()
    h.controller.mount()
    await flush()
    h.emit(recordingState('vs-other', { partialText: '来自另一个节点' }))
    expect(h.controller.getSnapshot().phase).toBe('idle')
    expect(h.partials).not.toContain('来自另一个节点')
  })

  it('does not report a late host error after the command already failed', async () => {
    const h = createHarness()
    const failure: VoiceError = { code: 'no-input-device', message: 'Disconnected' }
    h.bridge.voiceStart.mockRejectedValueOnce(failure)
    h.controller.mount()
    h.controller.toggle()
    await flush()
    h.emit(idleState({ sessionId: 'vs-late', error: failure }))
    expect(h.toast.error).toHaveBeenCalledTimes(1)
  })
})
