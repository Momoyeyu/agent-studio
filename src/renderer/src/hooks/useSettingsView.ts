import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api.ts'
import {
  getHostBridgeOrNull,
  isTauriRuntime,
  shouldDeferSettingsShortcutToNativeMenu,
} from '../bridge/runtime.ts'
import { isImeComposingKey } from '../components/ime-guard.ts'
import type { SettingsSectionId } from '../components/settings/settings-sections.ts'

const hasOpenOverlayLayer = () =>
  Boolean(
    document.querySelector(
      '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [role="menu"][data-state="open"], [role="listbox"][data-state="open"]'
    )
  )

const focusWorkspaceTarget = (fallback: HTMLElement | null) => {
  const textareas = Array.from(document.querySelectorAll<HTMLElement>('.xterm-helper-textarea'))
  const visibleTextarea = textareas.find((el) => el.offsetParent !== null)
  ;(visibleTextarea ?? fallback)?.focus({ preventScroll: true })
}

const isSettingsShortcut = (event: KeyboardEvent) =>
  (event.metaKey || event.ctrlKey) &&
  !event.altKey &&
  !event.shiftKey &&
  (event.key === ',' || event.code === 'Comma')

const useSettingsShortcuts = (
  settingsOpen: boolean,
  settingsGearRef: RefObject<HTMLButtonElement | null>,
  toggleSettings: () => void,
  requestCloseSettings: () => void
) => {
  const wasSettingsOpenRef = useRef(false)
  useEffect(() => api.onOpenSettings(() => toggleSettings()), [toggleSettings])

  // xterm's helper textarea stops keydown propagation in bubble phase; intercept Cmd/Ctrl+, in capture phase.
  // Under Tauri on macOS the native menu owns CmdOrCtrl+, and emits `host://open-settings`, so skip the
  // renderer capture there to avoid a double toggle (Windows/Linux Tauri builds have no menu).
  useEffect(() => {
    if (shouldDeferSettingsShortcutToNativeMenu(isTauriRuntime(), getHostBridgeOrNull()?.platform))
      return
    const onKeyDownCapture = (event: KeyboardEvent) => {
      if (!isSettingsShortcut(event)) return
      if (!settingsOpen && hasOpenOverlayLayer()) return
      event.preventDefault()
      event.stopPropagation()
      if (!event.repeat) toggleSettings()
    }
    window.addEventListener('keydown', onKeyDownCapture, true)
    return () => window.removeEventListener('keydown', onKeyDownCapture, true)
  }, [settingsOpen, toggleSettings])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!settingsOpen || event.key !== 'Escape' || event.defaultPrevented) return
      if (isImeComposingKey(event) || hasOpenOverlayLayer()) return
      event.preventDefault()
      requestCloseSettings()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [settingsOpen, requestCloseSettings])

  useEffect(() => {
    if (wasSettingsOpenRef.current && !settingsOpen) {
      focusWorkspaceTarget(settingsGearRef.current)
    }
    wasSettingsOpenRef.current = settingsOpen
  }, [settingsOpen, settingsGearRef])
}

export const useSettingsView = () => {
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId>('general')
  const [settingsFormDirty, setSettingsFormDirty] = useState(false)
  const [pendingSettingsExit, setPendingSettingsExit] = useState<(() => void) | null>(null)
  const pendingSettingsExitRef = useRef<(() => void) | null>(null)
  const settingsGearRef = useRef<HTMLButtonElement | null>(null)

  const openSettings = useCallback((section: SettingsSectionId = 'general') => {
    pendingSettingsExitRef.current = null
    setPendingSettingsExit(null)
    setSettingsSection(section)
    setSettingsOpen(true)
  }, [])

  const closeSettings = useCallback(() => {
    setSettingsFormDirty(false)
    setSettingsOpen(false)
  }, [])

  const requestCloseSettings = useCallback(
    (afterClose?: () => void) => {
      if (settingsFormDirty) {
        const action = () => {
          closeSettings()
          afterClose?.()
        }
        pendingSettingsExitRef.current = action
        setPendingSettingsExit(() => action)
        return
      }
      closeSettings()
      afterClose?.()
    },
    [settingsFormDirty, closeSettings]
  )

  const toggleSettings = useCallback(() => {
    if (settingsOpen) requestCloseSettings()
    else openSettings('general')
  }, [settingsOpen, requestCloseSettings, openSettings])

  const confirmSettingsExit = useCallback(() => {
    const action = pendingSettingsExitRef.current
    pendingSettingsExitRef.current = null
    setPendingSettingsExit(null)
    action?.()
  }, [])

  const cancelSettingsExit = useCallback(() => {
    pendingSettingsExitRef.current = null
    setPendingSettingsExit(null)
  }, [])

  useSettingsShortcuts(settingsOpen, settingsGearRef, toggleSettings, requestCloseSettings)

  return useMemo(
    () => ({
      settingsOpen,
      settingsSection,
      setSettingsSection,
      setSettingsFormDirty,
      hasPendingSettingsExit: pendingSettingsExit !== null,
      settingsGearRef,
      openSettings,
      requestCloseSettings,
      toggleSettings,
      confirmSettingsExit,
      cancelSettingsExit,
    }),
    [
      settingsOpen,
      settingsSection,
      pendingSettingsExit,
      openSettings,
      requestCloseSettings,
      toggleSettings,
      confirmSettingsExit,
      cancelSettingsExit,
    ]
  )
}
