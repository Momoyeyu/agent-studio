import { isolateHistory } from '@codemirror/commands'
import { EditorView } from '@codemirror/view'
import { isImeComposingKey } from '../ime-guard.ts'
import {
  decideEnterKey,
  endImeComposition,
  type ImeGuardState,
  insertLiteralNewline,
  isWithinImeGraceForKey,
  resetImeComposition,
  resolveSubmitAction,
  startImeComposition,
} from './composer-keymap.ts'
import { toggleTaskEdit } from './composer-md-widgets.ts'
import type { ComposerMentionController } from './composer-mention.ts'
import { handleComposerCopy, handleComposerCut, handleComposerPaste } from './composer-ref-chips.ts'
import type { ChipDisplayResolver } from './composer-ref-clipboard.ts'
import { hasVisibleVoicePreview } from './composer-voice-state.ts'

export const composerSubmitActionOf = ({
  hasVoiceSession,
  view,
  canSend,
  canSendNow,
  event,
}: {
  hasVoiceSession: boolean
  view: EditorView
  canSend: boolean
  canSendNow: boolean
  event: KeyboardEvent
}) =>
  resolveSubmitAction({
    event,
    hasVoiceActivity: hasVoiceSession || hasVisibleVoicePreview(view.state),
    canSend,
    canSendNow,
  })

export interface ComposerDomHandlerContext {
  getIme: () => ImeGuardState
  canEdit: () => boolean
  canPasteImage: () => boolean
  canSend: () => boolean
  canSendNow: () => boolean
  hasActiveVoiceSession: () => boolean
  getMention: () => Pick<
    ComposerMentionController,
    'handlePickerKey' | 'closePicker' | 'resetDismissed' | 'updateTrigger'
  > | null
  resolveChipDisplay: ChipDisplayResolver
  onPasteImage: () => void
  onSend: () => void
  onSendNow: () => void
  onVoiceBlocked?: () => void
  onCompositionSettled: () => void
  onFlushVoice: () => void
  onMarkComposing: (composing: boolean) => void
  onClearHover: () => void
}

// Returns true only when this editor handled the Enter key (send/send-now/block/swallow).
export const routeComposerEnterKey = (
  event: KeyboardEvent,
  view: EditorView,
  ctx: ComposerDomHandlerContext
): boolean => {
  const ime = ctx.getIme()
  if (isImeComposingKey(event, { composing: ime.composing })) {
    ime.enterSeenDuringComposition = true
    return false
  }
  if (!ctx.canEdit()) {
    if (event.shiftKey || event.altKey) return false
    event.preventDefault()
    return true
  }
  const decision = decideEnterKey(event, ime, {
    isPickerKeyHandled: (e) => Boolean(ctx.getMention()?.handlePickerKey(e)),
  })
  if (decision === 'ime-handled') return false
  if (decision === 'swallow-late-confirm-enter') {
    event.preventDefault()
    return true
  }
  if (!event.altKey && ctx.getMention()?.handlePickerKey(event)) return true
  if (event.shiftKey) {
    event.preventDefault()
    insertLiteralNewline(view)
    return true
  }
  if (event.altKey) return false
  event.preventDefault()
  const action = composerSubmitActionOf({
    hasVoiceSession: ctx.hasActiveVoiceSession(),
    view,
    canSend: ctx.canSend(),
    canSendNow: ctx.canSendNow(),
    event,
  })
  if (action === 'voice-blocked') ctx.onVoiceBlocked?.()
  else if (action === 'send-now') ctx.onSendNow()
  else if (action === 'send') ctx.onSend()
  return true
}

const settleComposition = (ctx: ComposerDomHandlerContext) => {
  endImeComposition(ctx.getIme())
  queueMicrotask(() => {
    if (ctx.getIme().composing) return
    ctx.onCompositionSettled()
  })
}

export const handleComposerBlur = (ctx: ComposerDomHandlerContext) => {
  ctx.getMention()?.closePicker()
  ctx.onClearHover()
  // Ending IME tracking on blur matches the previous composer (no stale confirm guard on refocus,
  // no re-arm from a late compositionend); deferred voice writes still settle.
  const wasComposing = ctx.getIme().composing
  resetImeComposition(ctx.getIme())
  if (wasComposing) {
    ctx.onCompositionSettled()
    return
  }
  ctx.onFlushVoice()
}

export const createComposerDomHandlers = (ctx: ComposerDomHandlerContext) =>
  EditorView.domEventHandlers({
    keydown: (event, view) => {
      const ime = ctx.getIme()
      if (event.key === 'Enter') return routeComposerEnterKey(event, view, ctx)
      if (event.key === 'Escape' && isImeComposingKey(event, { composing: ime.composing })) {
        return false
      }
      if (!ctx.canEdit()) return false
      if (isWithinImeGraceForKey(event, ime)) return false
      return ctx.getMention()?.handlePickerKey(event) ?? false
    },
    compositionstart: () => {
      startImeComposition(ctx.getIme())
      ctx.getMention()?.closePicker()
      ctx.onClearHover()
      ctx.onMarkComposing(true)
      return false
    },
    compositionend: () => {
      settleComposition(ctx)
      return false
    },
    blur: () => handleComposerBlur(ctx),
    paste: (event, view) => {
      const handled = handleComposerPaste(event, view, {
        canEdit: ctx.canEdit(),
        canPasteImage: ctx.canPasteImage(),
        onPasteImage: ctx.onPasteImage,
      })
      if (handled && ctx.canEdit()) ctx.getMention()?.resetDismissed()
      return handled
    },
    copy: (event, view) => handleComposerCopy(event, view, ctx.resolveChipDisplay),
    cut: (event, view) => handleComposerCut(event, view, ctx.resolveChipDisplay, ctx.canEdit()),
    mousedown: (event, view) => {
      if (!ctx.canEdit()) return false
      const target = event.target instanceof Element ? event.target : null
      const taskEl = target?.closest<HTMLElement>('[data-composer-widget="task"]')
      if (!taskEl) return false
      event.preventDefault()
      const edit = toggleTaskEdit(
        view.state.doc.toString(),
        Number(taskEl.dataset.markerFrom),
        Number(taskEl.dataset.markerTo)
      )
      if (!edit) return false
      view.dispatch({
        changes: edit,
        annotations: [isolateHistory.of('full')],
        userEvent: 'input',
      })
      view.focus()
      return true
    },
    scroll: () => {
      ctx.onClearHover()
      return false
    },
  })
