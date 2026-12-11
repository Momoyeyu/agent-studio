import { useEffect, useState } from 'react'

interface WindowControlsOverlay extends EventTarget {
  visible: boolean
  getTitlebarAreaRect: () => DOMRect
}

const getOverlay = (): WindowControlsOverlay | undefined =>
  (navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlay }).windowControlsOverlay

const readTitlebarInset = (): number => {
  const overlay = getOverlay()
  if (!overlay?.visible) return 0
  return Math.max(0, Math.round(window.innerWidth - overlay.getTitlebarAreaRect().right))
}

// Windows draws native caption buttons only while unmaximized; WCO reports their exact width.
export const useTitlebarInset = (): number => {
  const [inset, setInset] = useState(readTitlebarInset)

  useEffect(() => {
    const overlay = getOverlay()
    if (!overlay) return
    const update = () => setInset(readTitlebarInset())
    update()
    overlay.addEventListener('geometrychange', update)
    window.addEventListener('resize', update)
    return () => {
      overlay.removeEventListener('geometrychange', update)
      window.removeEventListener('resize', update)
    }
  }, [])

  return inset
}
