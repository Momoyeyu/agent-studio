import type { NodeViewKind } from '../../shared/diff-types.ts'

export interface ViewFocusElement {
  disabled?: boolean
  isConnected?: boolean
  focus: (options?: FocusOptions) => void
  closest?: (selector: string) => unknown
  getClientRects?: () => { length: number }
}

export interface ViewFocusRoot {
  querySelector: (selector: string) => ViewFocusElement | null
}

export const canFocusWorkspaceElement = (el: ViewFocusElement | null): el is ViewFocusElement => {
  if (!el || el.disabled || el.isConnected === false) return false
  if (el.closest?.('[hidden], [inert], [aria-hidden="true"], [data-chat-takeover]')) return false
  if (el.getClientRects && el.getClientRects().length === 0) return false
  return true
}

const WORKSPACE_POPUPS = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]'

export const hasOpenWorkspacePopup = (): boolean =>
  Array.from(document.querySelectorAll<HTMLElement>(WORKSPACE_POPUPS)).some(
    (popup) => popup.getAttribute('data-state') !== 'closed' && canFocusWorkspaceElement(popup)
  )

export const resolveViewFocusTarget = (
  root: ViewFocusRoot | null | undefined
): ViewFocusElement | null => {
  if (!root) return null
  const candidate = root.querySelector('[data-testid="chat-composer-input"]')
  if (canFocusWorkspaceElement(candidate)) return candidate
  const terminal = root.querySelector('textarea')
  return canFocusWorkspaceElement(terminal) ? terminal : null
}

export const focusWorkspaceAfterSettings = (fallback: ViewFocusElement | null): void => {
  if (hasOpenWorkspacePopup()) return
  const root = document.querySelector<HTMLElement>(
    '[data-workspace-view]:not([aria-hidden="true"])'
  )
  const target = resolveViewFocusTarget(root) ?? fallback
  if (canFocusWorkspaceElement(target)) target.focus({ preventScroll: true })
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
