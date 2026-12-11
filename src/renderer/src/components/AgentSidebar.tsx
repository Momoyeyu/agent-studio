import { FolderClosed, Network, Plus, UserPlus } from 'lucide-react'
import { Badge, Button, IconButton, ResizeHandle, useToast } from '@/ui'
import type { AgentNode, NodeMovePosition, Project, Task } from '../../../shared/types.ts'
import { api } from '../api.ts'
import type { usePanelWidth } from '../hooks/usePanelWidth.ts'
import type { useStudioStore } from '../store.ts'
import { OrgTree } from './OrgTree.tsx'

type StudioStore = ReturnType<typeof useStudioStore>

export const AgentSidebar = ({
  store,
  project,
  task,
  rootNode,
  panel,
  minWidth,
  maxWidth,
  onStartNode,
  onRecruitNode,
  onHandoffNode,
  onDeleteNode,
  onNewProject,
  onNewTask,
  onError,
}: {
  store: StudioStore
  project: Project | null
  task: Task | null
  rootNode: AgentNode | null
  panel: ReturnType<typeof usePanelWidth>
  minWidth: number
  maxWidth: number
  onStartNode: (node: AgentNode) => void
  onRecruitNode: (node: AgentNode) => void
  onHandoffNode: (node: AgentNode) => void
  onDeleteNode: (node: AgentNode) => void
  onNewProject: () => void
  onNewTask: () => void
  onError: (err: unknown) => void
}) => {
  const toast = useToast()

  const handleMove = async (node: AgentNode, target: AgentNode, position: NodeMovePosition) => {
    const result = await api.moveNode(node.task_id, node.id, target.id, position)
    if (result.reordered_only) {
      toast.success(`已调整 ${node.name} 的顺序`)
    } else if (result.promoted_root) {
      toast.success(`已将 ${target.name} 设为顶层 Boss，${node.name} 移至其下`)
    } else {
      const parentName =
        position === 'inside'
          ? target.name
          : (store.nodes.find((n) => n.id === target.parent_id)?.name ?? target.name)
      toast.success(`已将 ${node.name} 移至 ${parentName} 下`)
    }
  }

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
                  {store.nodes.length}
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
              nodes={store.nodes}
              presets={store.presets}
              interactionsByNode={store.interactionsByNode}
              rootNodeId={task.root_node_id}
              selectedNodeId={store.selectedNodeId}
              onSelect={store.selectNodeAndMarkRead}
              onRecruit={onRecruitNode}
              onHandoffNode={onHandoffNode}
              onRename={async (node, name) => {
                await api.renameNode(node.task_id, node.id, name)
              }}
              onMove={handleMove}
              onStart={onStartNode}
              onRestart={(node) => {
                void api.restartNode(node.task_id, node.id).catch(onError)
              }}
              onStop={(node) => {
                void api.stopNode(node.task_id, node.id).catch(onError)
              }}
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
}
