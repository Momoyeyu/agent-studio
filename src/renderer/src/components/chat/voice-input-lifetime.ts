import type { VoiceError, VoiceErrorCode } from '../../../../shared/voice.ts'

export interface VoiceToastSink {
  info: (message: string) => unknown
  error: (message: string) => unknown
}

const GENERIC_ENGINE_FAILURE = '语音识别失败，请重试'

const VOICE_ERROR_COPY: Record<Exclude<VoiceErrorCode, 'busy' | 'engine-failed'>, string> = {
  'permission-denied': '麦克风权限未开启，请在系统设置中允许访问麦克风',
  'no-input-device': '未检测到可用的麦克风',
  'model-missing': '语音模型缺失，请重新安装或更新应用',
}

// Placeholder strings produced by `parseVoiceError` when the host sent no user-facing text.
const INTERNAL_ERROR_MESSAGES = new Set(['engine-failed', 'Voice input failed'])

/** Concise Chinese toast copy for a frozen `VoiceError`; `engine-failed` prefers a host message. */
export const voiceErrorToast = (
  error: VoiceError
): { variant: 'info' | 'error'; message: string } => {
  if (error.code === 'busy') return { variant: 'info', message: '正在录音中' }
  if (error.code === 'engine-failed') {
    const hostMessage = error.message.trim()
    const useFallback = !hostMessage || INTERNAL_ERROR_MESSAGES.has(hostMessage)
    return { variant: 'error', message: useFallback ? GENERIC_ENGINE_FAILURE : hostMessage }
  }
  return { variant: 'error', message: VOICE_ERROR_COPY[error.code] }
}

/** The host reserves an id and emits recording before opening the input device. */
export interface VoiceStartAttempt {
  sessionId: string | null
  stopRequested: boolean
}

export interface VoiceSessionState<TRange> {
  caret: TRange | null
  startAttempt: VoiceStartAttempt | null
  stopping: boolean
  disposed: boolean
  revision: number
  lastEndedId: string | null
  skipPolish: (() => void) | null
}

export const createVoiceSessionState = <TRange>(): VoiceSessionState<TRange> => ({
  caret: null,
  startAttempt: null,
  stopping: false,
  disposed: false,
  revision: 0,
  lastEndedId: null,
  skipPolish: null,
})

export const reportVoiceError = (toast: VoiceToastSink, error: VoiceError) => {
  const { variant, message } = voiceErrorToast(error)
  toast[variant](message)
}
