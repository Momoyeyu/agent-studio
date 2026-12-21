import { Inbox, Moon, Pencil, Plus, Settings2, Sun, Trash2 } from 'lucide-react'
import { memo, type RefObject } from 'react'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
  cn,
  IconButton,
  StatusDot,
} from '@/ui'
import type { Project } from '../../../shared/types.ts'
import { api } from '../api.ts'
import type { AppTheme } from '../theme.ts'
import { formatProjectAttentionTooltip, type ProjectAttentionSummary } from '../workspace-badges.ts'
import { RAIL_WIDTH } from './AppHeader.tsx'

const IS_MAC = api.platform === 'darwin'

const settingsTooltip = (showSkillDot: boolean): string => {
  if (showSkillDot) return '设置（Skill / CLI 自动更新需处理）'
  return IS_MAC ? '设置（⌘,）' : '设置（Ctrl+,）'
}

const ProjectAttentionDot = ({
  attention,
  tooltip,
}: {
  attention?: ProjectAttentionSummary
  tooltip: string
}) => {
  const status = attention?.status
  if (status === 'escalated' || (!status && (attention?.unreadCount ?? 0) > 0)) {
    return (
      <span
        title={tooltip}
        aria-hidden="true"
        className={cn(
          'pointer-events-none absolute top-1.5 right-1.5 h-2 w-2 rounded-full ring-2 ring-app',
          status === 'escalated' ? 'bg-warning' : 'bg-accent'
        )}
      />
    )
  }
  return status ? (
    <StatusDot
      status={status}
      size="sm"
      title={tooltip}
      className="pointer-events-none absolute top-1.5 right-1.5 ring-2 ring-app"
    />
  ) : null
}

const RailButton = ({
  active,
  attention,
  name,
  onClick,
  children,
}: {
  active: boolean
  attention?: ProjectAttentionSummary
  name: string
  onClick: () => void
  children: React.ReactNode
}) => {
  const tooltip = formatProjectAttentionTooltip(name, attention)
  return (
    <div className="relative flex items-center justify-center">
      <IconButton
        size="lg"
        active={active}
        tooltip={tooltip}
        tooltipSide="right"
        aria-label={tooltip}
        aria-current={active ? 'page' : undefined}
        onClick={onClick}
        className={cn(
          'h-10 w-10 rounded-xl text-[15px] font-semibold',
          active ? 'bg-selected text-ink' : 'bg-fill-1 text-muted hover:bg-fill-2 hover:text-ink'
        )}
      >
        {active && (
          <span
            aria-hidden="true"
            className="absolute top-1/2 -left-[14px] h-5 w-[3px] -translate-y-1/2 rounded-full bg-accent"
          />
        )}
        {children}
      </IconButton>
      <ProjectAttentionDot attention={attention} tooltip={tooltip} />
    </div>
  )
}

const ProjectRailItem = memo(function ProjectRailItem({
  project,
  active,
  attention,
  onSelect,
  onRename,
  onEdit,
  onDelete,
}: {
  project: Project
  active: boolean
  attention: ProjectAttentionSummary | undefined
  onSelect: (project: Project) => void
  onRename: (project: Project) => void
  onEdit: (project: Project) => void
  onDelete: (project: Project) => void
}) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div>
          <RailButton
            name={project.name}
            active={active}
            attention={attention}
            onClick={() => onSelect(project)}
          >
            <span aria-hidden="true">
              {project.emoji ?? project.name.slice(0, 1).toUpperCase()}
            </span>
          </RailButton>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem icon={<Settings2 />} onSelect={() => onEdit(project)}>
          项目设置（名称与目录）
        </ContextMenuItem>
        <ContextMenuItem icon={<Pencil />} onSelect={() => onRename(project)}>
          重命名项目
        </ContextMenuItem>
        <ContextMenuItem icon={<Trash2 />} danger onSelect={() => onDelete(project)}>
          删除项目
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
})

export const ProjectRail = memo(function ProjectRail({
  projects,
  selectedProjectId,
  attentionByProject,
  settingsOpen,
  settingsGearRef,
  theme,
  showSkillDot,
  onSelectProject,
  onNewProject,
  onRenameProject,
  onEditProject,
  onDeleteProject,
  onToggleTheme,
  onToggleSettings,
}: {
  projects: Project[]
  selectedProjectId: string | null
  attentionByProject?: ReadonlyMap<string | null, ProjectAttentionSummary>
  settingsOpen: boolean
  settingsGearRef: RefObject<HTMLButtonElement | null>
  theme: AppTheme
  showSkillDot: boolean
  onSelectProject: (project: Project | null) => void
  onNewProject: () => void
  onRenameProject: (project: Project) => void
  onEditProject: (project: Project) => void
  onDeleteProject: (project: Project) => void
  onToggleTheme: () => void
  onToggleSettings: () => void
}) {
  return (
    <nav
      aria-label="项目"
      className="flex shrink-0 flex-col items-center justify-between border-r border-line bg-app pt-2.5 pb-3"
      style={{ width: RAIL_WIDTH }}
    >
      <RailButton
        name="独立任务"
        active={!settingsOpen && selectedProjectId === null}
        attention={attentionByProject?.get(null)}
        onClick={() => onSelectProject(null)}
      >
        <Inbox />
      </RailButton>
      <div className="my-2 h-px w-6 shrink-0 bg-line" aria-hidden="true" />
      <div className="as-scroll flex min-h-0 w-full flex-1 flex-col items-center gap-2 overflow-y-auto px-2 pb-2">
        {projects.map((project) => (
          <ProjectRailItem
            key={project.id}
            project={project}
            active={!settingsOpen && project.id === selectedProjectId}
            attention={attentionByProject?.get(project.id)}
            onSelect={onSelectProject}
            onRename={onRenameProject}
            onEdit={onEditProject}
            onDelete={onDeleteProject}
          />
        ))}
      </div>
      <div className="flex shrink-0 flex-col items-center gap-1.5 pt-2">
        <IconButton size="lg" tooltip="新建项目" tooltipSide="right" onClick={onNewProject}>
          <Plus />
        </IconButton>
        <div aria-hidden="true" className="my-0.5 h-px w-6 bg-line" />
        <IconButton
          size="lg"
          tooltip={theme === 'dark' ? '切换为浅色模式' : '切换为深色模式'}
          tooltipSide="right"
          onClick={onToggleTheme}
        >
          {theme === 'dark' ? <Sun /> : <Moon />}
        </IconButton>
        <div className="relative">
          <IconButton
            ref={settingsGearRef}
            size="lg"
            active={settingsOpen}
            aria-expanded={settingsOpen}
            tooltip={settingsTooltip(showSkillDot)}
            tooltipSide="right"
            onClick={onToggleSettings}
          >
            <Settings2 />
          </IconButton>
          {showSkillDot && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-1.5 right-1.5 h-2 w-2 rounded-full bg-warning ring-2 ring-app"
            />
          )}
        </div>
      </div>
    </nav>
  )
})
