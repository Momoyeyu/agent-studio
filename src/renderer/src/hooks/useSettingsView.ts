import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api.ts'
import {
  getHostBridgeOrNull,
  shouldCaptureSettingsShortcut,
  shouldDeferSettingsShortcutToNativeMenu,
} from '../bridge/runtime.ts'
import {
  attachCompositionEndListener,
  createImeCompositionTracker,
} from '../components/ime-guard.ts'
import type { SettingsSectionId } from '../components/settings/settings-sections.ts'
import { focusWorkspaceAfterSettings, hasOpenWorkspacePopup } from '../view-focus.ts'

const useSettingsShortcuts = (
  settingsOpen: boolean,
  settingsGearRef: RefObject<HTMLButtonElement | null>,
  toggleSettings: () => void,
  requestCloseSettings: () => void
) => {
  const wasSettingsOpenRef = useRef(false)
  useEffect(() => api.onOpenSettings(() => toggleSettings()), [toggleSettings])

  // xterm's helper textarea stops keydown propagation in bubble phase; intercept Cmd/Ctrl+, in capture phase.
  // On macOS the native menu owns Cmd+, and emits `host://open-settings`, so only Cmd+, is skipped here
  // (Ctrl+, stays captured); Windows/Linux capture both.
  useEffect(() => {
    const deferCmdToNativeMenu = shouldDeferSettingsShortcutToNativeMenu(
      getHostBridgeOrNull()?.platform
    )
    const onKeyDownCapture = (event: KeyboardEvent) => {
      if (!shouldCaptureSettingsShortcut(event, deferCmdToNativeMenu)) return
      if (!settingsOpen && hasOpenWorkspacePopup()) return
      event.preventDefault()
      event.stopPropagation()
      if (!event.repeat) toggleSettings()
    }
    window.addEventListener('keydown', onKeyDownCapture, true)
    return () => window.removeEventListener('keydown', onKeyDownCapture, true)
  }, [settingsOpen, toggleSettings])

  // Attached only while Settings is open so no global listeners linger. `requestCloseSettings` changes
  // identity when the form dirty flag flips (e.g. first IME keystroke), so read it via ref and keep the
  // tracker alive across dirty toggles.
  const requestCloseRef = useRef(requestCloseSettings)
  requestCloseRef.current = requestCloseSettings
  useEffect(() => {
    if (!settingsOpen) return
    const ime = createImeCompositionTracker()
    const detachIme = attachCompositionEndListener(window, ime)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (ime.isImeKey(event) || hasOpenWorkspacePopup()) return
      event.preventDefault()
      requestCloseRef.current()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      detachIme()
    }
  }, [settingsOpen])

  useEffect(() => {
    if (wasSettingsOpenRef.current && !settingsOpen) {
      focusWorkspaceAfterSettings(settingsGearRef.current)
    }
    wasSettingsOpenRef.current = settingsOpen
  }, [settingsOpen, settingsGearRef])
}

export const useSettingsView = () => {
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId>('general')
  const [settingsVisit, setSettingsVisit] = useState(0)
  const [archivedTaskTarget, setArchivedTaskTarget] = useState<{ taskId: string } | null>(null)
  const [settingsFormDirty, setSettingsFormDirty] = useState(false)
  const [pendingSettingsExit, setPendingSettingsExit] = useState<(() => void) | null>(null)
  const pendingSettingsExitRef = useRef<(() => void) | null>(null)
  const settingsGearRef = useRef<HTMLButtonElement | null>(null)

  const openSettings = useCallback((section: SettingsSectionId = 'general') => {
    pendingSettingsExitRef.current = null
    setPendingSettingsExit(null)
    setSettingsSection(section)
    setArchivedTaskTarget(null)
    setSettingsVisit((current) => current + 1)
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

  const openArchivedTask = useCallback(
    (taskId: string) => {
      requestCloseSettings(() => {
        openSettings('archived-tasks')
        setArchivedTaskTarget({ taskId })
      })
    },
    [openSettings, requestCloseSettings]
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
      settingsVisit,
      archivedTaskTarget,
      setSettingsSection,
      setSettingsFormDirty,
      hasPendingSettingsExit: pendingSettingsExit !== null,
      settingsGearRef,
      openSettings,
      openArchivedTask,
      requestCloseSettings,
      toggleSettings,
      confirmSettingsExit,
      cancelSettingsExit,
    }),
    [
      settingsOpen,
      settingsSection,
      settingsVisit,
      archivedTaskTarget,
      pendingSettingsExit,
      openSettings,
      openArchivedTask,
      requestCloseSettings,
      toggleSettings,
      confirmSettingsExit,
      cancelSettingsExit,
    ]
  )
}
