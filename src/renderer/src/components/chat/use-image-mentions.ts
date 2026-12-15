import { type KeyboardEvent, type RefObject, useMemo, useState } from 'react'
import {
  applyImageMentionCompletion,
  filterImageMentions,
  findImageMentionQuery,
} from './chat-image-refs.ts'

export const focusCaret = (
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  caret: number
): void => {
  requestAnimationFrame(() => {
    const el = textareaRef.current
    if (!el) return
    el.focus()
    el.setSelectionRange(caret, caret)
  })
}

export const useImageMentions = ({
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
}: {
  draft: string
  caret: number
  composing: boolean
  dismissed: boolean
  readOnly: boolean
  disabled: boolean
  attachmentCount: number
  setDismissed: (next: boolean) => void
  setCaret: (next: number) => void
  onDraftChange: (next: string) => void
  textareaRef: RefObject<HTMLTextAreaElement | null>
}) => {
  const [activeIndex, setActiveIndex] = useState(0)
  const mention = useMemo(() => {
    if (composing || dismissed || readOnly || disabled) return null
    return findImageMentionQuery(draft, caret, attachmentCount)
  }, [attachmentCount, caret, composing, disabled, dismissed, draft, readOnly])
  const items = useMemo(
    () => (mention ? filterImageMentions(mention.query, attachmentCount) : []),
    [attachmentCount, mention]
  )
  const open = Boolean(mention && items.length > 0)
  const safeActiveIndex = Math.min(activeIndex, Math.max(0, items.length - 1))

  const select = (index: number) => {
    if (!mention) return
    const result = applyImageMentionCompletion(draft, mention, index)
    setDismissed(true)
    setCaret(result.caret)
    onDraftChange(result.text)
    focusCaret(textareaRef, result.caret)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!open) return false
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveIndex((safeActiveIndex + 1) % items.length)
      return true
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIndex((safeActiveIndex - 1 + items.length) % items.length)
      return true
    }
    if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
      event.preventDefault()
      const target = items[safeActiveIndex]
      if (target) select(target.index)
      return true
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      setDismissed(true)
      return true
    }
    return false
  }

  return { open, items, activeIndex: safeActiveIndex, setActiveIndex, select, handleKeyDown }
}
