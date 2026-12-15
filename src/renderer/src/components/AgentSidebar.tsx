import { FolderClosed, Plus } from 'lucide-react'
import { memo, type RefObject, useCallback, useRef } from 'react'
import { Button, ResizeHandle, useToast } from '@/ui'
import type {
  AgentNode,
  CommandPreset,
  NodeInteractionState,
  NodeMovePosition,
  Project,
  Task,
} from '../../../shared/types.ts'
import { api } from '../api.ts'
import { useAgentSidebarFilter } from '../hooks/useAgentSidebarFilter.ts'
import { useOrgTreeCollapse } from '../hooks/useOrgTreeCollapse.ts'
import type { usePanelWidth } from '../hooks/usePanelWidth.ts'
import { AgentSidebarHeader } from './AgentSidebarHeader.tsx'
import { OrgTree } from './OrgTree.tsx'

interface AgentSidebarProps {
  nodes: AgentNode[]
  presets: CommandPreset[]
  interactionsByNode: Record<string, NodeInteractionState>
  selectedNodeId: string | null
  project: Project | null
  task: Task | null
  panel: ReturnType<typeof usePanelWidth>
  minWidth: number
  maxWidth: number
  searchOpen: boolean
  onSearchOpenChange: (open: boolean) => void
  searchInputRef: RefObject<HTMLInputElement | null>
  onCollapseSidebar: () => void
  isMac: boolean
  onSelectNode: (nodeId: string) => void
  onStartNode: (node: AgentNode) => void
  onRecruitNode: (node: AgentNode) => void
  onRecruitTopLevel: (task: Task) => void
  onOpenNodeSettings: (node: AgentNode) => void
  onHandoffNode: (node: AgentNode) => void
  onDeleteNode: (node: AgentNode) => void
  onNewProject: () => void
  onNewTask: () => void
  onError: (err: unknown) => void
}

const SidebarEmptyPrompt = ({
  project,
  onNewProject,
  onNewTask,
}: {
  project: Project | null
  onNewProject: () => void
  onNewTask: () => void
}) => (
  <div className="flex flex-1 flex-col items-center justify-center gap-3.5 px-6 py-8 text-center">
    <div className="flex h-11 w-11 items-center justify-center rounded-[var(--as-radius-md)] border border-line bg-elevated text-muted">
      <FolderClosed size={20} strokeWidth={1.75} />
    </div>
    <div className="space-y-1.5">
      <p className="text-[14px] font-medium text-ink">{project ? '还没有任务' : '还没有项目'}</p>
      <p className="text-[13px] leading-relaxed text-muted">
        {project ? '创建任务以组建 Agent 团队' : '关联本地目录开始协作'}
      </p>
    </div>
    <Button variant="secondary" size="sm" onClick={() => (project ? onNewTask() : onNewProject())}>
      <Plus />
      {project ? '新建任务' : '新建项目'}
    </Button>
  </div>
)

type SidebarTaskContentProps = Pick<
  AgentSidebarProps,
  | 'nodes'
  | 'presets'
  | 'interactionsByNode'
  | 'selectedNodeId'
  | 'searchOpen'
  | 'onSearchOpenChange'
  | 'searchInputRef'
  | 'onCollapseSidebar'
  | 'isMac'
  | 'onSelectNode'
  | 'onStartNode'
  | 'onRecruitNode'
  | 'onRecruitTopLevel'
  | 'onOpenNodeSettings'
  | 'onHandoffNode'
  | 'onDeleteNode'
  | 'onError'
> & {
  task: Task
}

