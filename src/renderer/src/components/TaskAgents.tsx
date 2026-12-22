import { ChevronsDownUp, ChevronsUpDown, ListFilter, Plus } from 'lucide-react'
import { memo, useEffect, useRef, useState } from 'react'
import { IconButton, useToast } from '@/ui'
import type { AgentNode } from '../../../shared/types.ts'
import { api } from '../api.ts'
import { useAgentSidebarFilter } from '../hooks/useAgentSidebarFilter.ts'
import { useOrgTreeCollapse } from '../hooks/useOrgTreeCollapse.ts'
import type { WorkspaceDialogsState } from '../hooks/useWorkspaceDialogs.ts'
import { REVEAL_NODE_EVENT, type RevealNodeDetail } from '../notification-navigation.ts'
import type { StudioStore } from '../store.ts'
import { OrgTree } from './OrgTree.tsx'
import { SIDEBAR_CLEAR_FILTER_EVENT } from './org-tree-filter.ts'
import { SidebarSearch } from './SidebarSearch.tsx'
import type { SidebarTask } from './workspace-tree.ts'

interface TaskAgentsProps {
  item: SidebarTask
  store: Pick<StudioStore, 'presets' | 'interactionsByNode' | 'selectedNodeId' | 'navigateToNode'>
  dialogs: WorkspaceDialogsState
  visible: boolean
  onClearGlobalSearch: () => void
  onError: (error: unknown) => void
}

const useTaskAgentSearch = (
  taskId: string,
  agentQuery: string,
  onClearGlobalSearch: () => void
) => {
  const [localQuery, setLocalQuery] = useState('')
  useEffect(() => {
    if (agentQuery) setLocalQuery('')
  }, [agentQuery])
  useEffect(() => {
    const clear = (event: Event) => {
      const target = (event as CustomEvent<{ taskId?: string }>).detail?.taskId
      if (!target || target === taskId) setLocalQuery('')
    }
    window.addEventListener(SIDEBAR_CLEAR_FILTER_EVENT, clear)
    return () => window.removeEventListener(SIDEBAR_CLEAR_FILTER_EVENT, clear)
  }, [taskId])

  const onQueryChange = (value: string) => {
    setLocalQuery(value)
    if (agentQuery) onClearGlobalSearch()
  }

  return { query: agentQuery || localQuery, onQueryChange }
}

const useAgentScroll = (taskId: string, selectedNodeId: string | null, visible: boolean) => {
  const list = useRef<HTMLDivElement>(null)
  const [reveal, setReveal] = useState<RevealNodeDetail | null>(null)
  useEffect(() => {
    const onReveal = (event: Event) => {
      const detail = (event as CustomEvent<RevealNodeDetail>).detail
      if (detail?.taskId === taskId) setReveal(detail)
    }
    window.addEventListener(REVEAL_NODE_EVENT, onReveal)
    return () => window.removeEventListener(REVEAL_NODE_EVENT, onReveal)
  }, [taskId])

  // biome-ignore lint/correctness/useExhaustiveDependencies: repeat explicit reveals even when the selection has not changed
  useEffect(() => {
    if (!visible || !selectedNodeId) return
    const frame = requestAnimationFrame(() => {
      list.current
        ?.querySelector(`[data-node-id="${CSS.escape(selectedNodeId)}"]`)
        ?.scrollIntoView({ block: 'nearest' })
    })
    return () => cancelAnimationFrame(frame)
  }, [selectedNodeId, reveal, visible])

  return list
}

export const TaskAgents = memo(function TaskAgents({
  item: { task, nodes, agentQuery },
  store: { presets, interactionsByNode, selectedNodeId, navigateToNode },
  dialogs,
  visible,
  onClearGlobalSearch,
  onError,
}: TaskAgentsProps) {
  const toast = useToast()
  const { query, onQueryChange } = useTaskAgentSearch(task.id, agentQuery, onClearGlobalSearch)
  const { attentionOnly, toggleAttention, filter, clearFilter } = useAgentSidebarFilter(
    task.id,
    nodes,
    presets,
    interactionsByNode,
    query
  )
  const collapse = useOrgTreeCollapse(task.id, nodes, interactionsByNode)
  const selected = nodes.some((node) => node.id === selectedNodeId) ? selectedNodeId : null
  const list = useAgentScroll(task.id, selected, visible)
  const handleMove = async (node: AgentNode, target: AgentNode | null) => {
    await api.moveNode(task.id, node.id, target?.id ?? null)
    toast.success(
      target ? `已将 ${node.name} 移至 ${target.name} 下` : `已将 ${node.name} 提升为顶层节点`
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 px-2 pt-1 pb-2">
        <SidebarSearch query={query} onQueryChange={onQueryChange} placeholder="搜索 Agent…" />
      </div>
      <div className="flex shrink-0 items-center justify-between gap-1 px-2 pb-1">
        <span className="truncate text-[12px] font-medium text-muted">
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
            disabled={Boolean(query.trim())}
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
      <div ref={list} className="as-scroll min-h-0 flex-1 overflow-y-auto pb-2">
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
          onClearFilter={() => {
            onQueryChange('')
            clearFilter()
          }}
          onSelect={(nodeId) =>
            navigateToNode({ projectId: task.project_id, taskId: task.id, nodeId })
          }
          onRecruit={dialogs.setRecruitParent}
          onOpenSettings={dialogs.setNodeSettingsNode}
          onHandoffNode={dialogs.setHandoffNode}
          onOpenHistory={dialogs.setHistoryNode}
          onOpenNative={dialogs.setNativeNode}
          onRename={async (node, name) => {
            await api.renameNode(task.id, node.id, name)
          }}
          onMove={handleMove}
          onRestart={(node) => void api.restartNode(task.id, node.id).catch(onError)}
          onDelete={dialogs.setDeleteNode}
        />
      </div>
    </div>
  )
})
