import type { LlmErrorCode } from './llm.ts'

export interface VoiceSettings {
  polish_enabled: boolean
}

export interface VoiceSettingsView extends VoiceSettings {
  polish_active: boolean
  llm_configured: boolean
}

export interface VoiceSettingsPatch {
  polish_enabled?: boolean
}

export type VoicePolishFallbackReason =
  | 'inactive'
  | 'empty_input'
  | 'too_long'
  | 'aborted'
  | 'truncated'
  | 'guard_rejected'
  | LlmErrorCode

export interface VoicePolishInput {
  request_id: string
  text: string
}

export interface VoicePolishResult {
  request_id: string
  text: string
  polished: boolean
  reason: VoicePolishFallbackReason | null
  elapsed_ms: number
}

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = { polish_enabled: false }

export const DEFAULT_VOICE_SETTINGS_VIEW: VoiceSettingsView = {
  polish_enabled: false,
  polish_active: false,
  llm_configured: false,
}

export const VOICE_POLISH_LIMITS = {
  MAX_INPUT_CHARS: 4000,
  FIRST_CHUNK_TIMEOUT_MS: 3000,
  HARD_TIMEOUT_MS: 5000,
  SSE_IDLE_TIMEOUT_MS: 1500,
  MIN_MAX_TOKENS: 512,
  MAX_MAX_TOKENS: 8192,
} as const

export const voicePolishMaxTokens = (charCount: number): number => {
  const chars = Number.isFinite(charCount) ? Math.max(0, Math.floor(charCount)) : 0
  const scaled = Math.ceil((chars * 3) / 2) + VOICE_POLISH_LIMITS.MIN_MAX_TOKENS
  return Math.min(VOICE_POLISH_LIMITS.MAX_MAX_TOKENS, scaled)
}

export const toVoiceSettingsView = (
  settings: VoiceSettings,
  llmConfigured: boolean
): VoiceSettingsView => ({
  polish_enabled: settings.polish_enabled,
  polish_active: settings.polish_enabled && llmConfigured,
  llm_configured: llmConfigured,
})
