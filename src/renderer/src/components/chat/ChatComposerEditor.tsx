import type { RefObject } from 'react'
import { cn, Textarea } from '@/ui'
import { ChatComposerPreview } from './ChatComposerPreview.tsx'
import { ChatImageMentionPopup } from './ChatImageMentionPopup.tsx'
import { composerTextareaOverlayClass } from './composer-preview.ts'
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
  const { previewRef, height, showPreview, compositionRange, mentions, textareaHandlers } =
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
      <ChatComposerPreview
        previewRef={previewRef}
        draft={draft}
        visible={showPreview}
        compositionRange={compositionRange}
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
          'as-scroll relative min-h-[44px] resize-none whitespace-pre-wrap break-words border-0 bg-transparent px-4 py-2.5 font-sans text-[13.5px] leading-relaxed font-normal shadow-none focus:ring-0 disabled:opacity-100',
          composerTextareaOverlayClass(draft)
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
