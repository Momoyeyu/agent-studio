import { lazy, memo, Suspense } from 'react'
import type { WorkspaceShellProps } from './workspace-types.ts'

export const loadSettingsView = () => import('./settings/SettingsView.tsx')
const SettingsView = lazy(() => loadSettingsView().then((m) => ({ default: m.SettingsView })))

type WorkspaceSettingsProps = Pick<
  WorkspaceShellProps,
  'actions' | 'panels' | 'settings' | 'skillReminder' | 'store' | 'theme'
>

export const WorkspaceSettings = memo(function WorkspaceSettings({
  actions,
  panels,
  settings,
  skillReminder,
  store,
  theme,
}: WorkspaceSettingsProps) {
  if (!settings.settingsOpen) return null
  return (
    <Suspense fallback={<div className="min-w-0 flex-1 bg-app" />}>
      <SettingsView
        key={settings.settingsVisit}
        archivedTasks={store.archivedTasks}
        projects={store.projects}
        archivedTaskTarget={settings.archivedTaskTarget}
        onRestoreTask={(id) => actions.setTaskArchived(id, false)}
        section={settings.settingsSection}
        onSectionChange={settings.setSettingsSection}
        presets={store.presets}
        theme={theme.theme}
        onThemeChange={theme.setTheme}
        skillStatus={skillReminder.skillStatus}
        onSkillStatusChange={skillReminder.setSkillStatus}
        skillReminderEnabled={skillReminder.skillReminderEnabled}
        onSkillReminderEnabledChange={skillReminder.handleSkillReminderEnabledChange}
        reportsPanelOpen={panels.reportsPanelOpen}
        onReportsPanelOpenChange={panels.setReportsPanelOpen}
        onResetLayout={panels.resetLayout}
        recoveryStatus={store.recoveryStatus}
        onRetryFailedRecovery={store.retryFailedRecovery}
        kernelReady={store.ready}
        onDirtyChange={settings.setSettingsFormDirty}
      />
    </Suspense>
  )
})
