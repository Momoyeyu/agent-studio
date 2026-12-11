import { useLayoutEffect, useState } from 'react'

export const observeElementWidth = (
  element: Element,
  onWidthChange: (width: number) => void
): (() => void) => {
  // contentRect matches @container inline-size, which measures the element's content box.
  const observer = new ResizeObserver(([entry]) => {
    if (entry) onWidthChange(entry.contentRect.width)
  })
  observer.observe(element)
  return () => observer.disconnect()
}

export const useElementWidth = (element: Element | null): number | null => {
  const [width, setWidth] = useState<number | null>(null)

  useLayoutEffect(() => {
    if (!element) return
    return observeElementWidth(element, setWidth)
  }, [element])

  return width
}
