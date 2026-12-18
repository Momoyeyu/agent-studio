import { ArrowUp, ImagePlus, Play, Square } from 'lucide-react'
import { Button, cn, IconButton } from '@/ui'
import type { AgentNode } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { formatNodeStatusLabel, isAbnormalNodeExit } from '../../workspace-badges.ts'
import type { ComposerActionState } from './composer-action.ts'

export const ComposerStartBanner = ({
  node,
  starting,
  onStartNode,
}: {
  node: AgentNode
  starting: boolean
  onStartNode: (node: AgentNode) => void
}) => (
  <div className="mb-2 flex items-center justify-between rounded-[var(--as-radius-sm)] border border-line bg-fill-1 px-3 py-2 text-[12.5px] text-muted">
    <span className={cn(isAbnormalNodeExit(node) && 'text-danger')}>
      {node.status === 'exited' ? `节点${formatNodeStatusLabel(node)}` : '节点未在运行'}
    </span>
    <Button size="sm" variant="secondary" loading={starting} onClick={() => onStartNode(node)}>
      <Play />
      启动 Agent
    </Button>
  </div>
)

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
  nodeId,
  onPasteImage,
  onSend,
}: {
  disabled: boolean
  action: ComposerActionState
  nodeId: string
  onPasteImage: () => void
  onSend: () => void
}) => {
  const handlePrimaryClick = () => {
    if (action.primaryAction === 'interrupt') {
      void api.terminalInput(nodeId, '\u0003').catch(() => undefined)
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
  )
}
