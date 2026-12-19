export const IME_COMPOSITION_GRACE_MS = 100

export interface ImeKeyEventLike {
  isComposing?: boolean
  keyCode?: number
  key?: string
}

export interface ImeComposingKeyOptions {
  composing?: boolean
  lastCompositionEndAt?: number | null
  now?: number
  graceMs?: number
}

export const isWithinImeCompositionGrace = (
  lastCompositionEndAt: number | null | undefined,
  now: number = Date.now(),
  graceMs: number = IME_COMPOSITION_GRACE_MS
): boolean => {
  if (lastCompositionEndAt === null || lastCompositionEndAt === undefined) return false
  const elapsed = now - lastCompositionEndAt
  return elapsed >= 0 && elapsed < graceMs
}

/**
 * WebKit can dispatch the candidate-confirming keydown after `compositionend` with
 * `isComposing === false` and the real keyCode (Enter 13 / Escape 27), so callers that track
 * `compositionend` also get a short grace window.
 */
export const isImeComposingKey = (
  event: ImeKeyEventLike,
  options: ImeComposingKeyOptions = {}
): boolean => {
  if (event.isComposing || options.composing) return true
  if (event.keyCode === 229 || event.key === 'Process') return true
  return isWithinImeCompositionGrace(options.lastCompositionEndAt, options.now, options.graceMs)
}

export interface ImeCompositionTracker {
  readonly onCompositionStart: () => void
  readonly onCompositionEnd: () => void
  readonly reset: () => void
  readonly isImeKey: (event: ImeKeyEventLike) => boolean
}

/**
 * Tracks `compositionstart`/`compositionend` with a single clock (`now`, default `Date.now`) so
 * Enter/Esc handlers get both the in-composition flag and the 100ms post-`compositionend` grace.
 */
export const createImeCompositionTracker = (
  now: () => number = Date.now
): ImeCompositionTracker => {
  let composing = false
  let lastCompositionEndAt: number | null = null
  return {
    onCompositionStart: () => {
      composing = true
    },
    onCompositionEnd: () => {
      composing = false
      lastCompositionEndAt = now()
    },
    reset: () => {
      composing = false
      lastCompositionEndAt = null
    },
    isImeKey: (event) => isImeComposingKey(event, { composing, lastCompositionEndAt, now: now() }),
  }
}

/**
 * Capture-phase composition listeners on `target` (fires before bubble keydown handlers after
 * `compositionend`). Caller owns the lifetime: attach only while the overlay/editor is active and
 * invoke the returned cleanup on teardown.
 */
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
