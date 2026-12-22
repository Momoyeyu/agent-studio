import {
  ArrowLeftRight,
  Copy,
  Ellipsis,
  FolderOpen,
  History,
  RotateCw,
  Settings2,
  SquareSlash,
  Trash2,
} from 'lucide-react'
import { useState } from 'react'
import {
  cn,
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
import { isRestartBusy, requestNodeRestart } from '../node-actions-restart.ts'
import { resolveHandoffPlacement } from './header-layout.ts'
import { reportLaunchError } from './PresetInstallHint.tsx'

const openInFileManagerLabel = (): string => {
  if (api.platform === 'win32') return '在文件资源管理器中打开'
  if (api.platform === 'darwin') return '在访达中打开'
  return '打开所在目录'
}

export interface NodeActionsProps {
  node: AgentNode
  isCompactHeader: boolean
  onOpenSettings: (node: AgentNode) => void
  onHandoffNode: (node: AgentNode) => void
  onOpenHistory: (node: AgentNode) => void
  onOpenNative: (node: AgentNode) => void
  onDelete: (node: AgentNode) => void
}

export const NodeActions = ({
  node,
  isCompactHeader,
  onOpenSettings,
  onHandoffNode,
  onOpenHistory,
  onOpenNative,
  onDelete,
}: NodeActionsProps) => {
  const toast = useToast()
  const { copy } = useCopy()
  const [restartBusyNodeId, setRestartBusyNodeId] = useState<string | null>(null)
  const restartBusy = isRestartBusy(node, restartBusyNodeId)
  const { isInlineHandoffVisible, isMenuHandoffVisible } = resolveHandoffPlacement(isCompactHeader)
  const folderLabel = openInFileManagerLabel()

  const run = (action: () => Promise<unknown>) => {
    void action().catch((err) => toast.error(formatErrorMessage(err)))
  }

  const handleRestart = () => {
    requestNodeRestart(node, restartBusyNodeId, {
      restartNode: (taskId, target) => api.restartNode(taskId, target),
      onBusyNodeChange: setRestartBusyNodeId,
      onError: (err) => reportLaunchError(toast, err),
    })
  }

  return (
    <div data-tauri-drag-region="false" className="flex shrink-0 items-center gap-1">
      {isInlineHandoffVisible && (
        <IconButton size="md" tooltip="接力" onClick={() => onHandoffNode(node)}>
          <ArrowLeftRight />
        </IconButton>
      )}

      <IconButton
        size="md"
        tooltip="重启"
        aria-label="重启"
        disabled={restartBusy}
        onClick={handleRestart}
      >
        <RotateCw className={cn(restartBusy && 'motion-safe:animate-spin')} />
      </IconButton>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <IconButton size="md" aria-label="节点操作" tooltip="更多操作" tooltipSide="bottom">
            <Ellipsis />
          </IconButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem
            icon={<FolderOpen />}
            onSelect={() => run(() => api.openPath(node.cwd))}
          >
            {folderLabel}
          </DropdownMenuItem>
          {isMenuHandoffVisible && (
            <DropdownMenuItem icon={<ArrowLeftRight />} onSelect={() => onHandoffNode(node)}>
              接力
            </DropdownMenuItem>
          )}
          <DropdownMenuItem icon={<History />} onSelect={() => onOpenHistory(node)}>
            会话历史
          </DropdownMenuItem>
          <DropdownMenuItem icon={<SquareSlash />} onSelect={() => onOpenNative(node)}>
            原生命令
          </DropdownMenuItem>
          <DropdownMenuItem icon={<Settings2 />} onSelect={() => onOpenSettings(node)}>
            节点设置…
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem icon={<Copy />} onSelect={() => void copy(node.id, '已复制 Node ID')}>
            复制 Node ID
          </DropdownMenuItem>
          {node.session_id && (
            <DropdownMenuItem
              icon={<Copy />}
              onSelect={() => void copy(node.session_id ?? '', '已复制 Session ID')}
            >
              复制 Session ID
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem icon={<Trash2 />} danger onSelect={() => onDelete(node)}>
            删除节点
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}
