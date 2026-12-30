import { vi } from 'vitest'
import type { VoiceBridge } from '../../../src/renderer/src/components/chat/voice-input-controller.ts'
import type {
  VoiceError,
  VoiceStartResult,
  VoiceStateEvent,
  VoiceTranscript,
} from '../../../src/shared/voice.ts'

export const idleVoiceState = (overrides: Partial<VoiceStateEvent> = {}): VoiceStateEvent => ({
  sessionId: null,
  status: 'idle',
  elapsedMs: 0,
  level: 0,
  partialText: '',
  capReached: false,
  error: null,
  ...overrides,
})

export interface HostOrderedVoiceOptions {
  transcript?: string
  durationMs?: number
  elapsedMs?: number
  capReached?: boolean
  startError?: VoiceError
  stopError?: VoiceError
}

const ipcHop = () => Promise.resolve()

export const createHostOrderedVoiceBridge = (options: HostOrderedVoiceOptions = {}) => {
  const listeners = new Set<(event: VoiceStateEvent) => void>()
  const events: VoiceStateEvent[] = []
  let nextSession = 0

  const emit = (event: VoiceStateEvent) => {
    events.push(event)
    for (const listener of [...listeners]) listener(event)
  }

  const unsubscribe = vi.fn()
  const bridge = {
    voiceGetState: vi.fn<VoiceBridge['voiceGetState']>(async () => idleVoiceState()),
    voiceStart: vi.fn<VoiceBridge['voiceStart']>(async (): Promise<VoiceStartResult> => {
      nextSession += 1
      const sessionId = `vs-${nextSession}`
      await ipcHop()
      emit(idleVoiceState({ sessionId, status: 'recording' }))
      if (options.startError) {
        emit(idleVoiceState({ sessionId, error: options.startError }))
        throw options.startError
      }
      return { sessionId }
    }),
    voiceStop: vi.fn<VoiceBridge['voiceStop']>(async (sessionId): Promise<VoiceTranscript> => {
      const durationMs = options.durationMs ?? 1200
      await ipcHop()
      emit(idleVoiceState({ sessionId, status: 'transcribing', elapsedMs: durationMs }))
      if (options.stopError) {
        emit(idleVoiceState({ sessionId, elapsedMs: durationMs, error: options.stopError }))
        throw options.stopError
      }
      emit(idleVoiceState({ sessionId, elapsedMs: durationMs }))
      return {
        sessionId,
        text: options.transcript ?? '你好世界',
        durationMs,
        elapsedMs: options.elapsedMs ?? 80,
        capReached: options.capReached ?? false,
      }
    }),
    voiceCancel: vi.fn<VoiceBridge['voiceCancel']>(async (sessionId) => {
      await ipcHop()
      emit(idleVoiceState({ sessionId }))
    }),
    onVoiceState: vi.fn<VoiceBridge['onVoiceState']>((callback) => {
      listeners.add(callback)
      return () => {
        unsubscribe()
        listeners.delete(callback)
      }
    }),
  }

  return { bridge, emit, events, unsubscribe, hasSubscribers: () => listeners.size > 0 }
}
