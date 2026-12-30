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
  /** Final transcript returned by a successful `voiceStop()`. */
  transcript?: string
  durationMs?: number
  elapsedMs?: number
  /** Marks the `voiceStop()` transcript as auto-stopped at the 2-minute recording limit. */
  capReached?: boolean
  /** When set, `voiceStart()` emits `Recording` then `Idle{error}` and rejects. */
  startError?: VoiceError
  /** When set, `voiceStop()` emits `Transcribing` then `Idle{error}` and rejects. */
  stopError?: VoiceError
}

// One microtask hop stands in for the async IPC round-trip, so callers still observe `starting`
// synchronously after `toggle()` while events always land before the command promise settles.
const ipcHop = () => Promise.resolve()

/**
 * `VoiceBridge` fake that enforces the host's emit-then-return ordering (`src-tauri/src/voice.rs`):
 * `start()` emits `Recording` before returning (and `Idle{error}` before failing), `stop()` emits
 * `Transcribing` then terminal `Idle` / `Idle{error}` before resolving or rejecting, and `cancel()`
 * emits `Idle` before returning. Tests that deliberately script a custom interleaving override a
 * single call (`mockReturnValueOnce` / `mockRejectedValueOnce`) and drive `emit()` explicitly.
 */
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
