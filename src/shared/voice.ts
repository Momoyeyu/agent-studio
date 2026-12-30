// Tauri host IPC payloads are camelCase (unlike kernel SQLite/HTTP snake_case DTOs in types.ts).

export type VoiceStatus = 'idle' | 'recording' | 'transcribing'

export type VoiceErrorCode =
  | 'permission-denied'
  | 'no-input-device'
  | 'model-missing'
  | 'engine-failed'
  | 'busy'

export interface VoiceError {
  code: VoiceErrorCode
  message: string
}

export interface VoiceStartResult {
  sessionId: string
}

export interface VoiceTranscript {
  sessionId: string
  text: string
  /** Captured audio length in ms. */
  durationMs: number
  /** ASR decode wall time in ms (not live recording time; see `VoiceStateEvent.elapsedMs`). */
  elapsedMs: number
  /** True when capture auto-stopped at the 2-minute recording limit instead of a manual Stop. */
  capReached: boolean
}

export interface VoiceStateEvent {
  sessionId: string | null
  status: VoiceStatus
  elapsedMs: number
  /** Input RMS level in 0..1; 0 when not recording. */
  level: number
  /** Provisional live transcript while `recording`; always `''` once transcribing, idle, or errored. */
  partialText: string
  error: VoiceError | null
  /** True while recording is held at the 2-minute limit; the renderer answers with a normal Stop. */
  capReached: boolean
}
