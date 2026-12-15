import { useCallback, useSyncExternalStore } from 'react'
import { DEFAULT_UI_SETTINGS, type UiSettings } from '../../shared/ui-settings.ts'
import { api } from './api.ts'

export interface UiSettingsSnapshot {
  settings: UiSettings
  loaded: boolean
  introPreviewOpen: boolean
}

let snapshot: UiSettingsSnapshot = {
  settings: DEFAULT_UI_SETTINGS,
  loaded: false,
  introPreviewOpen: false,
}
let loadPromise: Promise<void> | null = null
const listeners = new Set<() => void>()

const emit = (next: UiSettingsSnapshot) => {
  if (
    next.settings === snapshot.settings &&
    next.loaded === snapshot.loaded &&
    next.introPreviewOpen === snapshot.introPreviewOpen
  ) {
    return
  }
  snapshot = next
  for (const listener of listeners) listener()
}

export const ensureUiSettingsLoaded = (): Promise<void> => {
  if (snapshot.loaded) return Promise.resolve()
  if (!loadPromise) {
    loadPromise = api
      .getUiSettings()
      .then((loaded) => {
        if (loaded) emit({ ...snapshot, settings: { ...DEFAULT_UI_SETTINGS, ...loaded } })
      })
      .catch(() => undefined)
      .finally(() => {
        loadPromise = null
        emit({ ...snapshot, loaded: true })
      })
  }
  return loadPromise
}

export const updateUiSettings = async (patch: Partial<UiSettings>): Promise<void> => {
  const previous = snapshot.settings
  emit({ ...snapshot, settings: { ...previous, ...patch } })
  try {
    const saved = await api.updateUiSettings(patch)
    if (saved) emit({ ...snapshot, settings: { ...DEFAULT_UI_SETTINGS, ...saved } })
  } catch (err) {
    emit({ ...snapshot, settings: previous })
    throw err
  }
}

export const markOnboardingDismissed = (): void => {
  emit({ ...snapshot, introPreviewOpen: false })
  if (!snapshot.settings.onboarding_dismissed) {
    void updateUiSettings({ onboarding_dismissed: true }).catch(() => undefined)
  }
}

export const markWorkspaceHasTasks = (): void => {
  if (snapshot.loaded && !snapshot.settings.onboarding_dismissed) {
    markOnboardingDismissed()
  }
}

export const OPEN_ONBOARDING_EVENT = 'agent-studio:open-onboarding'

export const requestOpenOnboarding = (): void => {
  window.dispatchEvent(new CustomEvent(OPEN_ONBOARDING_EVENT))
}

export const setIntroPreviewOpen = (open: boolean): void => {
  emit({ ...snapshot, introPreviewOpen: open })
}

const subscribe = (listener: () => void): (() => void) => {
  if (listeners.size === 0) void ensureUiSettingsLoaded()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

const getSnapshot = (): UiSettingsSnapshot => snapshot

export const useUiSettings = () => {
  const state = useSyncExternalStore(subscribe, getSnapshot)
  const reopenOnboarding = useCallback(() => setIntroPreviewOpen(true), [])
  const closeOnboardingPreview = useCallback(() => setIntroPreviewOpen(false), [])
  return {
    uiSettings: state.settings,
    uiSettingsLoaded: state.loaded,
    introPreviewOpen: state.introPreviewOpen,
    updateUiSettings,
    dismissOnboarding: markOnboardingDismissed,
    reopenOnboarding,
    closeOnboardingPreview,
  }
}
