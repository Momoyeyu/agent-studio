import {
  type ClipboardEvent,
  type CompositionEvent,
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
  useEffect,
} from 'react'
import type { ReferenceTarget } from '../../reference-tokens.ts'
import { isImeComposingKey, isWithinImeCompositionGrace } from '../ime-guard.ts'
import { isSendNowShortcut } from './composer-action.ts'
import { snapSelectionOutOfChips } from './composer-chip-guard-dom.ts'
import {
  copySelectionWithChips,
  cutSelectionWithChips,
  readClipboardSegments,
} from './composer-clipboard.ts'
import type { ComposerSegment } from './composer-doc.ts'
import { getHostSelectionRange, placeCaretAtEnd, readChipTarget } from './composer-dom.ts'
import type { HoveredChip } from './composer-handle.ts'
import type { MentionItem } from './mention-items.ts'

export const ensureSelectionInHost = (host: HTMLElement): void => {
  if (!getHostSelectionRange(host)) {
    placeCaretAtEnd(host)
    return
  }
  snapSelectionOutOfChips(host)
}

type LineBreakEvent = Pick<
  InputEvent,
  'inputType' | 'isComposing' | 'cancelable' | 'defaultPrevented' | 'preventDefault'
>

// In WebKit, insertText("\n") itself synchronously fires insertParagraph. Let
// the browser finish that native edit instead of starting another command.
export const createLineBreakHandler = (insert: () => void) => {
  let inserting = false
  return (event: LineBreakEvent) => {
    if (inserting || event.defaultPrevented || !event.cancelable || event.isComposing) return
    if (event.inputType !== 'insertParagraph' && event.inputType !== 'insertLineBreak') return
    event.preventDefault()
    inserting = true
    try {
      insert()
    } finally {
      inserting = false
    }
  }
}

export const runExecCommand = (doc: Document, command: string, value: string): boolean => {
  try {
    return typeof doc.execCommand === 'function' && doc.execCommand(command, false, value)
  } catch {
    return false
  }
}

/** Routes Enter / Shift+Enter paragraph breaks through `insertSegments` so chip cushions stay valid. */
export const useComposerLineBreaks = (
  hostRef: RefObject<HTMLDivElement | null>,
  editable: boolean,
  insertSegments: (host: HTMLElement, segments: ComposerSegment[]) => void
) => {
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const onBeforeInput = createLineBreakHandler(() => {
      if (!editable) return
      ensureSelectionInHost(host)
      insertSegments(host, [{ type: 'text', text: '\n' }])
    })
    host.addEventListener('beforeinput', onBeforeInput)
    return () => host.removeEventListener('beforeinput', onBeforeInput)
  }, [editable, hostRef, insertSegments])
}

export const needsTrailingSpace = (range: Range | undefined): boolean => {
  if (!range || range.endContainer.nodeType !== Node.TEXT_NODE) return true
  const next = (range.endContainer as Text).data[range.endOffset]
  return next === undefined || !/\s/.test(next)
}

const chipFromEventTarget = (host: HTMLElement, target: EventTarget | null): HTMLElement | null => {
  if (!(target instanceof Element)) return null
  const chip = target.closest('[data-as-ref]')
  return chip instanceof HTMLElement && host.contains(chip) ? chip : null
}

export interface RichComposerHandlerDeps {
  hostRef: RefObject<HTMLDivElement | null>
  editable: boolean
  disabled: boolean
  canSend: boolean
  canSendNow: boolean
  hasVoicePartial: () => boolean
  onVoiceBlocked?: () => void
  composingRef: RefObject<boolean>
  composingEnterSeenRef: RefObject<boolean>
  confirmEnterPendingRef: RefObject<boolean>
  lastCompositionEndAtRef: RefObject<number | null>
  resetComposition: () => void
  now?: () => number
  pickerOpen: boolean
  items: readonly MentionItem[]
  activeIndex: number
  hovered: HoveredChip | null
  resolveDisplay: (target: ReferenceTarget) => { label: string; missing: boolean }
  insertSegments: (host: HTMLElement, segments: ComposerSegment[]) => void
  selectMention: (item: MentionItem) => void
  setActiveIndex: (index: number) => void
  setDismissed: (next: boolean) => void
  setTriggerQuery: (next: string | null) => void
  setHovered: (next: HoveredChip | null) => void
  readWire: () => string
  publishWire: (wire: string) => void
  syncFromDom: () => void
  syncHeight: () => void
  updateTrigger: () => void
  refreshDisplays: (host: HTMLElement) => void
  /** Replays voice DOM writes deferred while IME composition was active (optional in tests). */
  flushVoiceWrites?: () => void
  onPasteImage: () => void
  onSend: () => void
  onSendNow: () => void
}

