import { type RefObject, useId, useState } from 'react'
import { cn, Textarea } from '@/ui'
import { ChatComposerPreview } from './ChatComposerPreview.tsx'
import { ChatImageMentionPopup, getImageMentionOptionId } from './ChatImageMentionPopup.tsx'
import {
  COMPOSER_FIELD_SIZING_CLASS,
  COMPOSER_TEXT_METRICS_CLASS,
  composerTextareaOverlayClass,
  supportsFieldSizing,
} from './composer-preview.ts'
import { useComposerEditor } from './use-composer-editor.ts'

interface ChatComposerEditorProps {
  draft: string
  disabled: boolean
  readOnly: boolean
  placeholder: string
  canSend: boolean
  attachmentCount: number
  textareaRef: RefObject<HTMLTextAreaElement | null>
  onDraftChange: (next: string) => void
  onPasteImage: () => void
  onSend: () => void
}

export const ChatComposerEditor = ({
  draft,
  disabled,
  readOnly,
  placeholder,
  canSend,
  attachmentCount,
  textareaRef,
  onDraftChange,
  onPasteImage,
  onSend,
}: ChatComposerEditorProps) => {
  const [nativeFieldSizing] = useState(supportsFieldSizing)
  const mentionPopupId = useId()
  const { previewRef, height, showPreview, compositionRange, mentions, textareaHandlers } =
    useComposerEditor({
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
    })
  const activeMention = mentions.open ? mentions.items[mentions.activeIndex] : undefined

  return (
    <div className="relative">
      <ChatComposerPreview
        previewRef={previewRef}
        draft={draft}
        visible={showPreview}
        compositionRange={compositionRange}
      />
      <Textarea
        ref={textareaRef}
        data-testid="chat-composer-input"
        aria-controls={mentions.open ? mentionPopupId : undefined}
        aria-activedescendant={
          activeMention && getImageMentionOptionId(mentionPopupId, activeMention.index)
        }
        value={draft}
        disabled={disabled}
        readOnly={readOnly}
        rows={2}
        placeholder={placeholder}
        style={height ? { height: `${height}px` } : undefined}
        {...textareaHandlers}
        className={cn(
          'as-scroll relative block min-h-[44px] resize-none overflow-y-auto border-0 bg-transparent shadow-none focus:ring-0 disabled:opacity-100',
          COMPOSER_TEXT_METRICS_CLASS,
          nativeFieldSizing && COMPOSER_FIELD_SIZING_CLASS,
          composerTextareaOverlayClass(draft)
        )}
      />
      {mentions.open && (
        <ChatImageMentionPopup
          id={mentionPopupId}
          items={mentions.items}
          activeIndex={mentions.activeIndex}
          onActiveChange={mentions.setActiveIndex}
          onSelect={mentions.select}
        />
      )}
    </div>
  )
}
