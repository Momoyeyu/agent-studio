import { useRef } from 'react'
import { createImeCompositionTracker, type ImeCompositionTracker } from './ime-guard.ts'

/**
 * Stable per-component IME tracker for element/form-scoped inputs (`onCompositionStart`,
 * `onCompositionEnd`, `isImeKey`). Uses no global listeners; state dies with the component.
 */
export const useImeCompositionGuard = (): ImeCompositionTracker => {
  const trackerRef = useRef<ImeCompositionTracker | null>(null)
  trackerRef.current ??= createImeCompositionTracker()
  return trackerRef.current
}
