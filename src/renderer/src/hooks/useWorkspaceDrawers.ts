import { useEffect, useLayoutEffect, useRef } from 'react'
import {
  attachCompositionEndListener,
  createImeCompositionTracker,
} from '../components/ime-guard.ts'
import { shouldRestoreReportsOverlayOnEscape } from '../components/workspace-shortcuts.ts'
import { canFocusWorkspaceElement, hasOpenWorkspacePopup } from '../view-focus.ts'
import { resolveTopWorkspaceDrawer, type WorkspaceDrawer } from '../workspace-drawers.ts'

export const useTopWorkspaceDrawer = (
  diffOpen: boolean,
  diffOverlay: boolean,
  reportsOverlay: boolean,
  reportsRequest = 0
) => {
  const previous = useRef({
    diffOpen: false,
    reportsOverlay: false,
    reportsRequest,
    lastOpened: 'diff' as WorkspaceDrawer,
  })
  let lastOpened = previous.current.lastOpened
  if (diffOpen && !previous.current.diffOpen) lastOpened = 'diff'
  if (
    reportsOverlay &&
    (!previous.current.reportsOverlay || previous.current.reportsRequest !== reportsRequest)
  ) {
    lastOpened = 'reports'
  }
  useLayoutEffect(() => {
    previous.current = { diffOpen, reportsOverlay, reportsRequest, lastOpened }
  }, [diffOpen, reportsOverlay, reportsRequest, lastOpened])
  return resolveTopWorkspaceDrawer(diffOpen, diffOverlay, reportsOverlay, lastOpened)
}

export const useWorkspaceDrawerFocus = (active: boolean) => {
  const drawerRef = useRef<HTMLElement | null>(null)
  useEffect(() => {
    const drawer = drawerRef.current
    if (!active || !canFocusWorkspaceElement(drawer) || hasOpenWorkspacePopup()) return
    if (!drawer.contains(document.activeElement)) drawer.focus({ preventScroll: true })
  }, [active])
  return drawerRef
}

export const useWorkspaceDrawerEscape = (
  topDrawer: WorkspaceDrawer | null,
  closeDiff: () => void,
  restoreReports: () => void
): void => {
  useEffect(() => {
    if (!topDrawer) return
    const ime = createImeCompositionTracker()
    const detachIme = attachCompositionEndListener(window, ime)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || ime.isImeKey(event)) return
      if (hasOpenWorkspacePopup()) return
      const target = event.target as HTMLElement | null
      if (target?.closest?.('[data-diff-comment-editor]')) return
      if (topDrawer === 'reports' && !shouldRestoreReportsOverlayOnEscape(event, target)) return
      event.preventDefault()
      event.stopPropagation()
      if (event.repeat) return
      if (topDrawer === 'reports') restoreReports()
      else closeDiff()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      detachIme()
    }
  }, [topDrawer, closeDiff, restoreReports])
}
