import { ArrowLeft, PanelRight } from 'lucide-react'
import { memo, useState } from 'react'
import { Button, cn, IconButton, StatusDot, useCopy } from '@/ui'
import type { AgentNode, CommandPreset, Project, Task } from '../../../shared/types.ts'
import { api } from '../api.ts'
import { useElementWidth } from '../hooks/useElementWidth.ts'
import { useTitlebarInset } from '../hooks/useTitlebarInset.ts'
import { HEADER_NODE_CLUSTER_CLASSES, isCompactHeaderWidth } from './header-layout.ts'
import { BrandMark, CliIcon, RoleBadge } from './icons.tsx'
import { NodeActions } from './NodeActions.tsx'
import { NodeConfigBadges } from './NodeConfigBadges.tsx'
import { TaskSwitcher } from './TaskSwitcher.tsx'

export const RAIL_WIDTH = 56
export const SETTINGS_SIDEBAR_WIDTH = 224
const IS_MAC = api.platform === 'darwin'
export const IS_WINDOWS = api.platform === 'win32'

const reportsToggleTooltip = (open: boolean, unreadCount: number): string => {
  if (open) return '收起关键汇报'
  return unreadCount > 0 ? `展开关键汇报（${unreadCount} 条未读）` : '展开关键汇报'
}

const ReportsToggle = ({
  open,
  unreadCount,
  onToggle,
}: {
  open: boolean
  unreadCount: number
  onToggle: () => void
}) => (
  <div className="relative shrink-0">
    <IconButton
      size="sm"
      active={open}
      tooltip={reportsToggleTooltip(open, unreadCount)}
      aria-label={unreadCount > 0 ? `关键汇报，${unreadCount} 条未读` : '关键汇报'}
      aria-expanded={open}
      aria-controls="task-reports-panel"
      onClick={onToggle}
    >
      <PanelRight />
    </IconButton>
    {unreadCount > 0 && (
      <span
        aria-hidden="true"
        className="pointer-events-none absolute -top-1 -right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 text-[10px] leading-none font-semibold text-accent-ink ring-2 ring-app"
      >
        {unreadCount > 99 ? '99+' : unreadCount}
      </span>
    )}
  </div>
)

const SettingsHeader = ({
  onCloseSettings,
  rightInsetStyle,
}: {
  onCloseSettings: () => void
  rightInsetStyle: React.CSSProperties | undefined
}) => (
  <>
    <div
      className={cn(
        'flex h-full shrink-0 items-center border-r border-line pr-3',
        IS_MAC ? 'pl-[86px]' : 'pl-3.5'
      )}
      style={{ width: RAIL_WIDTH + SETTINGS_SIDEBAR_WIDTH }}
    >
      <Button
        variant="ghost"
        size="sm"
        onClick={onCloseSettings}
        className="titlebar-no-drag -ml-1.5 gap-1.5 px-2.5 text-[14px] font-semibold text-ink hover:bg-fill-2"
      >
        <ArrowLeft />
        设置
      </Button>
    </div>
    <div
      className="flex h-full min-w-0 flex-1 items-center justify-end gap-3 bg-app pr-4 pl-4"
      style={rightInsetStyle}
    >
      <Button variant="secondary" size="sm" onClick={onCloseSettings} className="titlebar-no-drag">
        完成
      </Button>
    </div>
  </>
)

export interface AppHeaderProps {
  settingsOpen: boolean
  sidebarWidth: number
  project: Project | null
  tasks: Task[]
  task: Task | null
  node: AgentNode | null
  preset: CommandPreset | undefined
  presets: CommandPreset[]
  startingNode: boolean
  reportsPanelOpen: boolean
  unreadReportsCount: number
  onCloseSettings: () => void
  onSelectTask: (taskId: string) => void
  onNewTask: () => void
  onRenameTask: (taskId: string) => void
  onDeleteTask: (taskId: string) => void
  onToggleReports: () => void
  onHandoffNode: (node: AgentNode) => void
  onStartNode: (node: AgentNode) => void
  onDeleteNode: (node: AgentNode) => void
}

