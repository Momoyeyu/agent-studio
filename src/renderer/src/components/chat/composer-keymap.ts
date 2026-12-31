import {
  cursorCharLeft,
  cursorCharRight,
  cursorDocEnd,
  cursorDocStart,
  cursorGroupLeft,
  cursorGroupRight,
  cursorLineBoundaryBackward,
  cursorLineBoundaryForward,
  cursorLineBoundaryLeft,
  cursorLineBoundaryRight,
  cursorLineDown,
  cursorLineEnd,
  cursorLineStart,
  cursorLineUp,
  cursorPageDown,
  cursorPageUp,
  deleteCharBackward,
  deleteCharForward,
  deleteGroupBackward,
  deleteGroupForward,
  deleteLineBoundaryBackward,
  deleteLineBoundaryForward,
  isolateHistory,
  selectAll,
  selectCharLeft,
  selectCharRight,
  selectDocEnd,
  selectDocStart,
  selectGroupLeft,
  selectGroupRight,
  selectLineBoundaryBackward,
  selectLineBoundaryForward,
  selectLineBoundaryLeft,
  selectLineBoundaryRight,
  selectLineDown,
  selectLineEnd,
  selectLineStart,
  selectLineUp,
  selectPageDown,
  selectPageUp,
} from '@codemirror/commands'
import type { EditorView, KeyBinding } from '@codemirror/view'
import { isImeComposingKey, isWithinImeCompositionGrace } from '../ime-guard.ts'
import { isSendNowShortcut } from './composer-action.ts'

// Always inserts exactly one literal newline (no Markdown list continuation or auto-indent).
export const insertLiteralNewline = (view: EditorView) => {
  const main = view.state.selection.main
  view.dispatch({
    changes: { from: main.from, to: main.to, insert: '\n' },
    selection: { anchor: main.from + 1 },
    annotations: isolateHistory.of('full'),
    userEvent: 'input',
    scrollIntoView: true,
  })
}

// Trimmed editing/navigation keymap (no defaultKeymap: avoids syntax/indent/comment packs and
// never binds Escape, Cmd/Ctrl+Enter, Tab, or Enter).
export const composerNavigationKeymap: KeyBinding[] = [
  { key: 'ArrowLeft', run: cursorCharLeft, shift: selectCharLeft, preventDefault: true },
  { mac: 'Ctrl-b', run: cursorCharLeft, shift: selectCharLeft },
  {
    key: 'Mod-ArrowLeft',
    mac: 'Alt-ArrowLeft',
    run: cursorGroupLeft,
    shift: selectGroupLeft,
    preventDefault: true,
  },
  {
    mac: 'Cmd-ArrowLeft',
    run: cursorLineBoundaryLeft,
    shift: selectLineBoundaryLeft,
    preventDefault: true,
  },
  { key: 'ArrowRight', run: cursorCharRight, shift: selectCharRight, preventDefault: true },
  { mac: 'Ctrl-f', run: cursorCharRight, shift: selectCharRight },
  {
    key: 'Mod-ArrowRight',
    mac: 'Alt-ArrowRight',
    run: cursorGroupRight,
    shift: selectGroupRight,
    preventDefault: true,
  },
  {
    mac: 'Cmd-ArrowRight',
    run: cursorLineBoundaryRight,
    shift: selectLineBoundaryRight,
    preventDefault: true,
  },
  { key: 'ArrowUp', run: cursorLineUp, shift: selectLineUp, preventDefault: true },
  { mac: 'Ctrl-p', run: cursorLineUp, shift: selectLineUp },
  { mac: 'Cmd-ArrowUp', run: cursorDocStart, shift: selectDocStart },
  { key: 'ArrowDown', run: cursorLineDown, shift: selectLineDown, preventDefault: true },
  { mac: 'Ctrl-n', run: cursorLineDown, shift: selectLineDown },
  { mac: 'Cmd-ArrowDown', run: cursorDocEnd, shift: selectDocEnd },
  { mac: 'Ctrl-a', run: cursorLineStart, shift: selectLineStart },
  { mac: 'Ctrl-e', run: cursorLineEnd, shift: selectLineEnd },
  {
    key: 'Home',
    run: cursorLineBoundaryBackward,
    shift: selectLineBoundaryBackward,
    preventDefault: true,
  },
  {
    key: 'End',
    run: cursorLineBoundaryForward,
    shift: selectLineBoundaryForward,
    preventDefault: true,
  },
  { key: 'Mod-Home', run: cursorDocStart, shift: selectDocStart },
  { key: 'Mod-End', run: cursorDocEnd, shift: selectDocEnd },
  { key: 'PageUp', run: cursorPageUp, shift: selectPageUp },
  { key: 'PageDown', run: cursorPageDown, shift: selectPageDown },
  { key: 'Mod-a', run: selectAll },
  { key: 'Backspace', run: deleteCharBackward, shift: deleteCharBackward, preventDefault: true },
  { key: 'Delete', run: deleteCharForward, preventDefault: true },
  {
    key: 'Mod-Backspace',
    mac: 'Alt-Backspace',
    run: deleteGroupBackward,
    preventDefault: true,
  },
  { key: 'Mod-Delete', mac: 'Alt-Delete', run: deleteGroupForward, preventDefault: true },
  { mac: 'Mod-Backspace', run: deleteLineBoundaryBackward, preventDefault: true },
  { mac: 'Mod-Delete', run: deleteLineBoundaryForward, preventDefault: true },
]

