import { ArrowLeft, PanelLeft, PanelRight } from 'lucide-react'
import { memo, type ReactNode, useState } from 'react'
import { Badge, Button, cn, IconButton, useCopy } from '@/ui'
import { resolveNodeDisplayConfig } from '../../../shared/node-config.ts'
import type {
  AgentNode,
  CommandPreset,
  NodeInteractionState,
  Project,
  Task,
} from '../../../shared/types.ts'
import { api } from '../api.ts'
import { useElementWidth } from '../hooks/useElementWidth.ts'
import { useTitlebarInset } from '../hooks/useTitlebarInset.ts'
import { topologyRoleLabel } from '../node-settings-form.ts'
import {
  BETA_BADGE_LABEL,
  BETA_BADGE_TOOLTIP,
  shouldShowBetaBadge,
} from '../release-identity-ui.ts'
import { formatBadgeCount, type TaskAttentionSummary } from '../workspace-badges.ts'
import { HEADER_NODE_CLUSTER_CLASSES, isCompactHeaderWidth } from './header-layout.ts'
import { BrandMark, CliIcon } from './icons.tsx'
import { NodeActions } from './NodeActions.tsx'
import { NodeConfigBadges } from './NodeConfigBadges.tsx'
import { NodeStatusDot } from './NodeStatusDot.tsx'
import { NodeViewSwitcher } from './NodeViewSwitcher.tsx'
import { TaskSwitcher } from './TaskSwitcher.tsx'
import { TauriWindowControls } from './TauriWindowControls.tsx'

export const RAIL_WIDTH = 56
export const SETTINGS_SIDEBAR_WIDTH = 224
const IS_MAC = api.platform === 'darwin'

// Renders nothing on stable builds so the titlebar DOM and layout stay identical.
const HeaderBetaBadge = () => {
  if (!shouldShowBetaBadge()) return null
  return (
    <Badge
      tone="warning"
      size="xs"
      data-testid="header-beta-badge"
      title={BETA_BADGE_TOOLTIP}
      aria-label={BETA_BADGE_TOOLTIP}
      data-tauri-drag-region="false"
      className="titlebar-no-drag border border-warning/30 bg-warning/10 tracking-wide uppercase"
    >
      {BETA_BADGE_LABEL}
    </Badge>
  )
}

const reportsToggleTooltip = (open: boolean, unreadCount: number): string => {
  const shortcut = IS_MAC ? '⌘.' : 'Ctrl+Shift+.'
  if (open) return `收起关键汇报（${shortcut}）`
  return unreadCount > 0
    ? `展开关键汇报（${unreadCount} 条未读，${shortcut}）`
    : `展开关键汇报（${shortcut}）`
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
        {formatBadgeCount(unreadCount)}
      </span>
    )}
  </div>
)

const ExpandSidebarButton = ({
  onClick,
  className,
}: {
  onClick: () => void
  className?: string
}) => (
  <IconButton
    size="sm"
    tooltip={`展开侧栏（${IS_MAC ? '⌘B' : 'Ctrl+Shift+B'}）`}
    aria-label="展开侧栏"
    onClick={onClick}
    data-tauri-drag-region="false"
    className={cn('titlebar-no-drag -ml-1 shrink-0', className)}
  >
    <PanelLeft />
  </IconButton>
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
        data-tauri-drag-region="false"
        className="titlebar-no-drag -ml-1.5 gap-1.5 px-2.5 text-[14px] font-semibold text-ink hover:bg-fill-2"
      >
        <ArrowLeft />
        设置
      </Button>
      <HeaderBetaBadge />
    </div>
    <div
      className="flex h-full min-w-0 flex-1 items-center justify-end gap-3 bg-app pr-4 pl-4"
      style={rightInsetStyle}
    >
      <Button
        variant="secondary"
        size="sm"
        onClick={onCloseSettings}
        data-tauri-drag-region="false"
        className="titlebar-no-drag"
      >
        完成
      </Button>
    </div>
  </>
)

type HeaderTaskSectionProps = Pick<
  AppHeaderProps,
  | 'sidebarOpen'
  | 'sidebarWidth'
  | 'project'
  | 'tasks'
  | 'task'
  | 'attentionByTask'
  | 'onSelectTask'
  | 'onNewTask'
  | 'onRenameTask'
  | 'onDeleteTask'
>

const HeaderTaskSection = ({
  sidebarOpen,
  sidebarWidth,
  project,
  tasks,
  task,
  attentionByTask,
  onSelectTask,
  onNewTask,
  onRenameTask,
  onDeleteTask,
}: HeaderTaskSectionProps) => (
  <div
    className={cn(
      'flex h-full shrink-0 items-center gap-1.5 pr-2.5',
      sidebarOpen && 'border-r border-line',
      IS_MAC ? 'pl-[86px]' : 'pl-3.5'
    )}
    style={sidebarOpen ? { width: RAIL_WIDTH + sidebarWidth } : undefined}
  >
    {project ? (
      <div
        className={cn(
          'flex min-w-0 items-center gap-1.5',
          sidebarOpen ? 'flex-1' : 'max-w-[260px]'
        )}
      >
        <TaskSwitcher
          project={project}
          tasks={tasks}
          task={task}
          attentionByTask={attentionByTask}
          onSelectTask={onSelectTask}
          onNewTask={onNewTask}
          onRenameTask={onRenameTask}
          onDeleteTask={onDeleteTask}
        />
        <HeaderBetaBadge />
      </div>
    ) : (
      <span className="flex min-w-0 items-center gap-2 truncate text-[14.5px] font-semibold tracking-tight text-ink">
        <BrandMark size={20} />
        <span className="truncate">Agent Studio</span>
        <HeaderBetaBadge />
      </span>
    )}
  </div>
)

