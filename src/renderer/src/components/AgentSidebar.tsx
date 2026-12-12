import { FolderClosed, Network, Plus, UserPlus } from 'lucide-react'
import { memo, useCallback, useRef } from 'react'
import { Badge, Button, IconButton, ResizeHandle, useToast } from '@/ui'
import type {
  AgentNode,
  CommandPreset,
  NodeInteractionState,
  NodeMovePosition,
  Project,
  Task,
} from '../../../shared/types.ts'
import { api } from '../api.ts'
import type { usePanelWidth } from '../hooks/usePanelWidth.ts'
import { OrgTree } from './OrgTree.tsx'

interface AgentSidebarProps {
  nodes: AgentNode[]
  presets: CommandPreset[]
  interactionsByNode: Record<string, NodeInteractionState>
  selectedNodeId: string | null
  project: Project | null
  task: Task | null
  rootNode: AgentNode | null
  panel: ReturnType<typeof usePanelWidth>
  minWidth: number
  maxWidth: number
  onSelectNode: (nodeId: string) => void
  onStartNode: (node: AgentNode) => void
  onRecruitNode: (node: AgentNode) => void
  onHandoffNode: (node: AgentNode) => void
  onDeleteNode: (node: AgentNode) => void
  onNewProject: () => void
  onNewTask: () => void
  onError: (err: unknown) => void
}

export const AgentSidebar = memo(function AgentSidebar({
  nodes,
  presets,
  interactionsByNode,
  selectedNodeId,
  project,
  task,
  rootNode,
  panel,
  minWidth,
  maxWidth,
  onSelectNode,
  onStartNode,
  onRecruitNode,
  onHandoffNode,
  onDeleteNode,
  onNewProject,
  onNewTask,
  onError,
}: AgentSidebarProps) {
  const toast = useToast()
  const nodesRef = useRef(nodes)
  nodesRef.current = nodes

  const handleMove = useCallback(
    async (node: AgentNode, target: AgentNode, position: NodeMovePosition) => {
      const result = await api.moveNode(node.task_id, node.id, target.id, position)
      if (result.reordered_only) {
        toast.success(`已调整 ${node.name} 的顺序`)
      } else if (result.promoted_root) {
        toast.success(`已将 ${target.name} 设为顶层 Boss，${node.name} 移至其下`)
      } else {
        const parentName =
          position === 'inside'
            ? target.name
            : (nodesRef.current.find((n) => n.id === target.parent_id)?.name ?? target.name)
        toast.success(`已将 ${node.name} 移至 ${parentName} 下`)
      }
    },
    [toast]
  )

  const handleRename = useCallback(async (node: AgentNode, name: string) => {
    await api.renameNode(node.task_id, node.id, name)
  }, [])
  const handleRestart = useCallback(
    (node: AgentNode) => {
      void api.restartNode(node.task_id, node.id).catch(onError)
    },
    [onError]
  )
  const handleStop = useCallback(
    (node: AgentNode) => {
      void api.stopNode(node.task_id, node.id).catch(onError)
    },
    [onError]
  )

  return (
    <aside
      className="relative flex shrink-0 flex-col border-r border-line bg-panel"
      style={{ width: panel.width }}
    >
      <div className="as-scroll flex min-h-0 flex-1 flex-col overflow-y-auto pb-3">
        {task ? (
          <>
            <div className="flex shrink-0 items-center justify-between px-3 py-2.5">
              <span className="flex items-center gap-1.5 text-[12px] font-medium text-muted select-none">
                <Network size={14} strokeWidth={1.75} className="text-faint" />
                Agents
                <Badge size="xs" mono>
                  {nodes.length}
                </Badge>
              </span>
              {rootNode && (
                <IconButton
                  size="sm"
                  tooltip="招聘子节点"
                  tooltipSide="bottom"
                  onClick={() => onRecruitNode(rootNode)}
                  className="-my-1"
                >
                  <UserPlus />
                </IconButton>
              )}
            </div>
            <OrgTree
              nodes={nodes}
              presets={presets}
              interactionsByNode={interactionsByNode}
              rootNodeId={task.root_node_id}
              selectedNodeId={selectedNodeId}
              onSelect={onSelectNode}
              onRecruit={onRecruitNode}
              onHandoffNode={onHandoffNode}
              onRename={handleRename}
              onMove={handleMove}
              onStart={onStartNode}
              onRestart={handleRestart}
              onStop={handleStop}
              onDelete={onDeleteNode}
            />
          </>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-3.5 px-6 py-8 text-center">
            <div className="flex h-11 w-11 items-center justify-center rounded-[var(--as-radius-md)] border border-line bg-elevated text-muted">
              <FolderClosed size={20} strokeWidth={1.75} />
            </div>
            <div className="space-y-1.5">
              <p className="text-[14px] font-medium text-ink">
                {project ? '还没有任务' : '还没有项目'}
              </p>
              <p className="text-[13px] leading-relaxed text-muted">
                {project ? '创建任务以组建 Agent 团队' : '关联本地目录开始协作'}
              </p>
            </div>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => (project ? onNewTask() : onNewProject())}
            >
              <Plus />
              {project ? '新建任务' : '新建项目'}
            </Button>
          </div>
        )}
      </div>

      <ResizeHandle
        side="right"
        label="调整侧栏宽度"
        value={panel.width}
        min={minWidth}
        max={maxWidth}
        resizing={panel.resizing}
        onResizeStart={panel.startResize}
        onChange={panel.setWidth}
        onReset={panel.resetWidth}
      />
    </aside>
  )
})
