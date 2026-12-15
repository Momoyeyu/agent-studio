import { AtSign, Image as ImageIcon, X } from 'lucide-react'
import { IconButton } from '@/ui'
import type { ChatAttachment } from '../../store-chat.ts'
import { useClipboardImagePreview } from './use-clipboard-preview.ts'

const AttachmentCard = ({
  attachment,
  index,
  disabled,
  onMention,
  onRemove,
}: {
  attachment: ChatAttachment
  index: number
  disabled: boolean
  onMention: (index: number) => void
  onRemove: (filePath: string) => void
}) => {
  const dataUrl = useClipboardImagePreview(attachment.filePath)
  const mentionLabel = `提及图片 ${index}`
  const removeLabel = `移除图片 ${index}`
  return (
    <div className="group relative h-[76px] w-[96px] shrink-0 overflow-hidden rounded-[var(--as-radius-sm)] border border-line bg-panel p-1">
      {dataUrl ? (
        <img
          src={dataUrl}
          alt={attachment.name}
          className="h-full w-full rounded-[4px] object-cover"
        />
      ) : (
        <div className="flex h-full w-full items-center justify-center rounded-[4px] bg-fill-2 text-muted">
          <ImageIcon size={20} strokeWidth={1.75} aria-hidden="true" />
        </div>
      )}
      <span
        aria-hidden="true"
        className="pointer-events-none absolute bottom-1 left-1 flex h-4 min-w-4 items-center justify-center rounded-full border border-line bg-panel/90 px-1 font-mono text-[10px] leading-none text-muted"
      >
        {index}
      </span>
      <div className="absolute top-1 right-1 flex items-center gap-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
        <IconButton
          size="xs"
          tooltip={mentionLabel}
          tooltipSide="top"
          aria-label={mentionLabel}
          disabled={disabled}
          onClick={() => onMention(index)}
          className="h-5 w-5 rounded-full border border-line bg-panel/95 text-ink shadow-xs hover:bg-elevated"
        >
          <AtSign size={11} />
        </IconButton>
        <IconButton
          size="xs"
          tooltip={removeLabel}
          tooltipSide="top"
          aria-label={removeLabel}
          onClick={() => onRemove(attachment.filePath)}
          className="h-5 w-5 rounded-full border border-line bg-panel/95 text-ink shadow-xs hover:bg-elevated hover:text-danger"
        >
          <X size={11} />
        </IconButton>
      </div>
    </div>
  )
}

export const ChatComposerAttachments = ({
  attachments,
  disabled,
  onMention,
  onRemove,
}: {
  attachments: ChatAttachment[]
  disabled: boolean
  onMention: (index: number) => void
  onRemove: (filePath: string) => void
}) => {
  if (attachments.length === 0) return null
  return (
    <div data-testid="chat-attachment-strip" className="flex flex-wrap gap-2 px-3 pt-3 select-none">
      {attachments.map((att, i) => (
        <AttachmentCard
          key={att.filePath}
          attachment={att}
          index={i + 1}
          disabled={disabled}
          onMention={onMention}
          onRemove={onRemove}
        />
      ))}
    </div>
  )
}
