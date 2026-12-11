import { useEffect, useState } from 'react'
import { api } from '../api.ts'
import { resolveTitlebarInset } from '../components/header-layout.ts'

interface WindowControlsOverlay extends EventTarget {
  visible: boolean
  getTitlebarAreaRect: () => DOMRect
}

const getOverlay = (): WindowControlsOverlay | undefined =>
  (navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlay }).windowControlsOverlay

const readWcoInset = (overlay: WindowControlsOverlay | undefined): number => {
  if (!overlay?.visible) return 0
  return Math.max(0, Math.round(window.innerWidth - overlay.getTitlebarAreaRect().right))
}

export const useTitlebarInset = (): number => {
  const [wcoInset, setWcoInset] = useState(() => readWcoInset(getOverlay()))

  useEffect(() => {
    const overlay = getOverlay()
    if (!overlay) return
    const update = () => setWcoInset(readWcoInset(overlay))
    update()
    overlay.addEventListener('geometrychange', update)
    window.addEventListener('resize', update)
    return () => {
      overlay.removeEventListener('geometrychange', update)
      window.removeEventListener('resize', update)
    }
  }, [])

  return resolveTitlebarInset(api.platform, wcoInset)
}