const SidebarTaskContent = ({
  nodes,
  presets,
  interactionsByNode,
  selectedNodeId,
  task,
  searchOpen,
  onSearchOpenChange,
  searchInputRef,
  onCollapseSidebar,
  isMac,
  onSelectNode,
  onStartNode,
  onRecruitNode,
  onRecruitTopLevel,
  onOpenNodeSettings,
  onHandoffNode,
  onDeleteNode,
  onError,
}: SidebarTaskContentProps) => {
  const toast = useToast()
  const nodesRef = useRef(nodes)
  nodesRef.current = nodes
  const taskId = task.id
  const { query, setQuery, attentionOnly, toggleAttention, filter, clearFilter } =
    useAgentSidebarFilter(taskId, nodes, presets, interactionsByNode)
  const collapse = useOrgTreeCollapse(taskId, nodes, interactionsByNode)

  const handleMove = useCallback(
    async (node: AgentNode, target: AgentNode | null, position: NodeMovePosition) => {
      const result = await api.moveNode(node.task_id, node.id, target ? target.id : null, position)
      const movedToRoot =
        !target || (position !== 'inside' && target.parent_id === null && node.parent_id !== null)
      if (result.reordered_only) {
        toast.success(`已调整 ${node.name} 的顺序`)
      } else if (result.promoted_root || movedToRoot) {
        toast.success(`已将 ${node.name} 提升为顶层节点`)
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
    (node: AgentNode) => void api.restartNode(node.task_id, node.id).catch(onError),
    [onError]
  )
  const handleStop = useCallback(
    (node: AgentNode) => void api.stopNode(node.task_id, node.id).catch(onError),
    [onError]
  )

  return (
    <>
      <AgentSidebarHeader
        totalCount={nodes.length}
        matchCount={filter.matchCount}
        filterActive={filter.active}
        query={query}
        onQueryChange={setQuery}
        searchOpen={searchOpen}
        onSearchOpenChange={onSearchOpenChange}
        searchInputRef={searchInputRef}
        attentionOnly={attentionOnly}
        onToggleAttention={toggleAttention}
        allCollapsed={collapse.allCollapsed}
        hasParents={collapse.hasParents}
        onToggleAllCollapse={collapse.toggleAllCollapse}
        onCollapseSidebar={onCollapseSidebar}
        onRecruitTopLevel={() => onRecruitTopLevel(task)}
        isMac={isMac}
      />
      <OrgTree
        nodes={nodes}
        presets={presets}
        interactionsByNode={interactionsByNode}
        rootNodeId={task.root_node_id}
        selectedNodeId={selectedNodeId}
        filter={filter}
        collapsed={collapse.collapsed}
        expandNode={collapse.expandNode}
        toggleCollapse={collapse.toggleCollapse}
        onClearFilter={clearFilter}
        onSelect={onSelectNode}
        onRecruit={onRecruitNode}
        onOpenSettings={onOpenNodeSettings}
        onHandoffNode={onHandoffNode}
        onRename={handleRename}
        onMove={handleMove}
        onStart={onStartNode}
        onRestart={handleRestart}
        onStop={handleStop}
        onDelete={onDeleteNode}
      />
    </>
  )
}

export const AgentSidebar = memo(function AgentSidebar(props: AgentSidebarProps) {
  const { task, project, panel, minWidth, maxWidth, onCollapseSidebar, onNewProject, onNewTask } =
    props

  return (
    <aside
      className="relative flex shrink-0 flex-col border-r border-line bg-panel"
      style={{ width: panel.width }}
    >
      <div className="as-scroll flex min-h-0 flex-1 flex-col overflow-y-auto pb-3">
        {task ? (
          <SidebarTaskContent {...props} task={task} />
        ) : (
          <SidebarEmptyPrompt project={project} onNewProject={onNewProject} onNewTask={onNewTask} />
        )}
      </div>

      <ResizeHandle
        side="right"
        label="调整侧栏宽度（双击折叠）"
        value={panel.width}
        min={minWidth}
        max={maxWidth}
        resizing={panel.resizing}
        onResizeStart={panel.startResize}
        onChange={panel.setWidth}
        onReset={onCollapseSidebar}
      />
    </aside>
  )
})
