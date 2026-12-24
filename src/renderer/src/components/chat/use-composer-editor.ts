import {
  type ChangeEvent,
  type ClipboardEvent,
  type CompositionEvent,
  type KeyboardEvent,
  type RefObject,
  type UIEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { isImeComposingKey } from '../ime-guard.ts'
import { type ComposerTextRange, findAtomicBackspaceRange } from './composer-markdown.ts'
import {
  measureTextareaHeight,
  resolveCompositionRange,
  shouldShowMarkdownPreview,
  syncPreviewScroll,
} from './composer-preview.ts'
import { focusCaret, useImageMentions } from './use-image-mentions.ts'

export const useComposerEditor = ({
  draft,
  disabled,
  readOnly,
  canSend,
  attachmentCount,
  nativeFieldSizing,
  textareaRef,
  onDraftChange,
  onPasteImage,
  onSend,
}: {
  draft: string
  disabled: boolean
  readOnly: boolean
  canSend: boolean
  attachmentCount: number
  nativeFieldSizing: boolean
  textareaRef: RefObject<HTMLTextAreaElement | null>
  onDraftChange: (next: string) => void
  onPasteImage: () => void
  onSend: () => void
}) => {
  const previewRef = useRef<HTMLDivElement | null>(null)
  const composingRef = useRef(false)
  const compositionStartRef = useRef(0)
  const lastCompositionEndAtRef = useRef<number | null>(null)
  const [composing, setComposing] = useState(false)
  const [compositionRange, setCompositionRange] = useState<ComposerTextRange | null>(null)
  const [caret, setCaret] = useState(0)
  const [dismissed, setDismissed] = useState(false)
  const [height, setHeight] = useState<number | undefined>(undefined)
  const showPreview = shouldShowMarkdownPreview(draft)
  const mentions = useImageMentions({
    draft,
    caret,
    composing,
    dismissed,
    readOnly,
    disabled,
    attachmentCount,
    setDismissed,
    setCaret,
    onDraftChange,
    textareaRef,
  })

  const syncLayout = useCallback(() => {
    const textarea = textareaRef.current
    if (!textarea) return
    if (!nativeFieldSizing) {
      const nextHeight = measureTextareaHeight(textarea)
      setHeight((prev) => (prev === nextHeight ? prev : nextHeight))
    }
    syncPreviewScroll(textarea, previewRef.current)
  }, [nativeFieldSizing, textareaRef])

  // biome-ignore lint/correctness/useExhaustiveDependencies: measure after React commits the new draft into the textarea
  useLayoutEffect(() => {
    syncLayout()
  }, [draft, syncLayout])

  useEffect(() => {
    const textarea = textareaRef.current
    if (!textarea || typeof ResizeObserver === 'undefined') return
    let width = textarea.clientWidth
    const observer = new ResizeObserver(() => {
      if (textarea.clientWidth === width) return
      width = textarea.clientWidth
      syncLayout()
    })
    observer.observe(textarea)
    return () => observer.disconnect()
  }, [syncLayout, textareaRef])

  const syncCaret = (el: HTMLTextAreaElement, reopen = false) => {
    const nextCaret = el.selectionStart
    if (reopen || nextCaret !== caret) setDismissed(false)
    setCaret(nextCaret)
  }

  const handleAtomicBackspace = (range: ComposerTextRange) => {
    setDismissed(false)
    mentions.setActiveIndex(0)
    setCaret(range.start)
    onDraftChange(draft.slice(0, range.start) + draft.slice(range.end))
    focusCaret(textareaRef, range.start)
  }

  const textareaHandlers = buildTextareaHandlers({
    previewRef,
    compositionRefs: { composingRef, compositionStartRef, lastCompositionEndAtRef },
    canSend,
    readOnly,
    mentions,
    syncCaret,
    setComposing,
    setCompositionRange,
    setDismissed,
    setCaret,
    resetMentionIndex: mentions.setActiveIndex,
    onAtomicBackspace: handleAtomicBackspace,
    onDraftChange,
    onPasteImage,
    onSend,
  })

  const activeCompositionRange: ComposerTextRange | null =
    compositionRange && compositionRange.start < draft.length
      ? { start: compositionRange.start, end: Math.min(compositionRange.end, draft.length) }
      : null

  return {
    previewRef,
    height: nativeFieldSizing ? undefined : height,
    showPreview,
    compositionRange: activeCompositionRange,
    mentions,
    textareaHandlers,
  }
}

interface CompositionRefs {
  composingRef: RefObject<boolean>
  compositionStartRef: RefObject<number>
  lastCompositionEndAtRef: RefObject<number | null>
}

const isPlainBackspace = (event: KeyboardEvent<HTMLTextAreaElement>): boolean =>
  event.key === 'Backspace' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey

const handleComposerKeyDown = (
  event: KeyboardEvent<HTMLTextAreaElement>,
  compositionRefs: CompositionRefs,
  canSend: boolean,
  readOnly: boolean,
  mentions: { handleKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean },
  onAtomicBackspace: (range: ComposerTextRange) => void,
  onSend: () => void
) => {
  if (
    isImeComposingKey(event.nativeEvent, {
      composing: compositionRefs.composingRef.current,
      lastCompositionEndAt: compositionRefs.lastCompositionEndAtRef.current,
    })
  ) {
    return
  }
  if (mentions.handleKeyDown(event)) {
    if (event.key === 'Escape') event.stopPropagation()
    return
  }
  if (!readOnly && isPlainBackspace(event)) {
    const el = event.currentTarget
    const range =
      el.selectionStart === el.selectionEnd
        ? findAtomicBackspaceRange(el.value, el.selectionStart)
        : null
    if (range) {
      event.preventDefault()
      onAtomicBackspace(range)
      return
    }
  }
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    if (canSend) onSend()
  }
}

