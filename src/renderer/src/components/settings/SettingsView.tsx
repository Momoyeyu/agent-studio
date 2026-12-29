import { useEffect, useMemo, useState } from 'react'
import { ConfirmDialog } from '@/ui'
import type {
  ArchivedTask,
  CommandPreset,
  Project,
  RecoveryStatus,
  SkillStatus,
} from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { useLlmSettings } from '../../llm-settings-store.ts'
import type { AppTheme } from '../../theme.ts'
import { AboutSection } from './AboutSection.tsx'
import { AppearanceSection } from './AppearanceSection.tsx'
import { ArchivedTasksSection } from './ArchivedTasksSection.tsx'
import { GeneralSection } from './GeneralSection.tsx'
import { LlmSection } from './LlmSection.tsx'
import { PresetsSection } from './PresetsSection.tsx'
import { RecoverySection } from './RecoverySection.tsx'
import { SettingsSidebar } from './SettingsSidebar.tsx'
import {
  filterSettingsSections,
  getSettingsSection,
  type SettingsSectionId,
} from './settings-sections.ts'
import { TerminalSection } from './TerminalSection.tsx'
import { VoiceSection } from './VoiceSection.tsx'

export interface SettingsViewProps {
  section: SettingsSectionId
  onSectionChange: (section: SettingsSectionId) => void
  presets: CommandPreset[]
  theme: AppTheme
  onThemeChange: (theme: AppTheme) => void
  skillStatus: SkillStatus | null
  onSkillStatusChange: (skillStatus: SkillStatus) => void
  skillReminderEnabled: boolean
  onSkillReminderEnabledChange: (enabled: boolean) => void
  reportsPanelOpen: boolean
  onReportsPanelOpenChange: (open: boolean) => void
  onResetLayout: () => void
  recoveryStatus: RecoveryStatus | null
  onRetryFailedRecovery: () => Promise<void> | void
  kernelReady: boolean
  onDirtyChange: (dirty: boolean) => void
  archivedTasks: readonly ArchivedTask[]
  projects: readonly Project[]
  archivedTaskTarget: { taskId: string } | null
  onRestoreTask: (taskId: string) => Promise<boolean>
}

const LlmVoiceSettingsSection = ({
  section,
  onSelectSection,
}: {
  section: 'llm' | 'voice'
  onSelectSection: (section: SettingsSectionId) => void
}) => {
  const { llm, voice, loaded, updateLlmConfig, updateVoiceSettings } = useLlmSettings()
  if (section === 'llm') {
    return (
      <LlmSection
        config={llm}
        loaded={loaded}
        onSave={async (patch) => {
          await updateLlmConfig(patch)
        }}
        onTest={(draft) => api.testLlmConnection(draft)}
      />
    )
  }
  return (
    <VoiceSection
      settings={voice}
      loaded={loaded}
      onPolishEnabledChange={async (enabled) => {
        await updateVoiceSettings({ polish_enabled: enabled })
      }}
      onOpenLlmSettings={() => onSelectSection('llm')}
    />
  )
}

const SettingsMain = ({
  section,
  presets,
  resetAliasSignal,
  onAliasDirtyChange,
  onSelectSection,
  ...props
}: Omit<SettingsViewProps, 'onSectionChange' | 'onDirtyChange'> & {
  resetAliasSignal: number
  onAliasDirtyChange: (dirty: boolean) => void
  onSelectSection: (section: SettingsSectionId) => void
}) => {
  const meta = getSettingsSection(section)
  return (
    <main key={section} className="as-scroll min-w-0 flex-1 overflow-y-auto bg-app">
      <div className="mx-auto w-full max-w-[800px] px-8 py-7 lg:px-10 lg:py-10">
        <header className="mb-6">
          <h1 className="text-[23px] font-semibold tracking-tight text-ink">{meta.label}</h1>
          <p className="mt-1.5 text-[13.5px] text-muted">{meta.subtitle}</p>
        </header>

        <div className="space-y-6 pb-8">
          {section === 'general' && (
            <GeneralSection
              skillStatus={props.skillStatus}
              onSkillStatusChange={props.onSkillStatusChange}
              reminderEnabled={props.skillReminderEnabled}
              onReminderEnabledChange={props.onSkillReminderEnabledChange}
            />
          )}
          {section === 'appearance' && (
            <AppearanceSection
              theme={props.theme}
              onThemeChange={props.onThemeChange}
              reportsPanelOpen={props.reportsPanelOpen}
              onReportsPanelOpenChange={props.onReportsPanelOpenChange}
              onResetLayout={props.onResetLayout}
            />
          )}
          {section === 'terminal' && <TerminalSection />}
          {(section === 'llm' || section === 'voice') && (
            <LlmVoiceSettingsSection section={section} onSelectSection={onSelectSection} />
          )}
          <div hidden={section !== 'presets'}>
            <PresetsSection
              presets={presets}
              resetSignal={resetAliasSignal}
              onDirtyChange={onAliasDirtyChange}
              active={section === 'presets'}
            />
          </div>
          {section === 'recovery' && (
            <RecoverySection
              recoveryStatus={props.recoveryStatus}
              onRetryFailed={props.onRetryFailedRecovery}
            />
          )}
          {section === 'archived-tasks' && (
            <ArchivedTasksSection
              archivedTasks={props.archivedTasks}
              projects={props.projects}
              target={props.archivedTaskTarget}
              onRestoreTask={props.onRestoreTask}
            />
          )}
          {section === 'about' && <AboutSection kernelReady={props.kernelReady} />}
        </div>
      </div>
    </main>
  )
}

export const SettingsView = ({
  onSectionChange,
  onDirtyChange,
  onSkillStatusChange,
  ...props
}: SettingsViewProps) => {
  const { section } = props
  const [search, setSearch] = useState('')
  const [aliasDirty, setAliasDirty] = useState(false)
  const [resetAliasSignal, setResetAliasSignal] = useState(0)
  const [pendingSection, setPendingSection] = useState<SettingsSectionId | null>(null)

  useEffect(() => {
    onDirtyChange(aliasDirty)
  }, [aliasDirty, onDirtyChange])

  useEffect(() => {
    void api
      .getSkillStatus()
      .then(onSkillStatusChange)
      .catch(() => {})
  }, [onSkillStatusChange])

  const visibleSections = useMemo(() => filterSettingsSections(search), [search])

  const selectSection = (next: SettingsSectionId) => {
    if (next === section) return
    if (aliasDirty) {
      setPendingSection(next)
      return
    }
    setResetAliasSignal((n) => n + 1)
    onSectionChange(next)
  }

  return (
    <div data-testid="settings-view" className="flex min-h-0 min-w-0 flex-1 bg-app">
      <SettingsSidebar
        search={search}
        onSearchChange={setSearch}
        visibleSections={visibleSections}
        section={section}
        onSelectSection={selectSection}
      />
      <SettingsMain
        {...props}
        onSkillStatusChange={onSkillStatusChange}
        resetAliasSignal={resetAliasSignal}
        onAliasDirtyChange={setAliasDirty}
        onSelectSection={selectSection}
      />

      {pendingSection && (
        <ConfirmDialog
          title="放弃未保存的修改？"
          description="当前别名表单中有尚未保存的修改，切换分栏将丢失这些内容。"
          confirmLabel="放弃修改"
          cancelLabel="继续编辑"
          danger
          onClose={() => setPendingSection(null)}
          onConfirm={() => {
            setResetAliasSignal((n) => n + 1)
            onSectionChange(pendingSection)
          }}
        />
      )}
    </div>
  )
}
