import { useEffect, useRef } from 'react'
import { shouldRestoreReportsOverlayOnEscape } from '../components/workspace-shortcuts.ts'

export const useReportsOverlay = ({
  overlay,
  onExitOverlay,
}: {
  overlay: boolean
  onExitOverlay: () => void
}) => {
  const panelRef = useRef<HTMLElement | null>(null)
  const wasOverlayRef = useRef(false)

  useEffect(() => {
    const entered = overlay && !wasOverlayRef.current
    wasOverlayRef.current = overlay
    const panel = panelRef.current
    // Dragging the divider or clicking Maximize2 on macOS keeps focus in xterm; without
    // moving focus into the drawer, Escape would reach the PTY instead of closing it.
    if (!entered || !panel || panel.contains(document.activeElement)) return
    panel.focus({ preventScroll: true })
  }, [overlay])

  useEffect(() => {
    if (!overlay) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]')) return
      if (!shouldRestoreReportsOverlayOnEscape(event, event.target)) return
      event.preventDefault()
      onExitOverlay()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [overlay, onExitOverlay])

  return panelRef
}
