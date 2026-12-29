import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_LLM_CONFIG_VIEW,
  DEFAULT_VOICE_SETTINGS_VIEW,
  type LlmConfigView,
  type VoiceSettingsView,
} from '../../src/shared/types.ts'

const harness = vi.hoisted(() => ({
  api: {
    getLlmConfig: vi.fn(),
    updateLlmConfig: vi.fn(),
    getVoiceSettings: vi.fn(),
    updateVoiceSettings: vi.fn(),
  },
}))

vi.mock('../../src/renderer/src/api.ts', () => ({ api: harness.api }))

import {
  ensureLlmSettingsLoaded,
  getLlmSettingsSnapshot,
  refreshLlmSettings,
  resetLlmSettingsStoreForTest,
  updateLlmConfig,
  updateVoiceSettings,
} from '../../src/renderer/src/llm-settings-store.ts'

const configuredLlm: LlmConfigView = {
  base_url: 'http://127.0.0.1:11434/v1',
  model: 'local-model',
  has_api_key: false,
  api_key_hint: null,
  endpoint_kind: 'loopback',
  configured: true,
}

const activeVoice: VoiceSettingsView = {
  polish_enabled: true,
  polish_active: true,
  llm_configured: true,
}

describe('llm-settings-store', () => {
  beforeEach(() => {
    resetLlmSettingsStoreForTest()
    vi.clearAllMocks()
  })

  it('loads both configs once (single-flight) and marks loaded even on error', async () => {
    let resolveLlm!: (value: LlmConfigView) => void
    harness.api.getLlmConfig.mockReturnValue(
      new Promise<LlmConfigView>((resolve) => {
        resolveLlm = resolve
      })
    )
    harness.api.getVoiceSettings.mockResolvedValue(activeVoice)

    const p1 = ensureLlmSettingsLoaded()
    const p2 = ensureLlmSettingsLoaded()
    expect(p1).toBe(p2)
    expect(harness.api.getLlmConfig).toHaveBeenCalledTimes(1)
    expect(harness.api.getVoiceSettings).toHaveBeenCalledTimes(1)

    resolveLlm(configuredLlm)
    await p1
    expect(getLlmSettingsSnapshot()).toEqual({
      llm: configuredLlm,
      voice: activeVoice,
      loaded: true,
    })

    // Subsequent ensure is a no-op once loaded.
    await ensureLlmSettingsLoaded()
    expect(harness.api.getLlmConfig).toHaveBeenCalledTimes(1)

    resetLlmSettingsStoreForTest()
    harness.api.getLlmConfig.mockRejectedValue(new Error('kernel down'))
    harness.api.getVoiceSettings.mockRejectedValue(new Error('kernel down'))
    await ensureLlmSettingsLoaded()
    expect(getLlmSettingsSnapshot()).toEqual({
      llm: DEFAULT_LLM_CONFIG_VIEW,
      voice: DEFAULT_VOICE_SETTINGS_VIEW,
      loaded: true,
    })
  })

  it('updateLlmConfig re-derives voice locally with zero extra RPC', async () => {
    harness.api.getLlmConfig.mockResolvedValue(configuredLlm)
    harness.api.getVoiceSettings.mockResolvedValue(activeVoice)
    await ensureLlmSettingsLoaded()
    expect(getLlmSettingsSnapshot().voice.polish_active).toBe(true)

    const cleared: LlmConfigView = { ...DEFAULT_LLM_CONFIG_VIEW, configured: false }
    harness.api.updateLlmConfig.mockResolvedValue(cleared)
    const result = await updateLlmConfig({ base_url: '', model: '', api_key: null })

    expect(result).toEqual(cleared)
    expect(harness.api.updateLlmConfig).toHaveBeenCalledWith({
      base_url: '',
      model: '',
      api_key: null,
    })
    expect(harness.api.getVoiceSettings).toHaveBeenCalledTimes(1)
    expect(getLlmSettingsSnapshot()).toEqual({
      llm: cleared,
      // Stored intent is preserved while effective state drops to false.
      voice: { polish_enabled: true, polish_active: false, llm_configured: false },
      loaded: true,
    })
  })

  it('updateVoiceSettings replaces voice from the kernel response', async () => {
    harness.api.updateVoiceSettings.mockResolvedValue(activeVoice)
    const result = await updateVoiceSettings({ polish_enabled: true })
    expect(result).toEqual(activeVoice)
    expect(getLlmSettingsSnapshot().voice).toEqual(activeVoice)
    expect(getLlmSettingsSnapshot().loaded).toBe(true)
  })

  it('refreshLlmSettings re-fetches both configs', async () => {
    harness.api.getLlmConfig.mockResolvedValue(configuredLlm)
    harness.api.getVoiceSettings.mockResolvedValue(activeVoice)
    await refreshLlmSettings()
    expect(harness.api.getLlmConfig).toHaveBeenCalledTimes(1)
    expect(getLlmSettingsSnapshot()).toEqual({
      llm: configuredLlm,
      voice: activeVoice,
      loaded: true,
    })
  })
})
