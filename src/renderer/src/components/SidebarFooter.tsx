import { Moon, Settings2, Sun } from 'lucide-react'
import { Button, IconButton } from '@/ui'
import { api } from '../api.ts'
import type { WorkspaceShellProps } from './workspace-types.ts'

export const SidebarFooter = ({
  theme,
  settings,
  showSkillDot,
}: Pick<WorkspaceShellProps, 'theme' | 'settings'> & { showSkillDot: boolean }) => (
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
