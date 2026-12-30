import { describe, expect, it, vi } from 'vitest'
import {
  createVoiceInputController,
  type VoiceInputPhase,
} from '../../src/renderer/src/components/chat/voice-input-controller.ts'
import type { VoiceError, VoiceStateEvent } from '../../src/shared/voice.ts'
import {
  createHostOrderedVoiceBridge,
  type HostOrderedVoiceOptions,
  idleVoiceState,
} from './helpers/voice-bridge-fake.ts'

const flush = async () => {
  for (let tick = 0; tick < 8; tick += 1) await Promise.resolve()
}

const statuses = (events: VoiceStateEvent[]) => events.map((event) => event.status)

const mountController = (options: HostOrderedVoiceOptions = {}) => {
  const fake = createHostOrderedVoiceBridge(options)
  const inserted: string[] = []
  const partials: string[] = []
  const phases: VoiceInputPhase[] = []
  const toast = { info: vi.fn(), error: vi.fn() }
  const controller = createVoiceInputController<string>({
    bridge: fake.bridge,
    isDisabled: () => false,
    captureCaret: () => 'caret-1',
    insertTranscript: (text) => inserted.push(text),
    setPartialText: (text) => partials.push(text),
    toast,
  })
  controller.subscribe(() => {
    const { phase } = controller.getSnapshot()
    if (phases.at(-1) !== phase) phases.push(phase)
  })
  controller.mount()
  return { ...fake, controller, inserted, partials, phases, toast }
}

// Retro 3151ea05 (voice-rust): the host emits state events BEFORE its command promise settles.
// These probes snapshot controller state at the exact moment each command settles, so a
// promise-first (or event-free) bridge fake fails them immediately.
describe('host emit-then-settle ordering contract (src-tauri/src/voice.rs)', () => {
  it('voiceStart() resolves only after the controller has processed Recording', async () => {
    const h = mountController()
    const start = h.bridge.voiceStart.getMockImplementation()
    if (!start) throw new Error('missing default voiceStart implementation')
    let phaseAtResolve: VoiceInputPhase | null = null
    let eventsAtResolve: string[] = []
    h.bridge.voiceStart.mockImplementationOnce(async () => {
      const result = await start()
      phaseAtResolve = h.controller.getSnapshot().phase
      eventsAtResolve = statuses(h.events)
      return result
    })

    h.controller.toggle()
    expect(h.controller.getSnapshot().phase).toBe('starting')
    await flush()

    expect(phaseAtResolve).toBe('recording')
    expect(eventsAtResolve).toEqual(['recording'])
    expect(h.phases).toEqual(['starting', 'recording'])
  })

  it('voiceStart() failure delivers Recording then Idle{error} before rejecting and toasts once', async () => {
    const startError: VoiceError = { code: 'no-input-device', message: 'open failed' }
    const h = mountController({ startError })
    const start = h.bridge.voiceStart.getMockImplementation()
    if (!start) throw new Error('missing default voiceStart implementation')
    let eventsAtReject: string[] = []
    h.bridge.voiceStart.mockImplementationOnce(async () => {
      try {
        return await start()
      } catch (err) {
        eventsAtReject = statuses(h.events)
        throw err
      }
    })

    h.controller.toggle()
    await flush()

    expect(eventsAtReject).toEqual(['recording', 'idle'])
    expect(h.events.at(-1)?.error).toEqual(startError)
    expect(h.toast.error).toHaveBeenCalledTimes(1)
    expect(h.toast.error).toHaveBeenCalledWith('未检测到可用的麦克风')
    expect(h.phases).toEqual(['starting', 'recording', 'idle'])
    expect(h.controller.getSnapshot().phase).toBe('idle')
  })

  it('voiceStop() delivers Transcribing then Idle before resolving and still commits once', async () => {
    const h = mountController({ transcript: '最终文本' })
    const stop = h.bridge.voiceStop.getMockImplementation()
    if (!stop) throw new Error('missing default voiceStop implementation')
    let eventsAtResolve: string[] = []
    h.bridge.voiceStop.mockImplementationOnce(async (sessionId) => {
      const transcript = await stop(sessionId)
      eventsAtResolve = statuses(h.events)
      return transcript
    })

    h.controller.toggle()
    await flush()
    h.controller.toggle()
    expect(h.controller.getSnapshot().phase).toBe('transcribing')
    await flush()

    expect(eventsAtResolve).toEqual(['recording', 'transcribing', 'idle'])
    expect(h.inserted).toEqual(['最终文本'])
    expect(h.phases).toEqual(['starting', 'recording', 'transcribing', 'idle'])
    expect(h.toast.info).not.toHaveBeenCalled()
    expect(h.toast.error).not.toHaveBeenCalled()
  })

  it('voiceStop() device error delivers Idle{error} before rejecting, toasts once, and never resurrects', async () => {
    const deviceError: VoiceError = { code: 'no-input-device', message: '麦克风已断开' }
    const h = mountController({ stopError: deviceError })
    const stop = h.bridge.voiceStop.getMockImplementation()
    if (!stop) throw new Error('missing default voiceStop implementation')
    let eventsAtReject: VoiceStateEvent[] = []
    let phaseAtReject: VoiceInputPhase | null = null
    h.bridge.voiceStop.mockImplementationOnce(async (sessionId) => {
      try {
        return await stop(sessionId)
      } catch (err) {
        eventsAtReject = [...h.events]
        phaseAtReject = h.controller.getSnapshot().phase
        throw err
      }
    })

    h.controller.toggle()
    await flush()
    h.emit(idleVoiceState({ sessionId: 'vs-1', status: 'recording', partialText: '断连前' }))
    h.controller.toggle()
    expect(h.controller.getSnapshot().phase).toBe('transcribing')
    await flush()

    expect(statuses(eventsAtReject)).toEqual(['recording', 'recording', 'transcribing', 'idle'])
    expect(eventsAtReject.at(-1)?.error).toEqual(deviceError)
    // The controller still owns the stop error: the earlier Idle{error} did not reset or toast.
    expect(phaseAtReject).toBe('transcribing')
    expect(h.toast.error).toHaveBeenCalledTimes(1)
    expect(h.toast.error).toHaveBeenCalledWith('未检测到可用的麦克风')
    expect(h.inserted).toEqual([])
    expect(h.partials.at(-1)).toBe('')
    expect(h.phases).toEqual(['starting', 'recording', 'transcribing', 'idle'])
    expect(h.controller.getSnapshot().phase).toBe('idle')

    h.emit(idleVoiceState({ sessionId: 'vs-1', status: 'recording', partialText: '迟到' }))
    expect(h.controller.getSnapshot().phase).toBe('idle')
  })

  it('voiceCancel() delivers Idle before resolving', async () => {
    const h = mountController()
    const cancel = h.bridge.voiceCancel.getMockImplementation()
    if (!cancel) throw new Error('missing default voiceCancel implementation')
    let eventsAtResolve: string[] = []
    h.bridge.voiceCancel.mockImplementationOnce(async (sessionId) => {
      await cancel(sessionId)
      eventsAtResolve = statuses(h.events)
    })

    h.controller.toggle()
    await flush()
    h.controller.cancel()
    expect(h.controller.getSnapshot().phase).toBe('idle')
    await flush()

    expect(h.bridge.voiceCancel).toHaveBeenCalledWith('vs-1')
    expect(eventsAtResolve).toEqual(['recording', 'idle'])
    expect(h.controller.getSnapshot().phase).toBe('idle')
    expect(h.inserted).toEqual([])
  })
})
