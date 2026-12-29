import { isLlmConfigured } from '../../shared/llm.ts'
import {
  DEFAULT_VOICE_SETTINGS,
  toVoiceSettingsView,
  type VoiceSettings,
  type VoiceSettingsPatch,
  type VoiceSettingsView,
} from '../../shared/voice-polish.ts'
import type { StudioDb } from '../db.ts'
import { getLlmProviderConfig } from '../llm/provider-store.ts'
import { StudioRpcError } from '../rpc-error.ts'

const VOICE_SETTINGS_KEY = 'voice'

export const LLM_NOT_CONFIGURED_MESSAGE = '请先在模型服务中完成配置'

export const getVoiceSettings = (db: StudioDb): VoiceSettings => {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(VOICE_SETTINGS_KEY) as
    | { value?: string }
    | undefined
  let parsed: Partial<VoiceSettings> = {}
  try {
    parsed = row?.value ? ((JSON.parse(row.value) as Partial<VoiceSettings> | null) ?? {}) : {}
  } catch {
    parsed = {}
  }
  return {
    polish_enabled:
      typeof parsed.polish_enabled === 'boolean'
        ? parsed.polish_enabled
        : DEFAULT_VOICE_SETTINGS.polish_enabled,
  }
}

export const getVoiceSettingsView = (db: StudioDb): VoiceSettingsView =>
  toVoiceSettingsView(getVoiceSettings(db), isLlmConfigured(getLlmProviderConfig(db)))

/**
 * Writes voice settings only. Enabling polish requires a complete BYOK config; clearing BYOK later
 * never rewrites this row — `VoiceSettingsView.polish_active` reflects the effective state instead.
 */
export const updateVoiceSettings = (db: StudioDb, patch: VoiceSettingsPatch): VoiceSettingsView => {
  const current = getVoiceSettings(db)
  const llmConfigured = isLlmConfigured(getLlmProviderConfig(db))
  const polishEnabled =
    typeof patch.polish_enabled === 'boolean' ? patch.polish_enabled : current.polish_enabled
  if (polishEnabled && !llmConfigured) {
    throw new StudioRpcError(LLM_NOT_CONFIGURED_MESSAGE, { code: 'llm_not_configured' })
  }
  const next: VoiceSettings = { polish_enabled: polishEnabled }
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(VOICE_SETTINGS_KEY, JSON.stringify(next), Date.now())
  return toVoiceSettingsView(next, llmConfigured)
}
