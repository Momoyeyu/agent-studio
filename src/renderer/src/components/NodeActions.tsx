import { ArrowLeftRight, Copy, FolderOpen, Play, RotateCw, Square, Trash2 } from 'lucide-react'
import { formatErrorMessage, IconButton, useCopy, useToast } from '@/ui'
import type { AgentNode } from '../../../shared/types.ts'
import { api } from '../api.ts'

const IS_MAC = api.platform === 'darwin'
const IS_WINDOWS = api.platform === 'win32'
const OPEN_IN_FILE_MANAGER_LABEL = IS_WINDOWS
  ? '在文件资源管理器中打开'
  : IS_MAC
    ? '在访达中打开'
    : '打开所在目录'

export interface NodeActionsProps {
  node: AgentNode
  starting?: boolean
  onHandoffNode: (node: AgentNode) => void
  onStart: (node: AgentNode) => void
  onDelete: (node: AgentNode) => void
}

export const NodeActions = ({
  node,
  starting,
  onHandoffNode,
  onStart,
  onDelete,
}: NodeActionsProps) => {
  const toast = useToast()
  const { copy } = useCopy()
  const isLive = node.status === 'running' || node.status === 'idle' || node.status === 'starting'

  const run = (action: () => Promise<unknown>) => {
    void action().catch((err) => toast.error(formatErrorMessage(err)))
  }

  return (
    <div className="titlebar-no-drag flex shrink-0 items-center gap-1">
      <IconButton
        size="md"
        tooltip="复制 Node ID"
        onClick={() => void copy(node.id, '已复制 Node ID')}
      >
        <Copy />
      </IconButton>
      <IconButton
        size="md"
        tooltip={OPEN_IN_FILE_MANAGER_LABEL}
        onClick={() => run(() => api.openPath(node.cwd))}
      >
        <FolderOpen />
      </IconButton>
      <IconButton size="md" tooltip="接力" onClick={() => onHandoffNode(node)}>
        <ArrowLeftRight />
      </IconButton>
      {isLive ? (
        <>
          <IconButton
            size="md"
            tooltip="重启"
            onClick={() => run(() => api.restartNode(node.task_id, node.id))}
          >
            <RotateCw />
          </IconButton>
          <IconButton
            size="md"
            tooltip="停止"
            onClick={() => run(() => api.stopNode(node.task_id, node.id))}
            className="hover:text-danger"
          >
            <Square />
          </IconButton>
        </>
      ) : (
        <IconButton size="md" tooltip="启动" disabled={starting} onClick={() => onStart(node)}>
          <Play />
        </IconButton>
      )}
      {node.parent_id !== null && (
        <>
          <div aria-hidden="true" className="mx-1 h-4 w-px bg-line" />
          <IconButton
            size="md"
            tooltip="删除节点"
            onClick={() => onDelete(node)}
            className="hover:text-danger"
          >
            <Trash2 />
          </IconButton>
        </>
      )}
    </div>
  )
}
