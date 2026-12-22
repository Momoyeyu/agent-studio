import { ChevronsDownUp, ChevronsUpDown, ListFilter, Plus } from 'lucide-react'
import { memo } from 'react'
import { IconButton, useToast } from '@/ui'
import type { AgentNode } from '../../../shared/types.ts'
import { api } from '../api.ts'
import { useAgentSidebarFilter } from '../hooks/useAgentSidebarFilter.ts'
import { useOrgTreeCollapse } from '../hooks/useOrgTreeCollapse.ts'
import type { WorkspaceDialogsState } from '../hooks/useWorkspaceDialogs.ts'
import type { StudioStore } from '../store.ts'
import { OrgTree } from './OrgTree.tsx'
import type { SidebarTask } from './workspace-tree.ts'

interface TaskAgentsProps {
  item: SidebarTask
  store: Pick<StudioStore, 'presets' | 'interactionsByNode' | 'selectedNodeId' | 'navigateToNode'>
  dialogs: WorkspaceDialogsState
  onError: (error: unknown) => void
}

export const TaskAgents = memo(function TaskAgents({
  item: { task, nodes, agentQuery },
  store: { presets, interactionsByNode, selectedNodeId, navigateToNode },
  dialogs,
  onError,
}: TaskAgentsProps) {
  const toast = useToast()
  const { attentionOnly, toggleAttention, filter, clearFilter } = useAgentSidebarFilter(
    task.id,
    nodes,
    presets,
    interactionsByNode,
    agentQuery
  )
  const collapse = useOrgTreeCollapse(task.id, nodes, interactionsByNode)
  const handleMove = async (node: AgentNode, target: AgentNode | null) => {
    await api.moveNode(task.id, node.id, target?.id ?? null)
    toast.success(
      target ? `已将 ${node.name} 移至 ${target.name} 下` : `已将 ${node.name} 提升为顶层节点`
    )
  }

  return (
    <div className="ml-7 border-l border-line pb-1 @max-[250px]/sidebar:ml-2">
      <div className="flex items-center justify-between gap-1 pr-1 pl-3">
        <span className="truncate text-[12px] text-muted">
          Agent · {filter.active ? `${filter.matchCount}/${nodes.length}` : nodes.length}
        </span>
        <div className="flex shrink-0 items-center gap-0.5">
          <IconButton
            size="xs"
            tooltip="新建顶层 Agent"
            onClick={() => dialogs.setRecruitRootTask(task)}
          >
            <Plus />
          </IconButton>
          <IconButton
            size="xs"
            active={attentionOnly}
            disabled={Boolean(agentQuery)}
            tooltip={attentionOnly ? '显示全部 Agent' : '仅看待处理（需决策 / 未读）'}
            onClick={toggleAttention}
          >
            <ListFilter />
          </IconButton>
          <IconButton
            size="xs"
            disabled={!collapse.hasParents || filter.active}
            tooltip={collapse.allCollapsed ? '全部展开' : '全部折叠'}
            onClick={collapse.toggleAllCollapse}
          >
            {collapse.allCollapsed ? <ChevronsUpDown /> : <ChevronsDownUp />}
          </IconButton>
        </div>
      </div>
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
        onSelect={(nodeId) =>
          navigateToNode({ projectId: task.project_id, taskId: task.id, nodeId })
        }
        onRecruit={dialogs.setRecruitParent}
        onOpenSettings={dialogs.setNodeSettingsNode}
        onHandoffNode={dialogs.setHandoffNode}
        onRename={async (node, name) => {
          await api.renameNode(task.id, node.id, name)
        }}
        onMove={handleMove}
        onRestart={(node) => void api.restartNode(task.id, node.id).catch(onError)}
        onDelete={dialogs.setDeleteNode}
      />
    </div>
  )
})
