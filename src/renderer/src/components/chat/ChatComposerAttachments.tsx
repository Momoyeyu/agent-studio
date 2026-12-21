import { Image as ImageIcon, X } from 'lucide-react'
import { IconButton } from '@/ui'
import type { ChatAttachment } from '../../store-chat.ts'
import { imageRefToken } from './chat-image-refs.ts'
import { useClipboardImagePreview } from './use-clipboard-preview.ts'

const AttachmentThumb = ({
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
    <div className="group relative h-14 w-14 shrink-0">
      <button
        type="button"
        aria-label={mentionLabel}
        title={`${attachment.name} · 插入 ${imageRefToken(index)}`}
        disabled={disabled}
        onClick={() => onMention(index)}
        className="block h-full w-full overflow-hidden rounded-[var(--as-radius-sm)] border border-line bg-panel outline-none transition-colors hover:border-line-strong focus-visible:ring-2 focus-visible:ring-accent/40 disabled:cursor-not-allowed"
      >
        {dataUrl ? (
          <img
            src={dataUrl}
            alt={attachment.name}
            className="h-full w-full object-cover"
            draggable={false}
          />
        ) : (
          <span className="flex h-full w-full items-center justify-center bg-fill-2 text-muted">
            <ImageIcon size={18} strokeWidth={1.75} aria-hidden="true" />
          </span>
        )}
      </button>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute bottom-1 left-1 flex h-4 min-w-4 items-center justify-center rounded-full border border-line bg-panel/90 px-1 font-mono text-[10px] leading-none text-muted"
      >
        {index}
      </span>
      <IconButton
        size="xs"
        tooltip={removeLabel}
        tooltipSide="top"
        aria-label={removeLabel}
        disabled={disabled}
        onClick={() => onRemove(attachment.filePath)}
        className="absolute top-1 right-1 h-5 w-5 rounded-full border border-line bg-panel/95 text-ink opacity-0 shadow-xs transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 hover:bg-elevated hover:text-danger focus-visible:opacity-100"
      >
        <X size={11} />
      </IconButton>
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
    <div
      data-testid="chat-attachment-strip"
      className="as-scroll flex flex-nowrap gap-2 overflow-x-auto px-3.5 pt-3 pb-0.5 select-none"
    >
      {attachments.map((att, i) => (
        <AttachmentThumb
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
