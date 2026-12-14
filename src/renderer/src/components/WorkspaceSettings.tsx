import { lazy, memo, Suspense } from 'react'
import type { CommandPreset, RecoveryStatus } from '../../../shared/types.ts'
import type { DaemonStatus } from '../daemon-types.ts'
import type { useSettingsView } from '../hooks/useSettingsView.ts'
import type { useSkillSyncReminder } from '../hooks/useSkillSyncReminder.ts'
import type { useWorkspacePanels } from '../hooks/useWorkspacePanels.ts'
import type { AppTheme } from '../theme.ts'

export const loadSettingsView = () => import('./settings/SettingsView.tsx')
const SettingsView = lazy(() => loadSettingsView().then((m) => ({ default: m.SettingsView })))

interface WorkspaceSettingsProps {
  settings: ReturnType<typeof useSettingsView>
  presets: CommandPreset[]
  theme: AppTheme
  onThemeChange: (theme: AppTheme) => void
  skillReminder: ReturnType<typeof useSkillSyncReminder>
  panels: ReturnType<typeof useWorkspacePanels>
  recoveryStatus: RecoveryStatus | null
  daemonStatus: DaemonStatus | null
  liveAgentCount: number
  onRefreshDaemonStatus: () => Promise<void>
  onRetryFailedRecovery: () => Promise<void> | void
  kernelReady: boolean
}

export const WorkspaceSettings = memo(function WorkspaceSettings({
  settings,
  presets,
  theme,
  onThemeChange,
  skillReminder,
  panels,
  recoveryStatus,
  daemonStatus,
  liveAgentCount,
  onRefreshDaemonStatus,
  onRetryFailedRecovery,
  kernelReady,
}: WorkspaceSettingsProps) {
  if (!settings.settingsOpen) return null
  return (
    <Suspense fallback={<div className="min-w-0 flex-1 bg-app" />}>
      <SettingsView
        section={settings.settingsSection}
        onSectionChange={settings.setSettingsSection}
        presets={presets}
        theme={theme}
        onThemeChange={onThemeChange}
        skillStatus={skillReminder.skillStatus}
        onSkillStatusChange={skillReminder.setSkillStatus}
        skillReminderEnabled={skillReminder.skillReminderEnabled}
        onSkillReminderEnabledChange={skillReminder.handleSkillReminderEnabledChange}
        daemonStatus={daemonStatus}
        liveAgentCount={liveAgentCount}
        onRefreshDaemonStatus={onRefreshDaemonStatus}
        reportsPanelOpen={panels.reportsPanelOpen}
        onReportsPanelOpenChange={panels.setReportsPanelOpen}
        onResetLayout={panels.resetLayout}
        recoveryStatus={recoveryStatus}
        onRetryFailedRecovery={onRetryFailedRecovery}
        kernelReady={kernelReady}
        onDirtyChange={settings.setSettingsFormDirty}
      />
    </Suspense>
  )
})
