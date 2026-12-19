import type { NodeViewKind } from '../../shared/diff-types.ts'

export interface ViewFocusElement {
  disabled?: boolean
  focus: () => void
  closest?: (selector: string) => unknown
  getClientRects?: () => { length: number }
}

export interface ViewFocusRoot {
  querySelector: (selector: string) => ViewFocusElement | null
}

export const isFocusableTextarea = (el: ViewFocusElement | null): el is ViewFocusElement => {
  if (!el || el.disabled) return false
  if (el.closest?.('[hidden], [aria-hidden="true"]')) return false
  if (el.getClientRects && el.getClientRects().length === 0) return false
  return true
}

export const resolveViewFocusTarget = (
  root: ViewFocusRoot | null | undefined
): ViewFocusElement | null => {
  if (!root) return null
  const fallback = root.querySelector('textarea')
  if (isFocusableTextarea(fallback)) return fallback
  const candidate = root.querySelector('[data-testid="chat-composer-input"]')
  return isFocusableTextarea(candidate) ? candidate : null
}

export interface SwitcherInputIntent {
  pointerDown: boolean
  keyNavigated: boolean
}

export const isPointerSwitchIntent = (intent: SwitcherInputIntent): boolean =>
  intent.pointerDown && !intent.keyNavigated

type ViewFocusListener = (view: NodeViewKind) => void
const focusListeners = new Set<ViewFocusListener>()

export const requestNodeViewFocus = (view: NodeViewKind): void => {
  for (const listener of focusListeners) listener(view)
}

export const onNodeViewFocusRequest = (listener: ViewFocusListener): (() => void) => {
  focusListeners.add(listener)
  return () => {
    focusListeners.delete(listener)
  }
}

export interface ScheduleViewFocusOptions {
  isCurrent: () => boolean
  getRoot: () => ViewFocusRoot | null
  syncTerminal?: () => void
  requestFrame?: (callback: () => void) => number
  cancelFrame?: (handle: number) => void
  maxFrames?: number
}

export const scheduleViewFocus = ({
  isCurrent,
  getRoot,
  syncTerminal,
  requestFrame = (callback) => requestAnimationFrame(() => callback()),
  cancelFrame = (handle) => cancelAnimationFrame(handle),
  maxFrames = 30,
}: ScheduleViewFocusOptions): (() => void) => {
  let cancelled = false
  let frameHandle: number | null = null
  let synced = false

  const attempt = (remaining: number) => {
    frameHandle = null
    if (cancelled || !isCurrent()) return
    if (!synced) {
      synced = true
      syncTerminal?.()
    }
    const target = resolveViewFocusTarget(getRoot())
    if (target) {
      if (isCurrent()) target.focus()
      return
    }
    if (remaining <= 0) return
    frameHandle = requestFrame(() => attempt(remaining - 1))
  }

  frameHandle = requestFrame(() => attempt(maxFrames))

  return () => {
    cancelled = true
    if (frameHandle !== null) cancelFrame(frameHandle)
  }
}
