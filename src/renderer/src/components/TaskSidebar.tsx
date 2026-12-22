import { ChevronRight } from 'lucide-react'
import { type KeyboardEvent, memo } from 'react'
import { Button, cn, ResizeHandle } from '@/ui'
import { useDragScroll } from '../hooks/useDragScroll.ts'
import type { WorkspaceTree } from '../hooks/useWorkspaceTree.ts'
import type { ProjectAttentionSummary, TaskAttentionSummary } from '../workspace-badges.ts'
import { SidebarFooter } from './SidebarFooter.tsx'
import { ProjectRow, TaskRow } from './SidebarRows.tsx'
import { TaskSidebarHeader } from './TaskSidebarHeader.tsx'
import { groupName, type SidebarTask, type TaskGroup } from './workspace-tree.ts'
import type { WorkspaceShellProps } from './workspace-types.ts'

interface TaskSidebarProps
  extends Pick<
    WorkspaceShellProps,
    'store' | 'panels' | 'dialogs' | 'settings' | 'theme' | 'actions'
  > {
  tree: WorkspaceTree
  showSkillDot: boolean
  attentionByProject: ReadonlyMap<string | null, ProjectAttentionSummary>
  attentionByTask: ReadonlyMap<string, TaskAttentionSummary>
}

type NavigationProps = Pick<
  TaskSidebarProps,
  'tree' | 'store' | 'dialogs' | 'actions' | 'attentionByTask' | 'attentionByProject'
>

const SectionHeading = ({
  name,
  expanded,
  onOpenChange,
}: {
  name: string
  expanded: boolean
  onOpenChange: (expanded: boolean) => void
}) => (
  <Button
    variant="ghost"
    size="sm"
    data-sidebar-row="section"
    aria-expanded={expanded}
    onClick={() => onOpenChange(!expanded)}
    onKeyDown={(event) => {
      if (event.key === 'ArrowRight') onOpenChange(true)
      if (event.key === 'ArrowLeft') onOpenChange(false)
    }}
    className="h-8 w-full min-w-0 justify-start gap-1.5 px-1.5 text-[12px] font-semibold text-muted"
  >
    <ChevronRight className={cn('motion-safe:transition-transform', expanded && 'rotate-90')} />
    <span className="min-w-0 truncate">{name}</span>
  </Button>
)

const navigateRows = (event: KeyboardEvent<HTMLElement>) => {
  const target = event.target
  if (!(target instanceof HTMLElement) || !target.hasAttribute('data-sidebar-row')) return
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
  const rows = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>('[data-sidebar-row]:not(:disabled)')
  )
  const next = rows.indexOf(target) + (event.key === 'ArrowDown' ? 1 : -1)
  event.preventDefault()
  rows[next]?.focus()
}

const NavigationTask = ({
  item,
  tree,
  store,
  dialogs,
  actions,
  attentionByTask,
  origin,
  nested,
}: Pick<NavigationProps, 'tree' | 'store' | 'dialogs' | 'actions' | 'attentionByTask'> & {
  item: SidebarTask
  origin?: string
  nested?: boolean
}) => (
  <TaskRow
    item={item}
    active={item.task.id === store.selectedTaskId}
    attention={attentionByTask.get(item.task.id)}
    origin={origin}
    nested={nested}
    onSelect={() => tree.selectTask(item.task.id)}
    onSetPinned={(pinned) => void tree.setTaskPinned(item.task.id, pinned)}
    onArchive={() => void actions.setTaskArchived(item.task.id, true)}
    dialogs={dialogs}
    drag={tree.drag}
  />
)

const ProjectGroup = ({
  group: { project, tasks },
  showTasks,
  ...props
}: NavigationProps & { group: TaskGroup; showTasks: boolean }) => {
  const { tree, store, dialogs, actions, attentionByProject } = props
  const id = project?.id ?? null
  const active = id === store.selectedProjectId
  const disclosure = tree.groupDisclosure(id)
  const expanded = showTasks && disclosure.expanded
  const dropTarget = tree.drag.hovered === id

  return (
    <section
      aria-label={groupName(project)}
      data-project-id={id ?? ''}
      data-task-drop-target={dropTarget || undefined}
      {...tree.drag.dropProps(project)}
      className="space-y-0.5 rounded-as-sm data-[task-drop-target=true]:bg-accent/5"
    >
      <ProjectRow
        project={project}
        active={active}
        attention={attentionByProject.get(id)}
        expanded={expanded}
        onOpenChange={disclosure.onOpenChange}
        dropTarget={dropTarget}
        onSelect={() => {
          disclosure.onOpenChange(true)
          actions.selectProject(project)
        }}
        dialogs={dialogs}
      />
      {expanded && tasks.length === 0 && active && !tree.query.trim() && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => dialogs.openTaskInProject(id)}
          className="ml-6 h-7 px-2 text-[12px] font-normal text-muted"
        >
          {dropTarget ? '松开移入任务' : '新建任务或拖到这里'}
        </Button>
      )}
      {expanded &&
        tasks.map((item) => <NavigationTask key={item.task.id} {...props} item={item} nested />)}
    </section>
  )
}

