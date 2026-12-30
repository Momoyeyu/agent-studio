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
  durationMs: number
  elapsedMs: number
  capReached: boolean
}

export interface VoiceStateEvent {
  sessionId: string | null
  status: VoiceStatus
  elapsedMs: number
  level: number
  partialText: string
  error: VoiceError | null
  capReached: boolean
}
