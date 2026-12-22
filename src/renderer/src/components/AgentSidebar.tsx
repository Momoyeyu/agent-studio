import { Moon, Settings2, Sun } from 'lucide-react'
import { type KeyboardEvent, memo } from 'react'
import { Button, IconButton, ResizeHandle } from '@/ui'
import { api } from '../api.ts'
import { useDragScroll } from '../hooks/useDragScroll.ts'
import type { WorkspaceTree } from '../hooks/useWorkspaceTree.ts'
import { SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH } from '../reports-types.ts'
import type { ProjectAttentionSummary, TaskAttentionSummary } from '../workspace-badges.ts'
import { AgentSidebarHeader } from './AgentSidebarHeader.tsx'
import { ProjectRow, TaskRow } from './SidebarRows.tsx'
import { TaskAgents } from './TaskAgents.tsx'
import { groupName, type TaskGroup } from './workspace-tree.ts'
import type { WorkspaceShellProps } from './workspace-types.ts'

interface AgentSidebarProps
  extends Pick<
    WorkspaceShellProps,
    'store' | 'panels' | 'dialogs' | 'settings' | 'theme' | 'actions'
  > {
  tree: WorkspaceTree
  showSkillDot: boolean
  attentionByProject: ReadonlyMap<string | null, ProjectAttentionSummary>
  attentionByTask: ReadonlyMap<string, TaskAttentionSummary>
}

const SidebarFooter = ({
  theme,
  settings,
  showSkillDot,
}: Pick<AgentSidebarProps, 'theme' | 'settings' | 'showSkillDot'>) => (
  <div className="flex shrink-0 items-center gap-1 border-t border-line px-2 py-2">
    <Button
      ref={settings.settingsGearRef}
      variant="ghost"
      size="sm"
      className="min-w-0 flex-1 justify-start gap-2 px-2.5"
      title={api.platform === 'darwin' ? '设置（⌘,）' : '设置（Ctrl+,）'}
      aria-expanded={settings.settingsOpen}
      onClick={settings.toggleSettings}
    >
      <Settings2 /> 设置
      {showSkillDot && (
        <span className="h-2 w-2 rounded-full bg-warning" title="Skill / CLI 自动更新需处理" />
      )}
    </Button>
    <IconButton
      size="sm"
      tooltip={theme.theme === 'dark' ? '切换为浅色模式' : '切换为深色模式'}
      tooltipSide="top"
      onClick={theme.toggleTheme}
    >
      {theme.theme === 'dark' ? <Sun /> : <Moon />}
    </IconButton>
  </div>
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

interface SidebarGroupProps
  extends Pick<
    AgentSidebarProps,
    'store' | 'dialogs' | 'actions' | 'attentionByTask' | 'attentionByProject'
  > {
  group: TaskGroup
  tree: WorkspaceTree
}

const SidebarGroup = ({
  group: { project, tasks },
  tree,
  store,
  dialogs,
  actions,
  attentionByProject,
  attentionByTask,
}: SidebarGroupProps) => {
  const id = project?.id ?? null
  const active = id === store.selectedProjectId
  const disclosure = tree.groupDisclosure(id)
  const open = disclosure.expanded
  const { drag } = tree
  const dropTarget = drag.hovered === id

  return (
    <section
      aria-label={groupName(project)}
      data-project-id={id ?? ''}
      data-task-drop-target={dropTarget || undefined}
      {...drag.dropProps(project)}
      className="space-y-0.5 rounded-as-sm data-[task-drop-target=true]:bg-accent/5"
    >
      <ProjectRow
        project={project}
        active={active}
        attention={attentionByProject.get(id)}
        {...disclosure}
        dropTarget={dropTarget}
        onSelect={() => {
          disclosure.onOpenChange(true)
          actions.selectProject(project)
        }}
        dialogs={dialogs}
      />
      {open && tasks.length === 0 && (active || !project) && !tree.query.trim() && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => dialogs.openTaskInProject(id)}
          className="ml-10 h-7 px-2 text-[12px] font-normal text-muted"
        >
          {dropTarget ? '松开移入任务' : '新建任务或拖到这里'}
        </Button>
      )}
      {open &&
        tasks.map((item) => {
          const { task, nodes } = item
          const branch = tree.taskDisclosure(item)
          return (
            <div key={task.id}>
              <TaskRow
                item={item}
                active={task.id === store.selectedTaskId}
                attention={attentionByTask.get(task.id)}
                {...branch}
                onSelect={() => {
                  store.setSelectedTaskId(task.id)
                  if (nodes.length > 1) branch.onOpenChange(true)
                }}
                dialogs={dialogs}
                drag={drag}
              />
              {branch.expanded && (
                <TaskAgents
                  item={item}
                  store={store}
                  dialogs={dialogs}
                  onError={actions.reportError}
                />
              )}
            </div>
          )
        })}
    </section>
  )
}

export const AgentSidebar = memo(function AgentSidebar({
  tree,
  panels,
  store,
  dialogs,
  settings,
  theme,
  showSkillDot,
  actions,
  attentionByProject,
  attentionByTask,
}: AgentSidebarProps) {
  const panel = panels.sidebar
  const scrollProps = useDragScroll(tree.drag.draggingId !== null)

  return (
    <aside
      aria-label="工作区侧栏"
      hidden={settings.settingsOpen}
      inert={settings.settingsOpen}
      className="@container/sidebar relative flex shrink-0 flex-col border-r border-line bg-panel"
      style={{ width: panel.width }}
    >
      <AgentSidebarHeader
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
        className="as-scroll min-h-0 flex-1 space-y-2 overflow-y-auto px-2 pt-1 pb-3"
      >
        {tree.groups.map((group) => (
          <SidebarGroup
            key={group.project?.id ?? ''}
            group={group}
            tree={tree}
            store={store}
            dialogs={dialogs}
            actions={actions}
            attentionByProject={attentionByProject}
            attentionByTask={attentionByTask}
          />
        ))}
        {tree.groups.length === 0 && (
          <div className="px-1 py-6 text-center text-[13px] text-muted">
            <p>没有匹配的项目、任务或 Agent</p>
            <Button size="sm" variant="ghost" onClick={() => tree.setQuery('')}>
              清空搜索
            </Button>
          </div>
        )}
      </nav>
      <SidebarFooter theme={theme} settings={settings} showSkillDot={showSkillDot} />
      <ResizeHandle
        side="right"
        label="调整侧栏宽度（双击折叠）"
        value={panel.width}
        min={SIDEBAR_MIN_WIDTH}
        max={SIDEBAR_MAX_WIDTH}
        resizing={panel.resizing}
        onResizeStart={panel.startResize}
        onChange={panel.setWidth}
        onReset={panels.collapseSidebar}
      />
    </aside>
  )
})
