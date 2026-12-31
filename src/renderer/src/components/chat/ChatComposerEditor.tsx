import { type RefObject, useId, useLayoutEffect, useRef } from 'react'
import type { AgentNode } from '../../../../shared/types.ts'
import { type ReferenceDisplay, resolveComposerChipDisplay } from '../../reference-display.ts'
import type { ChatAttachment } from '../../store-chat.ts'
import { getNodeDirectorySnapshot, useNodeDirectoryEntry } from '../../store-node-directory.ts'
import { ReferenceIcon, ReferencePreview } from '../ReferenceChip.tsx'
import { ChatMentionPopup, getMentionOptionId } from './ChatMentionPopup.tsx'
import type { ComposerEditorHandle, HoveredChip } from './composer-handle.ts'
import { useComposerViewMode } from './composer-source-view.ts'
import { useComposerEditor } from './use-composer-editor.ts'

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
  const mentionPopupId = useId()
  const iconTemplatesRef = useRef<HTMLDivElement | null>(null)
  const viewMode = useComposerViewMode()
  const { mention, handle, containerRef, hovered } = useComposerEditor({
    node,
    draft,
    attachments,
    disabled,
    readOnly,
    placeholderText: placeholder,
    canSend,
    canSendNow,
    viewMode,
    iconTemplatesRef,
    mentionControlsId: mentionPopupId,
    getMentionOptionId: (index) => getMentionOptionId(mentionPopupId, index),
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

  const isEditable = !disabled && !readOnly
  return (
    <>
      <div className="relative grid min-w-0 grid-cols-1">
        <div
          ref={containerRef}
          data-composer-view-mode={viewMode}
          data-disabled={disabled || undefined}
          data-readonly={readOnly || undefined}
          className="as-composer-editor as-scroll col-start-1 row-start-1 min-w-0"
        />
        <div ref={iconTemplatesRef} hidden aria-hidden="true">
          {REFERENCE_KINDS.map((kind) => (
            <span key={kind} data-icon-template={kind}>
              <ReferenceIcon kind={kind} size={12.5} />
            </span>
          ))}
        </div>
      </div>
      {mention.picker.open && isEditable && (
        <ChatMentionPopup
          id={mentionPopupId}
          sections={mention.picker.sections}
          activeIndex={mention.picker.activeIndex}
          showFileHint={mention.picker.showFileHint}
          onActiveChange={mention.picker.setActiveIndex}
          onSelect={mention.picker.select}
        />
      )}
      {hovered && <ChipHoverPreview hovered={hovered} attachments={attachments} />}
    </>
  )
}
