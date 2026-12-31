import { useSyncExternalStore } from 'react'
import {
  DEFAULT_LLM_CONFIG_VIEW,
  DEFAULT_VOICE_SETTINGS_VIEW,
  type LlmConfigPatch,
  type LlmConfigView,
  toVoiceSettingsView,
  type VoiceSettingsPatch,
  type VoiceSettingsView,
} from '../../shared/types.ts'
import { api } from './api.ts'

export interface LlmSettingsSnapshot {
  llm: LlmConfigView
  voice: VoiceSettingsView
  loaded: boolean
}

const initialSnapshot = (): LlmSettingsSnapshot => ({
  llm: DEFAULT_LLM_CONFIG_VIEW,
  voice: DEFAULT_VOICE_SETTINGS_VIEW,
  loaded: false,
})

let snapshot: LlmSettingsSnapshot = initialSnapshot()
let loadPromise: Promise<void> | null = null
let writeGeneration = 0
const listeners = new Set<() => void>()

const emit = (next: LlmSettingsSnapshot) => {
  if (next.llm === snapshot.llm && next.voice === snapshot.voice && next.loaded === snapshot.loaded)
    return
  snapshot = next
  for (const listener of listeners) listener()
}

// Reads that started before a completed write are dropped: the write already carries the newer
// kernel state, and a slow earlier GET could otherwise roll the UI back.
const fetchBoth = async (): Promise<void> => {
  const startedAtGeneration = writeGeneration
  const [llm, voice] = await Promise.allSettled([api.getLlmConfig(), api.getVoiceSettings()])
  if (writeGeneration !== startedAtGeneration) return
  emit({
    ...snapshot,
    ...(llm.status === 'fulfilled' && llm.value ? { llm: llm.value } : {}),
    ...(voice.status === 'fulfilled' && voice.value ? { voice: voice.value } : {}),
  })
}

export const ensureLlmSettingsLoaded = (): Promise<void> => {
  if (snapshot.loaded) return Promise.resolve()
  if (!loadPromise) {
    loadPromise = fetchBoth()
      .catch(() => undefined)
      .finally(() => {
        loadPromise = null
        emit({ ...snapshot, loaded: true })
      })
  }
  return loadPromise
}

export const refreshLlmSettings = async (): Promise<void> => {
  try {
    await fetchBoth()
  } finally {
    emit({ ...snapshot, loaded: true })
  }
}

export const updateLlmConfig = async (patch: LlmConfigPatch): Promise<LlmConfigView> => {
  const next = await api.updateLlmConfig(patch)
  writeGeneration += 1
  const voice = toVoiceSettingsView(
    { polish_enabled: snapshot.voice.polish_enabled },
    next.configured
  )
  emit({ ...snapshot, llm: next, voice, loaded: true })
  return next
}

export const updateVoiceSettings = async (
  patch: VoiceSettingsPatch
): Promise<VoiceSettingsView> => {
  const next = await api.updateVoiceSettings(patch)
  writeGeneration += 1
  emit({ ...snapshot, voice: next, loaded: true })
  return next
}

export const getLlmSettingsSnapshot = (): LlmSettingsSnapshot => snapshot

export const resetLlmSettingsStoreForTest = (): void => {
  snapshot = initialSnapshot()
  loadPromise = null
  writeGeneration = 0
  for (const listener of listeners) listener()
}

const subscribe = (listener: () => void): (() => void) => {
  if (listeners.size === 0) void ensureLlmSettingsLoaded()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export const useLlmSettings = () => {
  const state = useSyncExternalStore(subscribe, getLlmSettingsSnapshot)
  return {
    ...state,
    updateLlmConfig,
    updateVoiceSettings,
    refreshLlmSettings,
  }
}
