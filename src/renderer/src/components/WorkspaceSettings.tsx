import { lazy, memo, Suspense } from 'react'
import type { CommandPreset, RecoveryStatus, SkillStatus } from '../../../shared/types.ts'
import type { useSettingsView } from '../hooks/useSettingsView.ts'
import type { AppTheme } from '../theme.ts'

export const loadSettingsView = () => import('./settings/SettingsView.tsx')
const SettingsView = lazy(() => loadSettingsView().then((m) => ({ default: m.SettingsView })))

interface WorkspaceSettingsProps {
  settings: ReturnType<typeof useSettingsView>
  presets: CommandPreset[]
  theme: AppTheme
  onThemeChange: (theme: AppTheme) => void
  skillStatus: SkillStatus | null
  onSkillStatusChange: (status: SkillStatus) => void
  skillReminderEnabled: boolean
  onSkillReminderEnabledChange: (enabled: boolean) => void
  reportsPanelOpen: boolean
  onReportsPanelOpenChange: (open: boolean) => void
  onResetLayout: () => void
  recoveryStatus: RecoveryStatus | null
  onRetryFailedRecovery: () => Promise<void> | void
  kernelReady: boolean
}

export const WorkspaceSettings = memo(function WorkspaceSettings({
  settings,
  presets,
  theme,
  onThemeChange,
  skillStatus,
  onSkillStatusChange,
  skillReminderEnabled,
  onSkillReminderEnabledChange,
  reportsPanelOpen,
  onReportsPanelOpenChange,
  onResetLayout,
  recoveryStatus,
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
        skillStatus={skillStatus}
        onSkillStatusChange={onSkillStatusChange}
        skillReminderEnabled={skillReminderEnabled}
        onSkillReminderEnabledChange={onSkillReminderEnabledChange}
        reportsPanelOpen={reportsPanelOpen}
        onReportsPanelOpenChange={onReportsPanelOpenChange}
        onResetLayout={onResetLayout}
        recoveryStatus={recoveryStatus}
        onRetryFailedRecovery={onRetryFailedRecovery}
        kernelReady={kernelReady}
        onDirtyChange={settings.setSettingsFormDirty}
      />
    </Suspense>
  )
})
