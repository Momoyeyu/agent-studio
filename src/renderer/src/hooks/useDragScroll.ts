import { type DragEvent, useCallback, useEffect, useRef } from 'react'

// WKWebView does not reliably scroll an overflow container during native drags.
// Use one row as the edge zone. Advance by elapsed time on high-refresh displays.
export const useDragScroll = (active: boolean) => {
  const frame = useRef(0)
  const speed = useRef(0)
  const stop = useCallback(() => {
    if (frame.current) cancelAnimationFrame(frame.current)
    frame.current = 0
  }, [])
  useEffect(() => {
    if (!active) stop()
    return stop
  }, [active, stop])

  const handleDragOver = (event: DragEvent<HTMLElement>) => {
    if (!active) return
    const list = event.currentTarget
    const { top, bottom } = list.getBoundingClientRect()
    const edge = Math.min(36, (bottom - top) / 2)
    const y = event.clientY
    speed.current = (Math.max(0, y - bottom + edge) - Math.max(0, top + edge - y)) * 0.025
    if (!speed.current) return stop()
    if (frame.current) return

    let last = performance.now()
    const tick = (now: number) => {
      const elapsed = Math.min(32, Math.max(0, now - last))
      last = now
      list.scrollTop += speed.current * elapsed
      const atTop = speed.current < 0 && list.scrollTop <= 0
      const atBottom = speed.current > 0 && list.scrollTop + list.clientHeight >= list.scrollHeight
      frame.current = atTop || atBottom ? 0 : requestAnimationFrame(tick)
    }
    frame.current = requestAnimationFrame(tick)
  }

  const handleDragLeave = (event: DragEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) stop()
  }
  return { onDragOverCapture: handleDragOver, onDragLeaveCapture: handleDragLeave }
}
