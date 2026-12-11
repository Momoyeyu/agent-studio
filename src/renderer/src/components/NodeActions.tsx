import {
  ArrowLeftRight,
  Copy,
  Ellipsis,
  FolderOpen,
  Play,
  RotateCw,
  Square,
  Trash2,
} from 'lucide-react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  formatErrorMessage,
  IconButton,
  useCopy,
  useToast,
} from '@/ui'
import type { AgentNode } from '../../../shared/types.ts'
import { api } from '../api.ts'
import { resolveRestartPlacement } from './header-layout.ts'

const openInFileManagerLabel = (): string => {
  if (api.platform === 'win32') return '在文件资源管理器中打开'
  if (api.platform === 'darwin') return '在访达中打开'
  return '打开所在目录'
}

export interface NodeActionsProps {
  node: AgentNode
  starting?: boolean
  isCompactHeader: boolean
  onHandoffNode: (node: AgentNode) => void
  onStart: (node: AgentNode) => void
  onDelete: (node: AgentNode) => void
}

export const NodeActions = ({
  node,
  starting,
  isCompactHeader,
  onHandoffNode,
  onStart,
  onDelete,
}: NodeActionsProps) => {
  const toast = useToast()
  const { copy } = useCopy()
  const isLive = node.status === 'running' || node.status === 'idle' || node.status === 'starting'
  const { isInlineRestartVisible, isMenuRestartVisible } = resolveRestartPlacement(
    isLive,
    isCompactHeader
  )
  const canDelete = node.parent_id !== null
  const folderLabel = openInFileManagerLabel()

  const run = (action: () => Promise<unknown>) => {
    void action().catch((err) => toast.error(formatErrorMessage(err)))
  }

  const copyIdItem = (
    <DropdownMenuItem icon={<Copy />} onSelect={() => void copy(node.id, '已复制 Node ID')}>
      复制 Node ID
    </DropdownMenuItem>
  )
  const openFolderItem = (
    <DropdownMenuItem icon={<FolderOpen />} onSelect={() => run(() => api.openPath(node.cwd))}>
      {folderLabel}
    </DropdownMenuItem>
  )
  const handoffItem = (
    <DropdownMenuItem icon={<ArrowLeftRight />} onSelect={() => onHandoffNode(node)}>
      接力
    </DropdownMenuItem>
  )
  const deleteItem = canDelete ? (
    <DropdownMenuItem icon={<Trash2 />} danger onSelect={() => onDelete(node)}>
      删除节点
    </DropdownMenuItem>
  ) : null

  return (
    <div className="titlebar-no-drag flex shrink-0 items-center gap-1">
      <IconButton
        size="md"
        tooltip="复制 Node ID"
        onClick={() => void copy(node.id, '已复制 Node ID')}
        className="hidden @[896px]:inline-flex"
      >
        <Copy />
      </IconButton>
      <IconButton
        size="md"
        tooltip={folderLabel}
        onClick={() => run(() => api.openPath(node.cwd))}
        className="hidden @[896px]:inline-flex"
      >
        <FolderOpen />
      </IconButton>
      <IconButton
        size="md"
        tooltip="接力"
        onClick={() => onHandoffNode(node)}
        className="hidden @[896px]:inline-flex"
      >
        <ArrowLeftRight />
      </IconButton>

      {isLive ? (
        <>
          {isInlineRestartVisible && (
            <IconButton
              size="md"
              tooltip="重启"
              onClick={() => run(() => api.restartNode(node.task_id, node.id))}
            >
              <RotateCw />
            </IconButton>
          )}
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

      {canDelete && (
        <>
          <div aria-hidden="true" className="mx-1 hidden h-4 w-px bg-line @[896px]:block" />
          <IconButton
            size="md"
            tooltip="删除节点"
            onClick={() => onDelete(node)}
            className="hidden hover:text-danger @[896px]:inline-flex"
          >
            <Trash2 />
          </IconButton>
        </>
      )}

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <IconButton
            size="md"
            aria-label="节点操作"
            tooltip="更多操作"
            tooltipSide="bottom"
            className="@[896px]:hidden"
          >
            <Ellipsis />
          </IconButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {isMenuRestartVisible && (
            <DropdownMenuItem
              icon={<RotateCw />}
              onSelect={() => run(() => api.restartNode(node.task_id, node.id))}
            >
              重启
            </DropdownMenuItem>
          )}
          {copyIdItem}
          {openFolderItem}
          {handoffItem}
          {canDelete && (
            <>
              <DropdownMenuSeparator />
              {deleteItem}
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}
