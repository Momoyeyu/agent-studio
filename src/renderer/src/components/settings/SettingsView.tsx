import { Search } from 'lucide-react'
import type * as React from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { ConfirmDialog, cn, Input } from '@/ui'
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
import {
  filterSettingsSections,
  getSettingsSection,
  SETTINGS_SIDEBAR_CLASSES,
  type SettingsSectionId,
  type SettingsSectionMeta,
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

const handleSettingsNavKeyDown = (
  event: React.KeyboardEvent<HTMLButtonElement>,
  navRef: React.RefObject<HTMLElement | null>
) => {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  const items = Array.from(
    navRef.current?.querySelectorAll<HTMLButtonElement>('[data-settings-nav-item]') ?? []
  )
  if (items.length === 0) return
  event.preventDefault()
  const currentIndex = items.indexOf(event.currentTarget)
  let nextIndex = currentIndex
  if (event.key === 'ArrowDown') nextIndex = (currentIndex + 1) % items.length
  else if (event.key === 'ArrowUp') nextIndex = (currentIndex - 1 + items.length) % items.length
  else if (event.key === 'Home') nextIndex = 0
  else if (event.key === 'End') nextIndex = items.length - 1
  items[nextIndex]?.focus()
}

const SettingsNavItems = ({
  items,
  activeId,
  onSelect,
  onKeyDown,
}: {
  items: readonly SettingsSectionMeta[]
  activeId: SettingsSectionId
  onSelect: (id: SettingsSectionId) => void
  onKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>) => void
}) => (
  <>
    {items.map((item) => {
      const active = item.id === activeId
      return (
        <button
          key={item.id}
          type="button"
          data-settings-nav-item
          aria-current={active ? 'page' : undefined}
          onClick={() => onSelect(item.id)}
          onKeyDown={onKeyDown}
          className={cn(
            SETTINGS_SIDEBAR_CLASSES.navItem,
            active
              ? SETTINGS_SIDEBAR_CLASSES.navItemActive
              : SETTINGS_SIDEBAR_CLASSES.navItemInactive
          )}
        >
          <span className="truncate">{item.label}</span>
        </button>
      )
    })}
  </>
)

const SettingsNavGroup = ({
  group,
  sections,
  activeId,
  onSelect,
  onKeyDown,
}: {
  group: string
  sections: readonly SettingsSectionMeta[]
  activeId: SettingsSectionId
  onSelect: (id: SettingsSectionId) => void
  onKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>) => void
}) => {
  const items = sections.filter((s) => s.group === group)
  if (items.length === 0) return null
  return (
    <div className={SETTINGS_SIDEBAR_CLASSES.group}>
      <div data-settings-nav-group={group} className={SETTINGS_SIDEBAR_CLASSES.groupLabel}>
        {group}
      </div>
      <div className={SETTINGS_SIDEBAR_CLASSES.groupItems}>
        <SettingsNavItems
          items={items}
          activeId={activeId}
          onSelect={onSelect}
          onKeyDown={onKeyDown}
        />
      </div>
    </div>
  )
}

const SettingsSidebar = ({
  search,
  onSearchChange,
  visibleSections,
  section,
  onSelectSection,
}: {
  search: string
  onSearchChange: (search: string) => void
  visibleSections: readonly SettingsSectionMeta[]
  section: SettingsSectionId
  onSelectSection: (id: SettingsSectionId) => void
}) => {
  const navRef = useRef<HTMLElement | null>(null)
  const onKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) =>
    handleSettingsNavKeyDown(event, navRef)
  const ungrouped = visibleSections.filter((s) => s.group === null)
  const groupProps = {
    sections: visibleSections,
    activeId: section,
    onSelect: onSelectSection,
    onKeyDown,
  }

  return (
    <aside className="flex w-56 shrink-0 flex-col border-r border-line bg-panel">
      <div className="px-3 pt-3 pb-1">
        <div className="relative">
          <Search
            size={14}
            strokeWidth={1.75}
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-faint"
          />
          <Input
            type="search"
            aria-label="搜索设置"
            placeholder="搜索设置"
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            className="h-8 pl-8 text-[13px] [&::-webkit-search-cancel-button]:hidden"
          />
        </div>
      </div>

      <nav
        ref={navRef}
        aria-label="设置分类"
        className="as-scroll flex min-h-0 flex-1 flex-col overflow-y-auto px-2.5 pb-4"
      >
        {visibleSections.length === 0 ? (
          <p className="px-2.5 py-6 text-center text-[12.5px] text-faint">
            未找到匹配「{search.trim()}」的设置
          </p>
        ) : (
          <>
            <SettingsNavGroup group="偏好" {...groupProps} />
            <SettingsNavGroup group="Agent 与 CLI" {...groupProps} />
            {ungrouped.length > 0 && (
              <div className={SETTINGS_SIDEBAR_CLASSES.ungrouped}>
                <SettingsNavItems
                  items={ungrouped}
                  activeId={section}
                  onSelect={onSelectSection}
                  onKeyDown={onKeyDown}
                />
              </div>
            )}
          </>
        )}
      </nav>
    </aside>
  )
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
    <main className="as-scroll min-w-0 flex-1 overflow-y-auto bg-app">
      <div className="mx-auto w-full max-w-[720px] px-6 py-7 lg:px-10 lg:py-9">
        <header className="mb-6">
          <h1 className="text-[20px] font-semibold tracking-tight text-ink">{meta.label}</h1>
          <p className="mt-1 text-[13px] text-muted">{meta.subtitle}</p>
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
