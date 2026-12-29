import { useCallback, useEffect, useRef } from 'react'

/**
 * IME composition lifecycle for the rich composer. `resetComposition` clears every ref so callers
 * can recover when the browser never delivers `compositionend` (blur, node switch, read-only).
 */
export const useComposerIme = (editable: boolean) => {
  const composingRef = useRef(false)
  const composingEnterSeenRef = useRef(false)
  const confirmEnterPendingRef = useRef(false)
  const lastCompositionEndAtRef = useRef<number | null>(null)
  const resetComposition = useCallback(() => {
    composingRef.current = false
    composingEnterSeenRef.current = false
    confirmEnterPendingRef.current = false
    lastCompositionEndAtRef.current = null
  }, [])
  // An approval prompt or session fault flips contentEditable off mid-composition, and browsers do
  // not reliably emit `compositionend` then; without this reset Enter would stay swallowed.
  useEffect(() => {
    if (!editable) resetComposition()
  }, [editable, resetComposition])
  return {
    composingRef,
    composingEnterSeenRef,
    confirmEnterPendingRef,
    lastCompositionEndAtRef,
    resetComposition,
  }
}