export interface ImeGuardState {
  composing: boolean
  enterSeenDuringComposition: boolean
  confirmEnterPending: boolean
  lastCompositionEndAt: number | null
}

export const createImeGuardState = (): ImeGuardState => ({
  composing: false,
  enterSeenDuringComposition: false,
  confirmEnterPending: false,
  lastCompositionEndAt: null,
})

export const startImeComposition = (state: ImeGuardState) => {
  state.composing = true
  state.enterSeenDuringComposition = false
  state.confirmEnterPending = false
}

export const endImeComposition = (state: ImeGuardState, now = Date.now()) => {
  // Late compositionend after a blur reset (or duplicates) must not arm/extend the Enter guard.
  if (!state.composing) return
  state.confirmEnterPending = !state.enterSeenDuringComposition
  state.lastCompositionEndAt = now
  state.composing = false
  state.enterSeenDuringComposition = false
}

export const resetImeComposition = (state: ImeGuardState) => {
  state.composing = false
  state.enterSeenDuringComposition = false
  state.confirmEnterPending = false
  state.lastCompositionEndAt = null
}

export type EnterKeyDecision =
  | 'ime-handled'
  | 'swallow-late-confirm-enter'
  | 'check-picker-then-submit'

export interface EnterDecisionContext {
  isPickerKeyHandled: (event: KeyboardEvent) => boolean
  now?: number
}

// Preserves the composer's IME Enter contract: composition Enter belongs to the IME (never
// prevented/sent), one late candidate-confirm Enter within the grace window is swallowed, and
// anything else defers to the mention popup before send/send-now routing.
export const decideEnterKey = (
  event: KeyboardEvent,
  ime: ImeGuardState,
  context: EnterDecisionContext
): EnterKeyDecision => {
  const now = context.now ?? Date.now()
  if (isImeComposingKey(event, { composing: ime.composing })) {
    ime.enterSeenDuringComposition = true
    return 'ime-handled'
  }
  const withinGrace = isWithinImeCompositionGrace(ime.lastCompositionEndAt, now)
  const isBareEnter = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
  if (isBareEnter && ime.confirmEnterPending) {
    ime.confirmEnterPending = false
    if (withinGrace) return 'swallow-late-confirm-enter'
  }
  return 'check-picker-then-submit'
}

export const isWithinImeGraceForKey = (
  event: KeyboardEvent,
  ime: ImeGuardState,
  now = Date.now()
): boolean =>
  event.key !== 'Enter' &&
  !isImeComposingKey(event, { composing: ime.composing }) &&
  isWithinImeCompositionGrace(ime.lastCompositionEndAt, now)

export const resolveSubmitAction = ({
  event,
  hasVoiceActivity,
  canSend,
  canSendNow,
}: {
  event: KeyboardEvent
  hasVoiceActivity: boolean
  canSend: boolean
  canSendNow: boolean
}): 'voice-blocked' | 'send-now' | 'send' | 'none' => {
  if (event.altKey || event.shiftKey) return 'none'
  if (hasVoiceActivity) return 'voice-blocked'
  if (canSendNow && isSendNowShortcut(event)) return 'send-now'
  if (canSend) return 'send'
  return 'none'
}
