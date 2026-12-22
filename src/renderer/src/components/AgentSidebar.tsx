import { memo } from 'react'
import { ResizeHandle } from '@/ui'
import type { WorkspaceTree } from '../hooks/useWorkspaceTree.ts'
import type { TaskAttentionSummary } from '../workspace-badges.ts'
import { AgentSidebarHeader } from './AgentSidebarHeader.tsx'
import { SidebarFooter } from './SidebarFooter.tsx'
import { TaskAgents } from './TaskAgents.tsx'
import type { SidebarTask } from './workspace-tree.ts'
import type { WorkspaceShellProps } from './workspace-types.ts'

interface AgentSidebarProps
  extends Pick<
    WorkspaceShellProps,
    'store' | 'panels' | 'dialogs' | 'settings' | 'theme' | 'actions'
  > {
  tree: WorkspaceTree
  item: SidebarTask
  showSkillDot: boolean
  attentionByTask: ReadonlyMap<string, TaskAttentionSummary>
}

export const AgentSidebar = memo(function AgentSidebar({
  tree,
  item,
  panels,
  store,
  dialogs,
  settings,
  theme,
  showSkillDot,
  actions,
  attentionByTask,
}: AgentSidebarProps) {
  const panel = panels.agentSidebar

  return (
    <aside
      id="agent-sidebar"
      aria-label="Agent 侧栏"
      hidden={settings.settingsOpen}
      inert={settings.settingsOpen}
      className="@container/sidebar relative flex min-h-0 shrink-0 flex-col border-r border-line bg-panel"
      style={{ width: panel.width }}
    >
      <AgentSidebarHeader
        item={item}
        tree={tree}
        store={store}
        dialogs={dialogs}
        attentionByTask={attentionByTask}
        onArchiveTask={(id) => void actions.setTaskArchived(id, true)}
        onGlobalSearch={panels.sidebarOpen ? undefined : panels.openSidebarSearch}
      />
      <TaskAgents
        key={item.task.id}
        item={item}
        store={store}
        dialogs={dialogs}
        visible={!settings.settingsOpen}
        onClearGlobalSearch={() => tree.setQuery('')}
        onError={actions.reportError}
      />
      {!panels.sidebarOpen && (
        <SidebarFooter theme={theme} settings={settings} showSkillDot={showSkillDot} />
      )}
      <ResizeHandle
        side="right"
        label="调整 Agent 栏宽度（双击折叠）"
        value={panel.width}
        min={panel.min}
        max={panel.max}
        resizing={panel.resizing}
        onResizeStart={panel.startResize}
        onChange={panel.setWidth}
        onReset={panels.collapseAgentSidebar}
      />
    </aside>
  )
})
