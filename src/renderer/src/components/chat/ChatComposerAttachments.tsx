import { AtSign, Image as ImageIcon, Trash2 } from 'lucide-react'
import { IconButton } from '@/ui'
import { imageRefLabel } from '../../reference-tokens.ts'
import type { ChatAttachment } from '../../store-chat.ts'
import { useClipboardImagePreview } from './use-clipboard-preview.ts'

const ACTION_BUTTON_CLASS =
  'pointer-events-auto h-[26px] w-[26px] rounded-full bg-media-control text-media-control-ink shadow-sm hover:bg-media-control-hover hover:text-media-control-ink active:bg-media-control-hover'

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
    <div className="group relative h-16 w-16 shrink-0">
      <button
        type="button"
        aria-label={mentionLabel}
        title={`${attachment.name} · 插入 ${imageRefLabel(index)}`}
        disabled={disabled}
        onClick={() => onMention(index)}
        className="block h-full w-full overflow-hidden rounded-[var(--as-radius-md)] border border-line bg-panel outline-none transition-colors hover:border-line-strong focus-visible:ring-2 focus-visible:ring-accent/40 disabled:cursor-not-allowed"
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
        className="pointer-events-none absolute bottom-1 left-1 flex h-4 min-w-4 items-center justify-center rounded-full border border-line bg-panel/90 px-1 font-mono text-[10px] leading-none text-muted transition-opacity group-focus-within:opacity-0 group-hover:opacity-0"
      >
        {index}
      </span>
      <div
        data-testid="chat-attachment-actions"
        className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center gap-1 rounded-[var(--as-radius-md)] bg-media-scrim opacity-0 transition-opacity duration-150 group-focus-within:opacity-100 group-hover:opacity-100 motion-reduce:transition-none"
      >
        <IconButton
          size="xs"
          tooltip={mentionLabel}
          tooltipSide="top"
          aria-label={mentionLabel}
          disabled={disabled}
          onClick={(event) => {
            event.stopPropagation()
            onMention(index)
          }}
          className={ACTION_BUTTON_CLASS}
        >
          <AtSign size={14} aria-hidden="true" />
        </IconButton>
        <IconButton
          size="xs"
          tooltip={removeLabel}
          tooltipSide="top"
          aria-label={removeLabel}
          disabled={disabled}
          onClick={(event) => {
            event.stopPropagation()
            onRemove(attachment.filePath)
          }}
          className={ACTION_BUTTON_CLASS}
        >
          <Trash2 size={14} aria-hidden="true" />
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
