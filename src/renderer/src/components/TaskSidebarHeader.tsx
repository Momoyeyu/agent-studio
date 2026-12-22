import { FolderPlus, Plus } from 'lucide-react'
import { memo, type RefObject } from 'react'
import { Button, IconButton } from '@/ui'
import { SidebarSearch } from './SidebarSearch.tsx'

interface TaskSidebarHeaderProps {
  query: string
  onQueryChange: (query: string) => void
  searchOpen: boolean
  onSearchOpenChange: (open: boolean) => void
  searchInputRef: RefObject<HTMLInputElement | null>
  onNewTask: () => void
  onNewProject: () => void
}

export const TaskSidebarHeader = memo(function TaskSidebarHeader({
  onNewTask,
  onNewProject,
  ...searchProps
}: TaskSidebarHeaderProps) {
  return (
    <div className="shrink-0">
      <div className="flex items-center gap-1 px-2 pt-2 pb-1.5">
        <Button
          variant="ghost"
          size="sm"
          onClick={onNewTask}
          className="h-9 min-w-0 flex-1 justify-start gap-2 px-2.5 text-[13.5px] text-ink"
        >
          <Plus /> 新建任务
        </Button>
        <IconButton size="sm" tooltip="新建项目" tooltipSide="bottom" onClick={onNewProject}>
          <FolderPlus />
        </IconButton>
      </div>
      <div className="px-2 empty:hidden [&:not(:empty)]:pb-2">
        <SidebarSearch {...searchProps} placeholder="搜索项目、任务或 Agent…" />
      </div>
    </div>
  )
})
