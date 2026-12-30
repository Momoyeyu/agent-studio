import type { CompositionEventHandler } from 'react'
import { useEffect } from 'react'
import { useImeCompositionGuard } from '../../../ui/useImeCompositionGuard.ts'

export { useImeCompositionGuard } from '../../../ui/useImeCompositionGuard.ts'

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
