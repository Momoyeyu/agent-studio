import { useSyncExternalStore } from 'react'
import type { ComposerViewMode } from './composer-md-decorations.ts'

export const COMPOSER_SOURCE_VIEW_STORAGE_KEY = 'agent-studio-composer-source-view'

const listeners = new Set<() => void>()
let cachedMode: ComposerViewMode | null = null

const readStoredMode = (): ComposerViewMode => {
  try {
    return window.localStorage.getItem(COMPOSER_SOURCE_VIEW_STORAGE_KEY) === 'source'
      ? 'source'
      : 'rendered'
  } catch {
    return 'rendered'
  }
}

const getComposerViewMode = (): ComposerViewMode => {
  if (cachedMode === null) cachedMode = readStoredMode()
  return cachedMode
}

const setComposerViewMode = (mode: ComposerViewMode): void => {
  if (getComposerViewMode() === mode) return
  cachedMode = mode
  try {
    window.localStorage.setItem(COMPOSER_SOURCE_VIEW_STORAGE_KEY, mode)
  } catch {}
  for (const listener of listeners) listener()
}

export const toggleComposerSourceView = (): void =>
  setComposerViewMode(getComposerViewMode() === 'source' ? 'rendered' : 'source')

export const resetComposerViewModeCacheForTests = (): void => {
  cachedMode = null
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key !== COMPOSER_SOURCE_VIEW_STORAGE_KEY) return
    cachedMode = null
    listener()
  }
  window.addEventListener('storage', onStorage)
  return () => {
    listeners.delete(listener)
    window.removeEventListener('storage', onStorage)
  }
}

// Global composer rendering preference (all chats share one mode).
export const useComposerViewMode = (): ComposerViewMode =>
  useSyncExternalStore(subscribe, getComposerViewMode, () => 'rendered')
