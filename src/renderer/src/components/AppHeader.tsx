import { ArrowLeft, PanelRight } from 'lucide-react'
import { memo, type ReactNode, useState } from 'react'
import { Button, cn, IconButton, useCopy } from '@/ui'
import { resolveNodeDisplayConfig } from '../../../shared/node-config.ts'
import type { AgentNode, CommandPreset, NodeInteractionState } from '../../../shared/types.ts'
import { api } from '../api.ts'
import { useElementWidth } from '../hooks/useElementWidth.ts'
import { useTitlebarInset } from '../hooks/useTitlebarInset.ts'
import { topologyRoleLabel } from '../node-settings-form.ts'
import { formatBadgeCount } from '../workspace-badges.ts'
import { HEADER_NODE_CLUSTER_CLASSES, isCompactHeaderWidth } from './header-layout.ts'
import { CliIcon } from './icons.tsx'
import { NodeActions } from './NodeActions.tsx'
import { NodeConfigBadges } from './NodeConfigBadges.tsx'
import { NodeStatusDot } from './NodeStatusDot.tsx'
import { NodeViewSwitcher } from './NodeViewSwitcher.tsx'
import {
  AgentSidebarToggle,
  HeaderAgentSection,
  type HeaderAgentSectionProps,
  HeaderBetaBadge,
  HeaderTaskSection,
  type HeaderTaskSectionProps,
} from './SidebarHeaderSections.tsx'
import { TauriWindowControls } from './TauriWindowControls.tsx'

export const SETTINGS_SIDEBAR_WIDTH = 224
const IS_MAC = api.platform === 'darwin'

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
        className="pointer-events-none absolute -top-1 -right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 text-[10px] leading-none font-semibold text-accent-ink ring-2 ring-page"
      >
        {formatBadgeCount(unreadCount)}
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
      style={{ width: SETTINGS_SIDEBAR_WIDTH }}
    >
      <Button
        variant="ghost"
        size="sm"
        onClick={onCloseSettings}
        data-tauri-drag-region="false"
        className="-ml-1.5 gap-1.5 px-2.5 text-[14px] font-semibold text-ink hover:bg-fill-2"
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
      >
        完成
      </Button>
    </div>
  </>
)

type HeaderStageProps = Pick<
  AppHeaderProps,
  | 'agentSidebarOpen'
  | 'agentSidebarVisible'
  | 'project'
  | 'node'
  | 'preset'
  | 'presets'
  | 'interaction'
  | 'onToggleAgentSidebar'
  | 'onOpenNodeSettings'
  | 'onOpenNodeHistory'
  | 'onOpenNodeNative'
  | 'onHandoffNode'
  | 'onDeleteNode'
> & {
  rightInsetStyle: React.CSSProperties | undefined
  reportsToggle: ReactNode
}

const HeaderStage = ({
  agentSidebarOpen,
  agentSidebarVisible,
  project,
  node,
  preset,
  presets,
  interaction,
  onToggleAgentSidebar,
  onOpenNodeSettings,
  onOpenNodeHistory,
  onOpenNodeNative,
  onHandoffNode,
  onDeleteNode,
  rightInsetStyle,
  reportsToggle,
}: HeaderStageProps) => {
  const { copy } = useCopy()
  const [container, setContainer] = useState<HTMLDivElement | null>(null)
  const isCompactHeader = isCompactHeaderWidth(useElementWidth(container))
  const agentToggle = !agentSidebarVisible && (
    <AgentSidebarToggle open={agentSidebarOpen} visible={false} onClick={onToggleAgentSidebar} />
  )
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
      className="@container flex h-full min-w-0 flex-1 items-center justify-between gap-2 bg-page px-2"
      style={rightInsetStyle}
    >
      {node ? (
        <>
          <div className={HEADER_NODE_CLUSTER_CLASSES.row}>
            {agentToggle}
            <span
              title={cliTooltip}
              className={cn('flex items-center', HEADER_NODE_CLUSTER_CLASSES.fixedItem)}
            >
              <CliIcon
                presetId={node.preset_id}
                presets={presets}
                startupCommand={node.startup_command}
                fallbackBrand={node.resolved_brand}
                size={20}
              />
            </span>
            <span title={node.name} className={HEADER_NODE_CLUSTER_CLASSES.nodeName}>
              {node.name}
            </span>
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
            className="flex shrink-0 items-center gap-1.5 @max-[440px]:gap-0"
          >
            <NodeViewSwitcher node={node} />
            <NodeActions
              node={node}
              isCompactHeader={isCompactHeader}
              onOpenSettings={onOpenNodeSettings}
              onHandoffNode={onHandoffNode}
              onOpenHistory={onOpenNodeHistory}
              onOpenNative={onOpenNodeNative}
              onDelete={onDeleteNode}
            />
            {reportsToggle}
          </div>
        </>
      ) : (
        <>
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {agentToggle}
            <span className="min-w-0 truncate text-[13px] font-medium text-faint">
              {project?.name ?? '独立任务'}
            </span>
          </div>
          {reportsToggle && (
            <div
              data-tauri-drag-region="false"
              className="flex shrink-0 items-center gap-1.5 @max-[440px]:gap-0"
            >
              {reportsToggle}
            </div>
          )}
        </>
      )}
    </div>
  )
}

export interface AppHeaderProps extends HeaderTaskSectionProps, HeaderAgentSectionProps {
  settingsOpen: boolean
  node: AgentNode | null
  preset: CommandPreset | undefined
  presets: CommandPreset[]
  interaction: NodeInteractionState | undefined
  reportsPanelOpen: boolean
  unreadReportsCount: number
  onCloseSettings: () => void
  onToggleReports: () => void
  onOpenNodeSettings: (node: AgentNode) => void
  onOpenNodeHistory: (node: AgentNode) => void
  onOpenNodeNative: (node: AgentNode) => void
  onHandoffNode: (node: AgentNode) => void
  onDeleteNode: (node: AgentNode) => void
}

export const AppHeader = memo(function AppHeader(props: AppHeaderProps) {
  const titlebarInset = useTitlebarInset()
  const rightInsetStyle = titlebarInset > 0 ? { paddingRight: titlebarInset } : undefined

  return (
    <header
      data-tauri-drag-region="deep"
      className="flex h-[48px] shrink-0 items-center border-b border-line bg-panel"
    >
      {props.settingsOpen ? (
        <SettingsHeader onCloseSettings={props.onCloseSettings} rightInsetStyle={rightInsetStyle} />
      ) : (
        <>
          {(props.sidebarOpen || !props.agentSidebarVisible) && <HeaderTaskSection {...props} />}
          {props.agentSidebarVisible && <HeaderAgentSection {...props} />}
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
