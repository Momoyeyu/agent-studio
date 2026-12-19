import type { CompositionEventHandler } from 'react'
import { useEffect } from 'react'
import { useImeCompositionGuard } from '../../../ui/useImeCompositionGuard.ts'

export { useImeCompositionGuard } from '../../../ui/useImeCompositionGuard.ts'

/**
 * Form-level IME guard for implicit Enter submission: spread `formProps` on `<form>` (composition
 * events bubble from inputs) and early-return from `onSubmit` when `isBlocked()` is true. Pass `open`
 * for stay-mounted dialogs so closing resets any mid-composition state.
 */
export const useImeFormGuard = (open?: boolean) => {
  const ime = useImeCompositionGuard()
  useEffect(() => {
    if (open === false) ime.reset()
  }, [open, ime])
  const onCompositionStart: CompositionEventHandler = ime.onCompositionStart
  const onCompositionEnd: CompositionEventHandler = ime.onCompositionEnd
  return {
    formProps: { onCompositionStart, onCompositionEnd },
    isBlocked: ime.isComposingOrWithinGrace,
  }
}
