import type * as React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

export interface UsePanelWidthOptions {
  storageKey: string
  defaultWidth: number
  min: number
  max: number
  side: 'left' | 'right'
  parse?: (raw: string | null) => number
}

export const usePanelWidth = ({
  storageKey,
  defaultWidth,
  min,
  max,
  side,
  parse,
}: UsePanelWidthOptions) => {
  const clamp = useCallback(
    (value: number) =>
      Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : defaultWidth,
    [min, max, defaultWidth]
  )

  const [width, setWidth] = useState(() => {
    try {
      const raw = window.localStorage.getItem(storageKey)
      if (parse) return parse(raw)
      return raw ? clamp(Number(raw)) : defaultWidth
    } catch {
      return defaultWidth
    }
  })
  const [resizing, setResizing] = useState(false)
  const stopRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    try {
      window.localStorage.setItem(storageKey, String(width))
    } catch {
      // Storage may be unavailable in restricted contexts.
    }
  }, [storageKey, width])

  useEffect(() => () => stopRef.current?.(), [])

  const resetWidth = useCallback(() => setWidth(defaultWidth), [defaultWidth])

  const startResize = useCallback(
    (event: React.PointerEvent<HTMLDivElement>, startWidth = width, maxWidth = max) => {
      event.preventDefault()
      stopRef.current?.()
      const startX = event.clientX
      let displayedWidth = startWidth
      const prevCursor = document.body.style.cursor
      const prevUserSelect = document.body.style.userSelect
      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'
      setResizing(true)

      const onMove = (moveEvent: PointerEvent) => {
        const delta = side === 'right' ? moveEvent.clientX - startX : startX - moveEvent.clientX
        const nextWidth = Math.min(maxWidth, clamp(startWidth + delta))
        if (nextWidth === displayedWidth) return
        displayedWidth = nextWidth
        setWidth(nextWidth)
      }
      const stop = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', stop)
        window.removeEventListener('pointercancel', stop)
        document.body.style.cursor = prevCursor
        document.body.style.userSelect = prevUserSelect
        setResizing(false)
        stopRef.current = null
      }
      stopRef.current = stop
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', stop)
      window.addEventListener('pointercancel', stop)
    },
    [width, max, clamp, side]
  )

  return useMemo(
    () => ({ width, setWidth, resizing, startResize, resetWidth }),
    [width, resizing, startResize, resetWidth]
  )
}
