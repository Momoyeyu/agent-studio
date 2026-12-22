import { Search } from 'lucide-react'
import { memo } from 'react'
import { IconButton } from '@/ui'
import type { WorkspaceTree } from '../hooks/useWorkspaceTree.ts'
import type { TaskAttentionSummary } from '../workspace-badges.ts'
import { TaskSwitcher } from './TaskSwitcher.tsx'
import { groupName, type SidebarTask } from './workspace-tree.ts'
import type { WorkspaceShellProps } from './workspace-types.ts'

interface AgentSidebarHeaderProps extends Pick<WorkspaceShellProps, 'store' | 'dialogs'> {
  item: SidebarTask
  tree: WorkspaceTree
  attentionByTask: ReadonlyMap<string, TaskAttentionSummary>
  onArchiveTask: (taskId: string) => void
  onGlobalSearch?: () => void
}

export const AgentSidebarHeader = memo(function AgentSidebarHeader({
  item,
  store,
  dialogs,
  tree,
  attentionByTask,
  onArchiveTask,
  onGlobalSearch,
}: AgentSidebarHeaderProps) {
  const project = store.projects.find((candidate) => candidate.id === item.task.project_id) ?? null
  return (
    <div className="shrink-0 px-2 pt-2 pb-1">
      <span className="block truncate px-1.5 text-[11.5px] text-muted" title={groupName(project)}>
        {groupName(project)}
      </span>
      <div className="flex min-w-0 items-center gap-0.5">
        <TaskSwitcher
          project={project}
          projects={store.projects}
          tasks={store.activeTasks}
          task={item.task}
          attentionByTask={attentionByTask}
          onSelectTask={tree.selectTask}
          onNewTask={dialogs.openTask}
          onRecruitRoot={dialogs.setRecruitRootTask}
          onSetTaskPinned={tree.setTaskPinned}
          onRenameTask={dialogs.setRenameTaskId}
          onArchiveTask={onArchiveTask}
          onDeleteTask={dialogs.setDeleteTaskId}
          onMoveTask={dialogs.setMoveTaskId}
        />
        {onGlobalSearch && (
          <IconButton size="sm" tooltip="搜索所有项目、任务和 Agent" onClick={onGlobalSearch}>
            <Search />
          </IconButton>
        )}
      </div>
    </div>
  )
})
