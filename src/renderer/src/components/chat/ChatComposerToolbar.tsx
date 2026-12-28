import { ArrowUp, ImagePlus, Square } from 'lucide-react'
import type { RefObject } from 'react'
import { cn, IconButton } from '@/ui'
import { api } from '../../api.ts'
import { ComposerVoiceAction } from './ComposerVoiceAction.tsx'
import type { ComposerActionState } from './composer-action.ts'
import type { ComposerEditorHandle } from './composer-handle.ts'

const PrimaryActionIcon = ({
  primaryAction,
}: {
  primaryAction: ComposerActionState['primaryAction']
}) => {
  if (primaryAction === 'interrupt') {
    return <Square size={12} fill="currentColor" className="rounded-[2px]" aria-hidden="true" />
  }
  return <ArrowUp size={16} aria-hidden="true" />
}

export const ComposerToolbar = ({
  disabled,
  action,
  taskId,
  nodeId,
  composerRef,
  onPasteImage,
  onSend,
}: {
  disabled: boolean
  action: ComposerActionState
  taskId: string
  nodeId: string
  composerRef: RefObject<ComposerEditorHandle | null>
  onPasteImage: () => void
  onSend: () => void
}) => {
  const handlePrimaryClick = () => {
    if (action.primaryAction === 'interrupt') {
      void api.interruptNode(taskId, nodeId).catch(() => undefined)
      return
    }
    if (action.primaryAction === 'send') onSend()
  }

  return (
    <div className="flex items-center justify-between gap-2 px-3 pb-2">
      <div className="flex items-center gap-2">
        <IconButton
          size="sm"
          tooltip="粘贴图片"
          aria-label="粘贴图片"
          disabled={disabled}
          onClick={onPasteImage}
        >
          <ImagePlus />
        </IconButton>
        <span className="flex h-1.5 w-1.5 shrink-0 items-center justify-center">
          {action.showRunningDot ? (
            <span
              role="status"
              aria-label="正在工作"
              title="正在工作"
              className="h-1.5 w-1.5 rounded-full bg-accent motion-safe:animate-pulse"
            />
          ) : (
            <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-accent opacity-0" />
          )}
        </span>
      </div>
      <div className="flex items-center gap-2">
        <ComposerVoiceAction nodeId={nodeId} disabled={disabled} composerRef={composerRef} />
        <IconButton
          size="sm"
          data-testid="composer-primary-action"
          data-action={action.primaryAction}
          tooltip={action.tooltip}
          aria-label={action.tooltip}
          disabled={action.primaryAction === 'disabled'}
          onClick={handlePrimaryClick}
          className={cn(
            'h-8 w-8 rounded-full',
            action.primaryAction === 'send' &&
              'bg-accent text-accent-ink hover:bg-accent-hover hover:text-accent-ink active:bg-accent-hover',
            action.primaryAction === 'interrupt' &&
              'bg-fill-2 text-danger hover:bg-danger-soft hover:text-danger active:bg-danger-soft [&_svg]:h-3 [&_svg]:w-3',
            action.primaryAction === 'disabled' &&
              'bg-fill-2 text-faint opacity-40 hover:bg-fill-2 hover:text-faint active:bg-fill-2'
          )}
        >
          <PrimaryActionIcon primaryAction={action.primaryAction} />
        </IconButton>
      </div>
    </div>
  )
}
