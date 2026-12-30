import { useCallback, useEffect, useRef } from 'react'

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
