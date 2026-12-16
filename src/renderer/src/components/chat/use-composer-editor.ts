import {
  type ChangeEvent,
  type ClipboardEvent,
  type CompositionEvent,
  type KeyboardEvent,
  type RefObject,
  type UIEvent,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import {
  measureTextareaHeight,
  shouldShowMarkdownPreview,
  syncPreviewScroll,
} from './composer-preview.ts'
import { useImageMentions } from './use-image-mentions.ts'

export const useComposerEditor = ({
  draft,
  disabled,
  readOnly,
  canSend,
  attachmentCount,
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
  textareaRef: RefObject<HTMLTextAreaElement | null>
  onDraftChange: (next: string) => void
  onPasteImage: () => void
  onSend: () => void
}) => {
  const previewRef = useRef<HTMLDivElement | null>(null)
  const composingRef = useRef(false)
  const [composing, setComposing] = useState(false)
  const [caret, setCaret] = useState(0)
  const [dismissed, setDismissed] = useState(false)
  const [height, setHeight] = useState<number | undefined>(undefined)
  const showPreview = shouldShowMarkdownPreview(draft, composing)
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

  useLayoutEffect(() => {
    const textarea = textareaRef.current
    if (!textarea) return
    setHeight(measureTextareaHeight(textarea))
    syncPreviewScroll(textarea, previewRef.current)
  })

  const syncCaret = (el: HTMLTextAreaElement) => {
    setCaret(el.selectionStart)
    setDismissed(false)
  }

  const textareaHandlers = buildTextareaHandlers({
    previewRef,
    composingRef,
    canSend,
    mentions,
    syncCaret,
    setComposing,
    setDismissed,
    setCaret,
    resetMentionIndex: mentions.setActiveIndex,
    onDraftChange,
    onPasteImage,
    onSend,
  })

  return { previewRef, height, showPreview, mentions, textareaHandlers }
}

function buildTextareaHandlers({
  previewRef,
  composingRef,
  canSend,
  mentions,
  syncCaret,
  setComposing,
  setDismissed,
  setCaret,
  resetMentionIndex,
  onDraftChange,
  onPasteImage,
  onSend,
}: {
  previewRef: RefObject<HTMLDivElement | null>
  composingRef: RefObject<boolean>
  canSend: boolean
  mentions: { handleKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean }
  syncCaret: (el: HTMLTextAreaElement) => void
  setComposing: (next: boolean) => void
  setDismissed: (next: boolean) => void
  setCaret: (next: number) => void
  resetMentionIndex: (next: number) => void
  onDraftChange: (next: string) => void
  onPasteImage: () => void
  onSend: () => void
}) {
  return {
    onScroll: (event: UIEvent<HTMLTextAreaElement>) =>
      syncPreviewScroll(event.currentTarget, previewRef.current),
    onChange: (event: ChangeEvent<HTMLTextAreaElement>) => {
      setDismissed(false)
      resetMentionIndex(0)
      setCaret(event.target.selectionStart)
      onDraftChange(event.target.value)
    },
    onClick: (event: UIEvent<HTMLTextAreaElement>) => syncCaret(event.currentTarget),
    onKeyUp: (event: KeyboardEvent<HTMLTextAreaElement>) => syncCaret(event.currentTarget),
    onSelect: (event: UIEvent<HTMLTextAreaElement>) => syncCaret(event.currentTarget),
    onBlur: () => setDismissed(true),
    onCompositionStart: () => {
      composingRef.current = true
      setComposing(true)
      setDismissed(true)
    },
    onCompositionEnd: (event: CompositionEvent<HTMLTextAreaElement>) => {
      composingRef.current = false
      setComposing(false)
      syncCaret(event.currentTarget)
    },
    onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.nativeEvent.isComposing || composingRef.current || event.keyCode === 229) return
      if (mentions.handleKeyDown(event)) {
        if (event.key === 'Escape') event.stopPropagation()
        return
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault()
        if (canSend) onSend()
      }
    },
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
