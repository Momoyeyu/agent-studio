import type { RefObject } from 'react'
import { cn, Textarea } from '@/ui'
import { BlockContent } from '../ReportMarkdown.tsx'
import { ChatImageMentionPopup } from './ChatImageMentionPopup.tsx'
import { useComposerEditor } from './use-composer-editor.ts'

const noopOpenLink = () => undefined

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
  const { previewRef, height, showPreview, previewBlocks, mentions, textareaHandlers } =
    useComposerEditor({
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
      <div
        ref={previewRef}
        data-testid="chat-composer-preview"
        aria-hidden="true"
        className={cn(
          'as-scroll pointer-events-none absolute inset-0 overflow-y-auto px-3.5 py-2.5 font-sans text-[13.5px] leading-relaxed text-ink',
          !showPreview && 'invisible'
        )}
      >
        <div className="space-y-2">
          <BlockContent
            blocks={previewBlocks}
            onOpenLink={noopOpenLink}
            imageCount={attachmentCount}
          />
        </div>
      </div>
      <Textarea
        ref={textareaRef}
        data-testid="chat-composer-input"
        value={draft}
        disabled={disabled}
        readOnly={readOnly}
        rows={3}
        placeholder={placeholder}
        style={height ? { height: `${height}px` } : undefined}
        {...textareaHandlers}
        className={cn(
          'as-scroll relative resize-none border-0 bg-transparent text-[13.5px] leading-relaxed shadow-none focus:ring-0',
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