const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>, deps: RichComposerHandlerDeps) => {
  if (deps.editable === false || deps.disabled) return
  const now = deps.now ?? Date.now
  const native = event.nativeEvent
  if (isImeComposingKey(native, { composing: deps.composingRef.current })) {
    if (event.key === 'Enter') deps.composingEnterSeenRef.current = true
    return
  }
  const withinGrace = isWithinImeCompositionGrace(deps.lastCompositionEndAtRef.current, now())
  const isBareEnter =
    event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey
  if (isBareEnter && deps.confirmEnterPendingRef.current) {
    deps.confirmEnterPendingRef.current = false
    // WebKit can deliver the candidate-confirming Enter after `compositionend`. Swallow that one
    // key and preventDefault so it never lands in the draft as a stray newline; any Enter the IME
    // already received during composition disarms this, so a fast confirm-then-send still sends.
    // Modifier chords (Cmd/Ctrl+Enter send-now) are app shortcuts, never that late confirming Enter.
    if (withinGrace) {
      event.preventDefault()
      return
    }
  }
  if (withinGrace && event.key !== 'Enter') return
  if (deps.pickerOpen) {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      deps.setDismissed(true)
      deps.setTriggerQuery(null)
      return
    }
    if (deps.items.length > 0) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const delta = event.key === 'ArrowDown' ? 1 : -1
        const count = deps.items.length
        deps.setActiveIndex((deps.activeIndex + delta + count) % count)
        return
      }
      if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey) {
        event.preventDefault()
        const item = deps.items[deps.activeIndex]
        if (item) deps.selectMention(item)
        return
      }
    }
  }
  if (event.key === 'Enter' && !event.shiftKey && !event.altKey) {
    event.preventDefault()
    // Draft state excludes uncommitted voice text, so sending now would silently drop it; block
    // both Send and Send-now until dictation is finalized or cancelled (Shift+Enter still breaks).
    // `hasVoicePartial` is phase-driven (active dictation OR a live span), not a DOM query alone.
    if (deps.hasVoicePartial()) {
      deps.onVoiceBlocked?.()
      return
    }
    if (deps.canSendNow && isSendNowShortcut(event)) {
      deps.onSendNow()
      return
    }
    if (deps.canSend) deps.onSend()
  }
}

const handlePaste = (event: ClipboardEvent<HTMLDivElement>, deps: RichComposerHandlerDeps) => {
  const hasImage = Array.from(event.clipboardData.items).some((item) =>
    item.type.startsWith('image/')
  )
  if (hasImage) {
    event.preventDefault()
    if (!deps.disabled) deps.onPasteImage()
    return
  }
  // Always intercept paste so external HTML/styles can never enter the composer DOM.
  event.preventDefault()
  const host = event.currentTarget
  if (!deps.editable) return
  const read = readClipboardSegments(event.clipboardData, host.ownerDocument)
  if (!read) return
  ensureSelectionInHost(host)
  deps.insertSegments(host, read.segments)
  deps.setDismissed(false)
  deps.updateTrigger()
}

export const buildRichComposerHandlers = (deps: RichComposerHandlerDeps) => ({
  onInput: () => {
    deps.setDismissed(false)
    deps.setHovered(null)
    // Mid-composition: read the DOM only. Mutating it here would cancel the IME preedit.
    if (deps.composingRef.current) {
      deps.publishWire(deps.readWire())
      return
    }
    deps.syncFromDom()
    deps.syncHeight()
    deps.updateTrigger()
  },
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => handleKeyDown(event, deps),
  onKeyUp: (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape') deps.updateTrigger()
  },
  onClick: () => {
    deps.setDismissed(false)
    deps.updateTrigger()
  },
  onBlur: () => {
    deps.setTriggerQuery(null)
    deps.setHovered(null)
    if (!deps.composingRef.current) return
    // Losing focus mid-composition may never deliver `compositionend`; clear the flag so Enter
    // still sends when focus returns, capture whatever text the browser committed, and replay any
    // voice transcript deferred behind the composition so it is never lost on blur.
    deps.resetComposition()
    deps.syncFromDom()
    deps.syncHeight()
    deps.flushVoiceWrites?.()
  },
  onCompositionStart: (_event: CompositionEvent<HTMLDivElement>) => {
    deps.composingRef.current = true
    deps.composingEnterSeenRef.current = false
    deps.confirmEnterPendingRef.current = false
    deps.setDismissed(true)
    deps.setTriggerQuery(null)
  },
  onCompositionEnd: (_event: CompositionEvent<HTMLDivElement>) => {
    // Blur, node switch, or read-only may already have reset composition; a late `compositionend`
    // for that cancelled session must not re-arm the Enter guard on the next focus or node.
    const wasComposing = deps.composingRef.current
    deps.composingRef.current = false
    if (wasComposing) {
      deps.confirmEnterPendingRef.current = !deps.composingEnterSeenRef.current
      deps.lastCompositionEndAtRef.current = (deps.now ?? Date.now)()
    }
    deps.composingEnterSeenRef.current = false
    const host = deps.hostRef.current
    if (host) deps.refreshDisplays(host)
    deps.syncFromDom()
    deps.syncHeight()
    deps.updateTrigger()
    // After `syncFromDom` commits the IME text (and notices any user-deleted span), replay voice writes.
    deps.flushVoiceWrites?.()
  },
  onPaste: (event: ClipboardEvent<HTMLDivElement>) => handlePaste(event, deps),
  onCopy: (event: ClipboardEvent<HTMLDivElement>) => {
    copySelectionWithChips(event.nativeEvent, event.currentTarget, deps.resolveDisplay)
  },
  onCut: (event: ClipboardEvent<HTMLDivElement>) => {
    if (!deps.editable) {
      event.preventDefault()
      return
    }
    if (!cutSelectionWithChips(event.nativeEvent, event.currentTarget, deps.resolveDisplay)) return
    deps.syncFromDom()
    deps.syncHeight()
    deps.updateTrigger()
  },
  onMouseOver: (event: MouseEvent<HTMLDivElement>) => {
    const chip = chipFromEventTarget(event.currentTarget, event.target)
    const target = chip ? readChipTarget(chip) : null
    if (!chip || !target) {
      if (deps.hovered) deps.setHovered(null)
      return
    }
    deps.setHovered({ target, rect: chip.getBoundingClientRect() })
  },
  onMouseLeave: () => deps.setHovered(null),
  onScroll: () => deps.setHovered(null),
})
