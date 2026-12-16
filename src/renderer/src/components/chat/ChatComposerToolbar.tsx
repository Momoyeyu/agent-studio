import { ArrowUp, ImagePlus, LoaderCircle, Play, Square } from 'lucide-react'
import { Button, IconButton } from '@/ui'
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
}) => (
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
      {action.showRunningDot && (
        <span
          role="status"
          aria-label="正在工作"
          title="正在工作"
          className="h-1.5 w-1.5 rounded-full bg-accent motion-safe:animate-pulse"
        />
      )}
    </div>
    <div className="flex items-center gap-1.5">
      {action.canInterrupt && (
        <Button
          size="sm"
          variant="ghost"
          data-testid="composer-interrupt-action"
          title="中断当前运行"
          aria-label="中断当前运行"
          onClick={() => void api.terminalInput(nodeId, '\u0003').catch(() => undefined)}
          className="h-7 gap-1 rounded-full px-2.5 text-[12px] text-muted hover:bg-danger-soft hover:text-danger [&_svg]:h-3 [&_svg]:w-3"
        >
          <Square fill="currentColor" />
          中断
        </Button>
      )}
      {action.showSend && (
        <IconButton
          size="sm"
          data-testid="composer-primary-action"
          tooltip={action.label}
          aria-label={action.label}
          disabled={action.disabled}
          onClick={onSend}
          className="h-8 w-8 rounded-full bg-accent text-accent-ink hover:bg-accent-hover hover:text-accent-ink"
        >
          {sending ? <LoaderCircle className="motion-safe:animate-spin" /> : <ArrowUp />}
        </IconButton>
      )}
    </div>
  </div>
)
