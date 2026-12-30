import type {
  VoiceError,
  VoiceErrorCode,
  VoiceStartResult,
  VoiceStateEvent,
  VoiceStatus,
  VoiceTranscript,
} from '../../../shared/voice.ts'
import type { TauriEventListen, TauriInvoke } from './tauri-host.ts'

const VOICE_ERROR_CODES = new Set<VoiceErrorCode>([
  'permission-denied',
  'no-input-device',
  'model-missing',
  'engine-failed',
  'busy',
])

const VOICE_STATUSES = new Set<VoiceStatus>(['idle', 'recording', 'transcribing'])

const IDLE_VOICE_STATE: VoiceStateEvent = {
  sessionId: null,
  status: 'idle',
  elapsedMs: 0,
  level: 0,
  partialText: '',
  error: null,
  capReached: false,
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object'

const nonBlankString = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value : null

const finiteOrZero = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0

/** Tauri rejects `invoke` with the deserialized plain object `{ code, message }`, not an `Error`. */
export const parseVoiceError = (err: unknown): VoiceError => {
  if (isRecord(err)) {
    const code = typeof err.code === 'string' ? err.code : ''
    const message = typeof err.message === 'string' && err.message ? err.message : ''
    if (VOICE_ERROR_CODES.has(code as VoiceErrorCode)) {
      return { code: code as VoiceErrorCode, message: message || code }
    }
    if (message) return { code: 'engine-failed', message }
  }
  return {
    code: 'engine-failed',
    message: err instanceof Error ? err.message : String(err ?? 'Voice input failed'),
  }
}

const normalizeVoiceState = (raw: unknown): VoiceStateEvent | null => {
  if (!isRecord(raw)) return null
  const status = typeof raw.status === 'string' ? raw.status : ''
  if (!VOICE_STATUSES.has(status as VoiceStatus)) return null
  return {
    sessionId: nonBlankString(raw.sessionId),
    status: status as VoiceStatus,
    elapsedMs: Math.max(0, finiteOrZero(raw.elapsedMs)),
    level: Math.min(1, Math.max(0, finiteOrZero(raw.level))),
    // Partials only exist while recording; never surface a stale provisional span after stop/cancel.
    partialText:
      status === 'recording' && typeof raw.partialText === 'string' ? raw.partialText : '',
    error: raw.error == null ? null : parseVoiceError(raw.error),
    capReached: status === 'recording' && raw.capReached === true,
  }
}

export const createVoiceCommands = (invoke: TauriInvoke) => ({
  voiceGetState: async (): Promise<VoiceStateEvent> => {
    try {
      return normalizeVoiceState(await invoke<unknown>('host_voice_get_state')) ?? IDLE_VOICE_STATE
    } catch {
      return IDLE_VOICE_STATE
    }
  },
  voiceStart: async (): Promise<VoiceStartResult> => {
    try {
      const result = await invoke<unknown>('host_voice_start')
      const sessionId = isRecord(result) ? nonBlankString(result.sessionId) : null
      if (!sessionId) throw new Error('Voice session id missing')
      return { sessionId }
    } catch (err) {
      throw parseVoiceError(err)
    }
  },
  voiceStop: async (sessionId: string): Promise<VoiceTranscript> => {
    try {
      const result = await invoke<unknown>('host_voice_stop', { sessionId })
      if (!isRecord(result) || typeof result.text !== 'string') {
        throw new Error('Malformed voice transcript')
      }
      return {
        sessionId: nonBlankString(result.sessionId) ?? sessionId,
        text: result.text,
        durationMs: finiteOrZero(result.durationMs),
        elapsedMs: finiteOrZero(result.elapsedMs),
        capReached: result.capReached === true,
      }
    } catch (err) {
      throw parseVoiceError(err)
    }
  },
  voiceCancel: async (sessionId: string): Promise<void> => {
    try {
      await invoke<unknown>('host_voice_cancel', { sessionId })
    } catch (err) {
      throw parseVoiceError(err)
    }
  },
})

export const listenVoiceState =
  (listen: TauriEventListen) => (handler: (event: VoiceStateEvent) => void) =>
    listen<unknown>('host://voice-state', (event) => {
      const state = normalizeVoiceState(event.payload)
      if (state) handler(state)
    })
