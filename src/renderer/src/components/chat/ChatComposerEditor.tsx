import type { RefObject } from 'react'
import { cn, Textarea } from '@/ui'
import { ChatComposerPreview } from './ChatComposerPreview.tsx'
import { ChatImageMentionPopup } from './ChatImageMentionPopup.tsx'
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
  const { previewRef, height, showPreview, mentions, textareaHandlers } = useComposerEditor({
    draft,
    disabled,
    readOnly,
    canSend,
    attachmentCount,
    textareaRef,
    onDraftChange,
    onPasteImage,
    onSend,
  })

  return (
    <div className="relative">
      <ChatComposerPreview
        previewRef={previewRef}
        draft={draft}
        imageCount={attachmentCount}
        visible={showPreview}
      />
      <Textarea
        ref={textareaRef}
        data-testid="chat-composer-input"
        value={draft}
        disabled={disabled}
        readOnly={readOnly}
        rows={2}
        placeholder={placeholder}
        style={height ? { height: `${height}px` } : undefined}
        {...textareaHandlers}
        className={cn(
          'as-scroll relative min-h-[44px] resize-none border-0 bg-transparent px-4 text-[13.5px] leading-relaxed shadow-none focus:ring-0',
          showPreview &&
            'caret-ink text-transparent selection:bg-accent/25 selection:text-transparent'
        )}
      />
      {mentions.open && (
        <ChatImageMentionPopup
          items={mentions.items}
          activeIndex={mentions.activeIndex}
          onActiveChange={mentions.setActiveIndex}
          onSelect={mentions.select}
        />
      )}
    </div>
  )
}