function buildTextareaHandlers({
  previewRef,
  compositionRefs,
  canSend,
  readOnly,
  mentions,
  syncCaret,
  setComposing,
  setCompositionRange,
  setDismissed,
  setCaret,
  resetMentionIndex,
  onAtomicBackspace,
  onDraftChange,
  onPasteImage,
  onSend,
}: {
  previewRef: RefObject<HTMLDivElement | null>
  compositionRefs: CompositionRefs
  canSend: boolean
  readOnly: boolean
  mentions: { handleKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean }
  syncCaret: (el: HTMLTextAreaElement, reopen?: boolean) => void
  setComposing: (next: boolean) => void
  setCompositionRange: (next: ComposerTextRange | null) => void
  setDismissed: (next: boolean) => void
  setCaret: (next: number) => void
  resetMentionIndex: (next: number) => void
  onAtomicBackspace: (range: ComposerTextRange) => void
  onDraftChange: (next: string) => void
  onPasteImage: () => void
  onSend: () => void
}) {
  const { composingRef, compositionStartRef, lastCompositionEndAtRef } = compositionRefs
  return {
    onScroll: (event: UIEvent<HTMLTextAreaElement>) =>
      syncPreviewScroll(event.currentTarget, previewRef.current),
    onChange: (event: ChangeEvent<HTMLTextAreaElement>) => {
      setDismissed(false)
      resetMentionIndex(0)
      setCaret(event.target.selectionStart)
      onDraftChange(event.target.value)
    },
    onClick: (event: UIEvent<HTMLTextAreaElement>) => syncCaret(event.currentTarget, true),
    onKeyUp: (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.key !== 'Escape') syncCaret(event.currentTarget)
    },
    onSelect: (event: UIEvent<HTMLTextAreaElement>) => syncCaret(event.currentTarget),
    onBlur: () => setDismissed(true),
    onCompositionStart: (event: CompositionEvent<HTMLTextAreaElement>) => {
      composingRef.current = true
      compositionStartRef.current = event.currentTarget.selectionStart
      setComposing(true)
      setDismissed(true)
      setCompositionRange(resolveCompositionRange(compositionStartRef.current, event.data))
    },
    onCompositionUpdate: (event: CompositionEvent<HTMLTextAreaElement>) => {
      setCompositionRange(resolveCompositionRange(compositionStartRef.current, event.data))
    },
    onCompositionEnd: (event: CompositionEvent<HTMLTextAreaElement>) => {
      composingRef.current = false
      lastCompositionEndAtRef.current = Date.now()
      setComposing(false)
      setCompositionRange(null)
      syncCaret(event.currentTarget, true)
    },
    onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) =>
      handleComposerKeyDown(
        event,
        compositionRefs,
        canSend,
        readOnly,
        mentions,
        onAtomicBackspace,
        onSend
      ),
    onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => {
      const hasImage = Array.from(event.clipboardData.items).some((item) =>
        item.type.startsWith('image/')
      )
      if (!hasImage) return
      event.preventDefault()
      onPasteImage()
    },
  }
}
