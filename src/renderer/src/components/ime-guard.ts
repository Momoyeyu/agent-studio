import type { ImeCompositionTracker } from '../../../ui/ime-guard.ts'

export {
  createImeCompositionTracker,
  IME_COMPOSITION_GRACE_MS,
  type ImeComposingKeyOptions,
  type ImeCompositionTracker,
  type ImeKeyEventLike,
  isImeComposingKey,
  isWithinImeCompositionGrace,
} from '../../../ui/ime-guard.ts'

export const attachCompositionEndListener = (
  target: EventTarget,
  tracker: ImeCompositionTracker
): (() => void) => {
  const onStart = () => tracker.onCompositionStart()
  const onEnd = () => tracker.onCompositionEnd()
  target.addEventListener('compositionstart', onStart, { capture: true })
  target.addEventListener('compositionend', onEnd, { capture: true })
  return () => {
    target.removeEventListener('compositionstart', onStart, { capture: true })
    target.removeEventListener('compositionend', onEnd, { capture: true })
    tracker.reset()
  }
}