export const AppHeader = memo(function AppHeader({
  settingsOpen,
  sidebarWidth,
  project,
  tasks,
  task,
  node,
  preset,
  presets,
  startingNode,
  reportsPanelOpen,
  unreadReportsCount,
  onCloseSettings,
  onSelectTask,
  onNewTask,
  onRenameTask,
  onDeleteTask,
  onToggleReports,
  onHandoffNode,
  onStartNode,
  onDeleteNode,
}: AppHeaderProps) {
  const { copy } = useCopy()
  const titlebarInset = useTitlebarInset()
  const [headerElement, setHeaderElement] = useState<HTMLDivElement | null>(null)
  const headerWidth = useElementWidth(headerElement)
  const isCompactHeader = isCompactHeaderWidth(headerWidth)
  const rightInsetStyle = titlebarInset > 0 ? { paddingRight: titlebarInset } : undefined
  const reportsToggle = task ? (
    <ReportsToggle
      open={reportsPanelOpen}
      unreadCount={unreadReportsCount}
      onToggle={onToggleReports}
    />
  ) : null

  return (
    <header className="titlebar-drag flex h-[48px] shrink-0 items-center border-b border-line bg-panel">
      {settingsOpen ? (
        <SettingsHeader onCloseSettings={onCloseSettings} rightInsetStyle={rightInsetStyle} />
      ) : (
        <>
          <div
            className={cn(
              'flex h-full shrink-0 items-center gap-1.5 border-r border-line pr-2.5',
              IS_MAC ? 'pl-[86px]' : 'pl-3.5'
            )}
            style={{ width: RAIL_WIDTH + sidebarWidth }}
          >
            {project ? (
              <TaskSwitcher
                project={project}
                tasks={tasks}
                task={task}
                onSelectTask={onSelectTask}
                onNewTask={onNewTask}
                onRenameTask={onRenameTask}
                onDeleteTask={onDeleteTask}
              />
            ) : (
              <span className="flex min-w-0 items-center gap-2 truncate text-[14.5px] font-semibold tracking-tight text-ink">
                <BrandMark size={20} />
                <span className="truncate">Agent Studio</span>
              </span>
            )}
          </div>

          <div
            ref={setHeaderElement}
            className="@container flex h-full min-w-0 flex-1 items-center justify-between gap-3 bg-app pr-4 pl-4"
            style={rightInsetStyle}
          >
            {node ? (
              <>
                <div className={HEADER_NODE_CLUSTER_CLASSES.row}>
                  <CliIcon
                    presetId={node.preset_id}
                    presets={presets}
                    startupCommand={node.startup_command}
                    size={20}
                    className={HEADER_NODE_CLUSTER_CLASSES.fixedItem}
                  />
                  <span className={HEADER_NODE_CLUSTER_CLASSES.nodeName}>{node.name}</span>
                  <RoleBadge
                    role={node.role}
                    size={14}
                    className={HEADER_NODE_CLUSTER_CLASSES.fixedItem}
                  />
                  <div className={HEADER_NODE_CLUSTER_CLASSES.badges}>
                    <NodeConfigBadges
                      node={node}
                      preset={preset}
                      presets={presets}
                      onCopySessionId={(sessionId) => void copy(sessionId, '已复制 Session ID')}
                    />
                  </div>
                  <StatusDot
                    status={node.status}
                    size="md"
                    className={HEADER_NODE_CLUSTER_CLASSES.fixedItem}
                  />
                </div>
                <div className="titlebar-no-drag flex shrink-0 items-center gap-1.5">
                  <NodeActions
                    node={node}
                    starting={startingNode}
                    isCompactHeader={isCompactHeader}
                    onHandoffNode={onHandoffNode}
                    onStart={onStartNode}
                    onDelete={onDeleteNode}
                  />
                  {reportsToggle}
                </div>
              </>
            ) : (
              <>
                <div className="min-w-0 flex-1 truncate text-[13px] font-medium text-faint">
                  {project ? project.name : 'Agent Studio'}
                </div>
                {reportsToggle && (
                  <div className="titlebar-no-drag flex shrink-0 items-center gap-1.5">
                    {reportsToggle}
                  </div>
                )}
              </>
            )}
          </div>
        </>
      )}
    </header>
  )
})
