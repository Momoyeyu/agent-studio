import { ArrowUp, ImagePlus, Square, Zap } from 'lucide-react'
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
  onSendNow,
}: {
  disabled: boolean
  action: ComposerActionState
  taskId: string
  nodeId: string
  composerRef: RefObject<ComposerEditorHandle | null>
  onPasteImage: () => void
  onSend: () => void
  onSendNow: () => void
}) => {
  const handlePrimaryClick = () => {
    if (action.primaryAction === 'interrupt') {
      void api.interruptNode(taskId, nodeId).catch(() => undefined)
      return
    }
    if (action.primaryAction === 'send') onSend()
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-1.5 px-2 pb-2 @[280px]/composer:gap-2 @[280px]/composer:px-3">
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
        <span className="flex h-1.5 w-1.5 shrink-0 items-center justify-center @max-[260px]/composer:hidden">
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
      <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1 @[280px]/composer:gap-2">
        <ComposerVoiceAction nodeId={nodeId} disabled={disabled} composerRef={composerRef} />
        {action.sendNow.visible ? (
          <IconButton
            size="sm"
            data-testid="composer-send-now"
            data-send-now-mode={action.sendNow.mode}
            tooltip={action.sendNow.tooltip}
            aria-label={action.sendNow.tooltip}
            onClick={onSendNow}
            className="h-8 w-8 rounded-full text-accent hover:bg-accent-soft hover:text-accent active:bg-accent-soft"
          >
            <Zap size={15} strokeWidth={1.75} aria-hidden="true" />
          </IconButton>
        ) : null}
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
