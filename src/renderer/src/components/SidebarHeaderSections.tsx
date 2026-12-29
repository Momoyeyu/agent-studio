import { PanelLeft, PanelLeftClose, Search, Settings2 } from 'lucide-react'
import type { RefObject } from 'react'
import { Badge, cn, IconButton } from '@/ui'
import { api } from '../api.ts'
import {
  BETA_BADGE_LABEL,
  BETA_BADGE_TOOLTIP,
  shouldShowBetaBadge,
} from '../release-identity-ui.ts'
import { TaskSwitcher, type TaskSwitcherProps } from './TaskSwitcher.tsx'

const IS_MAC = api.platform === 'darwin'

// Renders nothing on stable builds so the titlebar DOM and layout stay identical.
export const HeaderBetaBadge = () => {
  if (!shouldShowBetaBadge()) return null
  return (
    <Badge
      tone="warning"
      size="xs"
      data-testid="header-beta-badge"
      title={BETA_BADGE_TOOLTIP}
      aria-label={BETA_BADGE_TOOLTIP}
      data-tauri-drag-region="false"
      className="border border-warning/30 bg-warning/10 tracking-wide uppercase"
    >
      {BETA_BADGE_LABEL}
    </Badge>
  )
}

const TaskSidebarToggle = ({ open, onClick }: { open: boolean; onClick: () => void }) => (
  <IconButton
    size="sm"
    tooltip={`${open ? '收起' : '展开'}任务栏（${IS_MAC ? '⌘B' : 'Ctrl+Shift+B'}）`}
    aria-label={open ? '收起任务栏' : '展开任务栏'}
    aria-expanded={open}
    aria-controls="task-sidebar"
    onClick={onClick}
    data-tauri-drag-region="false"
  >
    {open ? <PanelLeftClose /> : <PanelLeft />}
  </IconButton>
)

export const AgentSidebarToggle = ({
  open,
  visible,
  onClick,
}: {
  open: boolean
  visible: boolean
  onClick: () => void
}) => (
  <IconButton
    size="sm"
    tooltip={open ? '收起 Agent 栏' : '展开 Agent 栏'}
    aria-expanded={visible}
    aria-controls="agent-sidebar"
    onClick={onClick}
    data-tauri-drag-region="false"
  >
    {open ? <PanelLeftClose /> : <PanelLeft />}
  </IconButton>
)

export interface HeaderTaskSectionProps extends TaskSwitcherProps {
  sidebarOpen: boolean
  sidebarWidth: number
  onToggleSidebar: () => void
  onSearch: () => void
  settingsGearRef: RefObject<HTMLButtonElement | null>
  onToggleSettings: () => void
}

export interface HeaderAgentSectionProps {
  sidebarOpen: boolean
  agentSidebarOpen: boolean
  agentSidebarVisible: boolean
  agentSidebarWidth: number
  onToggleSidebar: () => void
  onToggleAgentSidebar: () => void
}

export const HeaderTaskSection = ({
  sidebarOpen,
  sidebarWidth,
  onToggleSidebar,
  onSearch,
  settingsGearRef,
  onToggleSettings,
  ...taskSwitcher
}: HeaderTaskSectionProps) => (
  <div
    className={cn(
      'flex h-full shrink-0 items-center gap-1 pr-2',
      sidebarOpen && 'border-r border-line bg-rail',
      IS_MAC ? 'pl-[86px]' : 'pl-3.5'
    )}
    style={sidebarOpen ? { width: sidebarWidth } : undefined}
  >
    <TaskSidebarToggle open={sidebarOpen} onClick={onToggleSidebar} />
    {sidebarOpen && (
      <span className="min-w-0 truncate text-[13px] font-medium text-muted">任务</span>
    )}
    {!sidebarOpen && (
      <div className="flex w-[148px] min-w-0 items-center gap-0.5">
        <TaskSwitcher {...taskSwitcher} />
      </div>
    )}
    <HeaderBetaBadge />
    <IconButton
      size="sm"
      className="ml-auto"
      tooltip={`搜索（/ 或 ${IS_MAC ? '⌘⇧F' : 'Ctrl+Shift+F'}）`}
      aria-label="搜索项目、任务和 Agent"
      onClick={onSearch}
      data-tauri-drag-region="false"
    >
      <Search />
    </IconButton>
    {!sidebarOpen && (
      <IconButton
        ref={settingsGearRef}
        size="sm"
        tooltip="设置"
        onClick={onToggleSettings}
        data-tauri-drag-region="false"
      >
        <Settings2 />
      </IconButton>
    )}
  </div>
)

export const HeaderAgentSection = ({
  sidebarOpen,
  agentSidebarOpen,
  agentSidebarVisible,
  agentSidebarWidth,
  onToggleSidebar,
  onToggleAgentSidebar,
}: HeaderAgentSectionProps) => (
  <div
    className={cn(
      'flex h-full shrink-0 items-center border-r border-line pr-1',
      sidebarOpen && 'gap-1',
      !sidebarOpen && IS_MAC ? 'pl-[86px]' : 'pl-2'
    )}
    style={{ width: agentSidebarWidth }}
  >
    {!sidebarOpen && <TaskSidebarToggle open={false} onClick={onToggleSidebar} />}
    <AgentSidebarToggle
      open={agentSidebarOpen}
      visible={agentSidebarVisible}
      onClick={onToggleAgentSidebar}
    />
    {!sidebarOpen && <HeaderBetaBadge />}
    <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-muted">Agent</span>
  </div>
)
