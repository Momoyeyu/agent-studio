import { useCallback, useEffect, useRef, useState } from 'react'
import {
  type ReportsPanelMode,
  resolveReportsDragWidth,
  shouldSnapOverlayToDocked,
} from '../reports-layout.ts'
import { REPORTS_PANEL_MAX_WIDTH, REPORTS_PANEL_MIN_WIDTH } from '../reports-types.ts'

export const useReportsPanelResize = ({
  dockedWidth,
  maxDockedWidth = REPORTS_PANEL_MAX_WIDTH,
  maxWidth,
  setDockedWidth,
  overlayWidth,
  setOverlayWidth,
  overlayOpen,
  setOverlayOpen,
  exitOverlay,
}: {
  dockedWidth: number
  maxDockedWidth?: number
  maxWidth: number
  setDockedWidth: (width: number) => void
  overlayWidth: number
  setOverlayWidth: (width: number) => void
  overlayOpen: boolean
  setOverlayOpen: (open: boolean) => void
  exitOverlay: () => void
}) => {
  const [resizing, setResizing] = useState(false)
  const maxWidthRef = useRef(maxWidth)
  maxWidthRef.current = maxWidth
  const stopRef = useRef<(() => void) | null>(null)
  useEffect(() => () => stopRef.current?.(), [])

  const startResize = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      event.preventDefault()
      stopRef.current?.()
      const startX = event.clientX
      let mode: ReportsPanelMode = overlayOpen ? 'overlay' : 'docked'
      let currentWidth = overlayOpen ? overlayWidth : Math.min(dockedWidth, maxDockedWidth)
      const startWidth = currentWidth
      const startDockedWidth = dockedWidth
      const prevCursor = document.body.style.cursor
      const prevUserSelect = document.body.style.userSelect
      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'
      setResizing(true)

      const onMove = (moveEvent: PointerEvent) => {
        const rawWidth = startWidth + (startX - moveEvent.clientX)
        const next = resolveReportsDragWidth(
          mode,
          rawWidth,
          REPORTS_PANEL_MIN_WIDTH,
          maxWidthRef.current
        )
        if (next.mode === 'overlay' && mode === 'docked') {
          mode = 'overlay'
          // Undo intermediate docked widths from this drag so the overlay spacer matches the
          // pre-drag docked slot and the terminal never stays squeezed or jumps on exit.
          setDockedWidth(startDockedWidth)
          setOverlayOpen(true)
        }
        currentWidth = next.width
        if (mode === 'overlay') setOverlayWidth(next.width)
        else setDockedWidth(Math.min(next.width, maxDockedWidth))
      }
      const stop = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', stop)
        window.removeEventListener('pointercancel', stop)
        document.body.style.cursor = prevCursor
        document.body.style.userSelect = prevUserSelect
        setResizing(false)
        stopRef.current = null
        if (
          mode === 'overlay' &&
          currentWidth !== startWidth &&
          shouldSnapOverlayToDocked(currentWidth)
        )
          exitOverlay()
      }
      stopRef.current = stop
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', stop)
      window.addEventListener('pointercancel', stop)
    },
    [
      overlayOpen,
      overlayWidth,
      dockedWidth,
      maxDockedWidth,
      setDockedWidth,
      setOverlayWidth,
      setOverlayOpen,
      exitOverlay,
    ]
  )

  return { resizing, startResize }
}
