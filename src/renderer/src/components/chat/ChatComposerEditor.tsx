import { type RefObject, useId, useLayoutEffect, useRef, useState } from 'react'
import { cn } from '@/ui'
import type { AgentNode } from '../../../../shared/types.ts'
import { type ReferenceDisplay, resolveComposerChipDisplay } from '../../reference-display.ts'
import type { ChatAttachment } from '../../store-chat.ts'
import { getNodeDirectorySnapshot, useNodeDirectoryEntry } from '../../store-node-directory.ts'
import { ReferenceIcon, ReferencePreview } from '../ReferenceChip.tsx'
import { ChatMentionPopup, getMentionOptionId } from './ChatMentionPopup.tsx'
import type { ComposerEditorHandle, HoveredChip } from './composer-handle.ts'
import {
  COMPOSER_FIELD_SIZING_CLASS,
  COMPOSER_TEXT_METRICS_CLASS,
  supportsFieldSizing,
} from './composer-preview.ts'
import { useRichComposer } from './use-rich-composer.ts'

const REFERENCE_KINDS = ['node', 'file', 'folder', 'image'] as const

const ChipHoverPreview = ({
  hovered,
  attachments,
}: {
  hovered: HoveredChip
  attachments: readonly ChatAttachment[]
}) => {
  const { target, rect } = hovered
  const nodeId = target.kind === 'node' ? target.nodeId : ''
  const { entry } = useNodeDirectoryEntry(nodeId)
  const ids = attachments.map((attachment) => attachment.filePath)
  const display: ReferenceDisplay = resolveComposerChipDisplay(
    target,
    getNodeDirectorySnapshot(),
    ids
  )
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - 296))
  return (
    <div
      role="tooltip"
      data-testid="composer-chip-preview"
      style={{ left, top: rect.top - 6, transform: 'translateY(-100%)' }}
      className="pointer-events-none fixed z-[120] max-w-[280px] select-none rounded-[var(--as-radius-xs)] border border-tooltip-line bg-tooltip-surface px-2.5 py-1.5 text-[12.5px] leading-snug text-tooltip-ink shadow-popover"
    >
      <ReferencePreview
        target={target}
        display={display}
        entry={entry}
        imagePath={target.kind === 'image' ? target.attachmentId : null}
      />
    </div>
  )
}

interface ChatComposerEditorProps {
  node: Pick<AgentNode, 'id' | 'task_id' | 'cwd'>
  draft: string
  attachments: readonly ChatAttachment[]
  disabled: boolean
  readOnly: boolean
  placeholder: string
  canSend: boolean
  canSendNow: boolean
  composerRef: RefObject<ComposerEditorHandle | null>
  onDraftChange: (next: string) => void
  onPasteImage: () => void
  onSend: () => void
  onSendNow: () => void
  onVoiceBlocked?: () => void
}

/**
 * Uncontrolled `contentEditable` host: React renders it with no children so the browser owns text
 * nodes, caret, IME composition and native undo. Chips are `contenteditable="false"` islands.
 */
export const ChatComposerEditor = ({
  node,
  draft,
  attachments,
  disabled,
  readOnly,
  placeholder,
  canSend,
  canSendNow,
  composerRef,
  onDraftChange,
  onPasteImage,
  onSend,
  onSendNow,
  onVoiceBlocked,
}: ChatComposerEditorProps) => {
  const [nativeFieldSizing] = useState(supportsFieldSizing)
  const mentionPopupId = useId()
  const hostRef = useRef<HTMLDivElement | null>(null)
  const iconTemplatesRef = useRef<HTMLDivElement | null>(null)
  const { editable, height, isEmpty, hovered, handle, picker, hostHandlers } = useRichComposer({
    node,
    draft,
    attachments,
    disabled,
    readOnly,
    canSend,
    canSendNow,
    nativeFieldSizing,
    hostRef,
    iconTemplatesRef,
    onDraftChange,
    onPasteImage,
    onSend,
    onSendNow,
    onVoiceBlocked,
  })

  useLayoutEffect(() => {
    composerRef.current = handle
    return () => {
      composerRef.current = null
    }
  }, [composerRef, handle])

  return (
    <>
      <div className="relative grid min-w-0 grid-cols-1">
        {isEmpty && (
          <div
            aria-hidden="true"
            className={cn(
              'pointer-events-none col-start-1 row-start-1 line-clamp-2 min-w-0 overflow-hidden text-faint select-none',
              COMPOSER_TEXT_METRICS_CLASS
            )}
          >
            {placeholder}
          </div>
        )}
        {/* biome-ignore lint/a11y/useSemanticElements: contentEditable host is required for atomic inline chips */}
        <div
          ref={hostRef}
          contentEditable={editable}
          suppressContentEditableWarning
          role="textbox"
          tabIndex={0}
          aria-multiline="true"
          aria-label={placeholder}
          aria-disabled={disabled || undefined}
          aria-readonly={readOnly || undefined}
          aria-controls={picker.open ? mentionPopupId : undefined}
          aria-activedescendant={
            picker.open && picker.items.length > 0
              ? getMentionOptionId(mentionPopupId, picker.activeIndex)
              : undefined
          }
          data-composer-host=""
          data-testid="chat-composer-input"
          spellCheck={false}
          style={height ? { height: `${height}px` } : undefined}
          {...hostHandlers}
          className={cn(
            'as-scroll relative col-start-1 row-start-1 block min-h-[44px] w-full min-w-0 overflow-y-auto text-ink caret-ink outline-none select-text',
            !editable && 'cursor-not-allowed opacity-60',
            COMPOSER_TEXT_METRICS_CLASS,
            nativeFieldSizing && COMPOSER_FIELD_SIZING_CLASS
          )}
        />
        <div ref={iconTemplatesRef} hidden aria-hidden="true">
          {REFERENCE_KINDS.map((kind) => (
            <span key={kind} data-icon-template={kind}>
              <ReferenceIcon kind={kind} size={12.5} />
            </span>
          ))}
        </div>
      </div>
      {picker.open && (
        <ChatMentionPopup
          id={mentionPopupId}
          sections={picker.sections}
          activeIndex={picker.activeIndex}
          showFileHint={picker.showFileHint}
          onActiveChange={picker.setActiveIndex}
          onSelect={picker.select}
        />
      )}
      {hovered && <ChipHoverPreview hovered={hovered} attachments={attachments} />}
    </>
  )
}
