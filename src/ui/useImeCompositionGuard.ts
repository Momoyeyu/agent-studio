import { useRef } from 'react'
import { createImeCompositionTracker, type ImeCompositionTracker } from './ime-guard.ts'

export const useImeCompositionGuard = (): ImeCompositionTracker => {
  const trackerRef = useRef<ImeCompositionTracker | null>(null)
  trackerRef.current ??= createImeCompositionTracker()
  return trackerRef.current
}