type HeaderStageProps = Pick<
  AppHeaderProps,
  | 'sidebarOpen'
  | 'project'
  | 'node'
  | 'preset'
  | 'presets'
  | 'interaction'
  | 'onToggleSidebar'
  | 'onOpenNodeSettings'
  | 'onHandoffNode'
  | 'onDeleteNode'
> & {
  rightInsetStyle: React.CSSProperties | undefined
  reportsToggle: ReactNode
}

const HeaderStage = ({
  sidebarOpen,
  project,
  node,
  preset,
  presets,
  interaction,
  onToggleSidebar,
  onOpenNodeSettings,
  onHandoffNode,
  onDeleteNode,
  rightInsetStyle,
  reportsToggle,
}: HeaderStageProps) => {
  const { copy } = useCopy()
  const [container, setContainer] = useState<HTMLDivElement | null>(null)
  const isCompactHeader = isCompactHeaderWidth(useElementWidth(container))
  const expandButton = !sidebarOpen && <ExpandSidebarButton onClick={onToggleSidebar} />
  const cliTooltip = node
    ? [
        resolveNodeDisplayConfig(node, preset, presets).cliLabel,
        topologyRoleLabel(node.role),
        node.startup_command ? `启动指令：${node.startup_command}` : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : undefined

  return (
    <div
      ref={setContainer}
      className="@container flex h-full min-w-0 flex-1 items-center justify-between gap-3 bg-app pr-4 pl-4"
      style={rightInsetStyle}
    >
      {node ? (
        <>
          <div className={HEADER_NODE_CLUSTER_CLASSES.row}>
            {expandButton}
            <span
              title={cliTooltip}
              className={cn('flex items-center', HEADER_NODE_CLUSTER_CLASSES.fixedItem)}
            >
              <CliIcon
                presetId={node.preset_id}
                presets={presets}
                startupCommand={node.startup_command}
                size={20}
              />
            </span>
            <span className={HEADER_NODE_CLUSTER_CLASSES.nodeName}>{node.name}</span>
            <div className={HEADER_NODE_CLUSTER_CLASSES.badges}>
              <NodeConfigBadges
                node={node}
                preset={preset}
                presets={presets}
                interaction={interaction}
                onCopySessionId={(sessionId) => void copy(sessionId, '已复制 Session ID')}
              />
            </div>
            <NodeStatusDot
              node={node}
              size="md"
              className={HEADER_NODE_CLUSTER_CLASSES.fixedItem}
            />
          </div>
          <div
            data-tauri-drag-region="false"
            className="titlebar-no-drag flex shrink-0 items-center gap-1.5"
          >
            <NodeViewSwitcher node={node} />
            <NodeActions
              node={node}
              isCompactHeader={isCompactHeader}
              onOpenSettings={onOpenNodeSettings}
              onHandoffNode={onHandoffNode}
              onDelete={onDeleteNode}
            />
            {reportsToggle}
          </div>
        </>
      ) : (
        <>
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {expandButton}
            <span className="min-w-0 truncate text-[13px] font-medium text-faint">
              {project ? project.name : 'Agent Studio'}
            </span>
          </div>
          {reportsToggle && (
            <div
              data-tauri-drag-region="false"
              className="titlebar-no-drag flex shrink-0 items-center gap-1.5"
            >
              {reportsToggle}
            </div>
          )}
        </>
      )}
    </div>
  )
}

export interface AppHeaderProps {
  settingsOpen: boolean
  sidebarOpen: boolean
  sidebarWidth: number
  project: Project | null
  tasks: Task[]
  task: Task | null
  attentionByTask?: ReadonlyMap<string, TaskAttentionSummary>
  node: AgentNode | null
  preset: CommandPreset | undefined
  presets: CommandPreset[]
  interaction: NodeInteractionState | undefined
  reportsPanelOpen: boolean
  unreadReportsCount: number
  onCloseSettings: () => void
  onToggleSidebar: () => void
  onSelectTask: (taskId: string) => void
  onNewTask: () => void
  onRenameTask: (taskId: string) => void
  onDeleteTask: (taskId: string) => void
  onToggleReports: () => void
  onOpenNodeSettings: (node: AgentNode) => void
  onHandoffNode: (node: AgentNode) => void
  onDeleteNode: (node: AgentNode) => void
}

export const AppHeader = memo(function AppHeader(props: AppHeaderProps) {
  const titlebarInset = useTitlebarInset()
  const rightInsetStyle = titlebarInset > 0 ? { paddingRight: titlebarInset } : undefined

  return (
    <header
      data-tauri-drag-region="deep"
      className="titlebar-drag flex h-[48px] shrink-0 items-center border-b border-line bg-panel"
    >
      {props.settingsOpen ? (
        <SettingsHeader onCloseSettings={props.onCloseSettings} rightInsetStyle={rightInsetStyle} />
      ) : (
        <>
          <HeaderTaskSection {...props} />
          <HeaderStage
            {...props}
            rightInsetStyle={rightInsetStyle}
            reportsToggle={
              props.task ? (
                <ReportsToggle
                  open={props.reportsPanelOpen}
                  unreadCount={props.unreadReportsCount}
                  onToggle={props.onToggleReports}
                />
              ) : null
            }
          />
        </>
      )}
      <TauriWindowControls />
    </header>
  )
})
