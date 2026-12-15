import { ArrowUp, ImagePlus, LoaderCircle, Play, Square } from 'lucide-react'
import { Button, cn, IconButton } from '@/ui'
import type { AgentNode } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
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
    <span>
      {node.status === 'exited' ? `节点已退出 (code ${node.exit_code ?? 0})` : '节点未在运行'}
    </span>
    <Button size="sm" variant="secondary" loading={starting} onClick={() => onStartNode(node)}>
      <Play />
      启动 Agent
    </Button>
  </div>
)

const renderPrimaryIcon = (action: ComposerActionState, sending: boolean) => {
  if (action.kind === 'interrupt') return <Square fill="currentColor" />
  if (sending) return <LoaderCircle className="motion-safe:animate-spin" />
  return <ArrowUp />
}

export const ComposerToolbar = ({
  disabled,
  action,
  nodeId,
  sending,
  onPasteImage,
  onSend,
}: {
  disabled: boolean
  action: ComposerActionState
  nodeId: string
  sending: boolean
  onPasteImage: () => void
  onSend: () => void
}) => {
  const isInterrupt = action.kind === 'interrupt'
  return (
    <div className="flex items-center justify-between gap-2 px-2.5 pb-2.5">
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
        {action.showRunningDot && (
          <span
            role="status"
            aria-label="正在工作"
            title="正在工作"
            className="h-1.5 w-1.5 rounded-full bg-accent motion-safe:animate-pulse"
          />
        )}
      </div>
      <IconButton
        size="sm"
        data-testid="composer-primary-action"
        tooltip={action.label}
        aria-label={action.label}
        disabled={action.disabled}
        onClick={() => {
          if (isInterrupt) {
            void api.terminalInput(nodeId, '\u0003').catch(() => undefined)
            return
          }
          onSend()
        }}
        className={cn(
          'h-8 w-8 rounded-full',
          isInterrupt
            ? 'bg-danger-soft text-danger hover:bg-danger/20 hover:text-danger'
            : 'bg-accent text-accent-ink hover:bg-accent-hover hover:text-accent-ink'
        )}
      >
        {renderPrimaryIcon(action, sending)}
      </IconButton>
    </div>
  )
}