const TaskNavigation = (props: NavigationProps) => {
  const { tree, dialogs, store, actions, attentionByProject } = props
  const { pinned, projects, standalone } = tree.navigation
  const pinnedDisclosure = tree.sectionDisclosure('pinned')
  const projectsDisclosure = tree.sectionDisclosure('projects')
  const standaloneDisclosure = tree.sectionDisclosure('standalone')
  const searching = Boolean(tree.query.trim())
  const dragging = tree.drag.draggingId !== null
  const standaloneDrop = tree.drag.hovered === null

  if (tree.groups.length === 0 && searching && !dragging) {
    return (
      <div className="px-1 py-6 text-center text-[13px] text-muted">
        <p>没有匹配的项目、任务或 Agent</p>
        <Button size="sm" variant="ghost" onClick={() => tree.setQuery('')}>
          清空搜索
        </Button>
      </div>
    )
  }

  return (
    <>
      {(!searching || pinned.length > 0) && (
        <section aria-label="置顶任务" className="space-y-0.5">
          <SectionHeading name="置顶任务" {...pinnedDisclosure} />
          {pinnedDisclosure.expanded &&
            pinned.map((item) => (
              <NavigationTask
                key={item.task.id}
                {...props}
                item={item}
                origin={groupName(item.project)}
              />
            ))}
        </section>
      )}
      {(!searching || projects.length > 0 || dragging) && (
        <section aria-label="项目" className="space-y-0.5">
          <SectionHeading name="项目" {...projectsDisclosure} />
          {(projectsDisclosure.expanded || dragging) &&
            projects.map((group) => (
              <ProjectGroup
                key={group.project?.id ?? ''}
                {...props}
                group={group}
                showTasks={projectsDisclosure.expanded}
              />
            ))}
        </section>
      )}
      {(!searching || tree.groups.some((group) => group.project === null) || dragging) && (
        <section
          aria-label="独立任务"
          data-project-id=""
          data-task-drop-target={standaloneDrop || undefined}
          {...tree.drag.dropProps(null)}
          className={cn(
            'space-y-0.5 rounded-as-sm',
            standaloneDrop && 'bg-accent-soft ring-1 ring-inset ring-accent'
          )}
        >
          <ProjectRow
            project={null}
            active={store.selectedProjectId === null}
            attention={attentionByProject.get(null)}
            {...standaloneDisclosure}
            dropTarget={standaloneDrop}
            onSelect={() => {
              standaloneDisclosure.onOpenChange(true)
              actions.selectProject(null)
            }}
            dialogs={dialogs}
          />
          {standaloneDisclosure.expanded &&
            standalone.map((item) => <NavigationTask key={item.task.id} {...props} item={item} />)}
        </section>
      )}
    </>
  )
}

export const TaskSidebar = memo(function TaskSidebar({
  tree,
  panels,
  settings,
  theme,
  showSkillDot,
  ...navigationProps
}: TaskSidebarProps) {
  const panel = panels.sidebar
  const scrollProps = useDragScroll(tree.drag.draggingId !== null)
  const { dialogs } = navigationProps

  return (
    <aside
      id="task-sidebar"
      aria-label="任务导航"
      hidden={settings.settingsOpen}
      inert={settings.settingsOpen}
      className="@container/sidebar relative flex shrink-0 flex-col border-r border-line bg-panel"
      style={{ width: panel.width }}
    >
      <TaskSidebarHeader
        query={tree.query}
        onQueryChange={tree.setQuery}
        searchOpen={panels.sidebarSearchOpen}
        onSearchOpenChange={panels.setSidebarSearchOpen}
        searchInputRef={panels.sidebarSearchInputRef}
        onNewProject={dialogs.openProject}
        onNewTask={dialogs.openTask}
      />
      <nav
        aria-label="项目和任务"
        ref={tree.list}
        {...scrollProps}
        onKeyDown={navigateRows}
        className="as-scroll min-h-0 flex-1 space-y-3 overflow-y-auto px-2 pt-1 pb-3"
      >
        <TaskNavigation {...navigationProps} tree={tree} />
      </nav>
      <SidebarFooter theme={theme} settings={settings} showSkillDot={showSkillDot} />
      <ResizeHandle
        side="right"
        label="调整任务栏宽度（双击折叠）"
        value={panel.width}
        min={panel.min}
        max={panel.max}
        resizing={panel.resizing}
        onResizeStart={panel.startResize}
        onChange={panel.setWidth}
        onReset={panels.collapseSidebar}
      />
    </aside>
  )
})
