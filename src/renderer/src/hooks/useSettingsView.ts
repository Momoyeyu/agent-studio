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
import {
  consumePendingSettingsSection,
  subscribeSettingsSectionRequests,
} from '../settings-nav-store.ts'
import { focusWorkspaceAfterSettings, hasOpenWorkspacePopup } from '../view-focus.ts'

const useSettingsShortcuts = (
  settingsOpen: boolean,
  settingsGearRef: RefObject<HTMLButtonElement | null>,
  toggleSettings: () => void,
  requestCloseSettings: () => void
) => {
  const wasSettingsOpenRef = useRef(false)
  useEffect(() => api.onOpenSettings(() => toggleSettings()), [toggleSettings])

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

interface SettingsSectionNavDeps {
  isDirty: () => boolean
  openSection: (section: SettingsSectionId) => void
  requestClose: (afterClose: () => void) => void
}

const useSettingsSectionRequests = (depsRef: { current: SettingsSectionNavDeps }) => {
  useEffect(() => {
    const consume = () => {
      consumePendingSettingsSection({
        isDirty: () => depsRef.current.isDirty(),
        openSection: (section) => depsRef.current.openSection(section),
        requestClose: (afterClose) => depsRef.current.requestClose(afterClose),
      })
    }
    consume()
    return subscribeSettingsSectionRequests(consume)
  }, [depsRef])
}

const useSettingsPanelState = (settingsOpen: boolean, setSettingsOpen: (open: boolean) => void) => {
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId>('general')
  const [settingsVisit, setSettingsVisit] = useState(0)
  const [archivedTaskTarget, setArchivedTaskTarget] = useState<{ taskId: string } | null>(null)
  const [settingsFormDirty, setSettingsFormDirty] = useState(false)
  const [pendingSettingsExit, setPendingSettingsExit] = useState<(() => void) | null>(null)
  const pendingSettingsExitRef = useRef<(() => void) | null>(null)

  const openSettings = useCallback(
    (section: SettingsSectionId = 'general') => {
      pendingSettingsExitRef.current = null
      setPendingSettingsExit(null)
      setSettingsSection(section)
      setArchivedTaskTarget(null)
      setSettingsVisit((current) => current + 1)
      setSettingsOpen(true)
    },
    [setSettingsOpen]
  )

  const closeSettings = useCallback(() => {
    setSettingsFormDirty(false)
    setSettingsOpen(false)
  }, [setSettingsOpen])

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

  return useMemo(
    () => ({
      settingsSection,
      settingsVisit,
      archivedTaskTarget,
      settingsFormDirty,
      setSettingsSection,
      setSettingsFormDirty,
      hasPendingSettingsExit: pendingSettingsExit !== null,
      openSettings,
      openArchivedTask,
      requestCloseSettings,
      toggleSettings,
      confirmSettingsExit,
      cancelSettingsExit,
    }),
    [
      settingsSection,
      settingsVisit,
      archivedTaskTarget,
      settingsFormDirty,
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

export const useSettingsView = () => {
  const [settingsOpen, setSettingsOpen] = useState(false)
  const panel = useSettingsPanelState(settingsOpen, setSettingsOpen)
  const settingsGearRef = useRef<HTMLButtonElement | null>(null)
  const navDeps = useRef({
    isDirty: () => panel.settingsFormDirty,
    openSection: panel.openSettings,
    requestClose: panel.requestCloseSettings,
  })
  navDeps.current = {
    isDirty: () => panel.settingsFormDirty,
    openSection: panel.openSettings,
    requestClose: panel.requestCloseSettings,
  }
  useSettingsSectionRequests(navDeps)
  useSettingsShortcuts(
    settingsOpen,
    settingsGearRef,
    panel.toggleSettings,
    panel.requestCloseSettings
  )
  return useMemo(
    () => ({
      settingsOpen,
      settingsGearRef,
      settingsSection: panel.settingsSection,
      settingsVisit: panel.settingsVisit,
      archivedTaskTarget: panel.archivedTaskTarget,
      setSettingsSection: panel.setSettingsSection,
      setSettingsFormDirty: panel.setSettingsFormDirty,
      hasPendingSettingsExit: panel.hasPendingSettingsExit,
      openSettings: panel.openSettings,
      openArchivedTask: panel.openArchivedTask,
      requestCloseSettings: panel.requestCloseSettings,
      toggleSettings: panel.toggleSettings,
      confirmSettingsExit: panel.confirmSettingsExit,
      cancelSettingsExit: panel.cancelSettingsExit,
    }),
    [settingsOpen, panel]
  )
}
