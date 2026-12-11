import { Search } from 'lucide-react'
import type * as React from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { ConfirmDialog, cn, Input } from '@/ui'
import type { CommandPreset, RecoveryStatus, SkillStatus } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import type { AppTheme } from '../../theme.ts'
import { AboutSection } from './AboutSection.tsx'
import { AppearanceSection } from './AppearanceSection.tsx'
import { GeneralSection } from './GeneralSection.tsx'
import { PresetsSection } from './PresetsSection.tsx'
import { RecoverySection } from './RecoverySection.tsx'
import {
  filterSettingsSections,
  getSettingsSection,
  SETTINGS_SECTIONS,
  type SettingsSectionId,
} from './settings-sections.ts'
import { TerminalSection } from './TerminalSection.tsx'

export interface SettingsViewProps {
  section: SettingsSectionId
  onSectionChange: (section: SettingsSectionId) => void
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
  onDirtyChange: (dirty: boolean) => void
}

export const SettingsView = ({
  section,
  onSectionChange,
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
  onDirtyChange,
}: SettingsViewProps) => {
  const [search, setSearch] = useState('')
  const [aliasDirty, setAliasDirty] = useState(false)
  const [resetAliasSignal, setResetAliasSignal] = useState(0)
  const [pendingSection, setPendingSection] = useState<SettingsSectionId | null>(null)
  const navRef = useRef<HTMLElement | null>(null)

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
  const meta = getSettingsSection(section)

  const selectSection = (next: SettingsSectionId) => {
    if (next === section) return
    if (aliasDirty) {
      setPendingSection(next)
      return
    }
    setResetAliasSignal((n) => n + 1)
    onSectionChange(next)
  }

  const handleNavKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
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

  const renderNavItem = (id: SettingsSectionId) => {
    const active = id === section
    const label = SETTINGS_SECTIONS.find((s) => s.id === id)?.label ?? id
    return (
      <button
        key={id}
        type="button"
        data-settings-nav-item
        aria-current={active ? 'page' : undefined}
        onClick={() => selectSection(id)}
        onKeyDown={handleNavKeyDown}
        className={cn(
          'flex h-8 w-full cursor-default items-center rounded-[var(--as-radius-sm)] px-2.5 text-left text-[13.5px] transition-colors outline-none select-none',
          'focus-visible:ring-2 focus-visible:ring-focus-ring',
          active ? 'bg-selected font-medium text-ink' : 'text-muted hover:bg-fill-1 hover:text-ink'
        )}
      >
        <span className="truncate">{label}</span>
      </button>
    )
  }

  const renderGroup = (group: string) => {
    const items = visibleSections.filter((s) => s.group === group)
    if (items.length === 0) return null
    return (
      <div key={group} className="mt-4 first:mt-2">
        <div className="px-2.5 pb-1.5 text-[11.5px] font-medium text-faint select-none">
          {group}
        </div>
        <div className="space-y-0.5">{items.map((s) => renderNavItem(s.id))}</div>
      </div>
    )
  }

  const ungrouped = visibleSections.filter((s) => s.group === null)

  return (
    <div data-testid="settings-view" className="flex min-h-0 min-w-0 flex-1 bg-app">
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
              onChange={(e) => setSearch(e.target.value)}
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
              {renderGroup('偏好')}
              {renderGroup('Agent 与 CLI')}
              {ungrouped.length > 0 && (
                <div className="mt-4 space-y-0.5 border-t border-line pt-3">
                  {ungrouped.map((s) => renderNavItem(s.id))}
                </div>
              )}
            </>
          )}
        </nav>
      </aside>

      <main className="as-scroll min-w-0 flex-1 overflow-y-auto bg-app">
        <div className="mx-auto w-full max-w-[720px] px-6 py-7 lg:px-10 lg:py-9">
          <header className="mb-6">
            <h1 className="text-[20px] font-semibold tracking-tight text-ink">{meta.label}</h1>
            <p className="mt-1 text-[13px] text-muted">{meta.subtitle}</p>
          </header>

          <div className="space-y-6 pb-8">
            {section === 'general' && (
              <GeneralSection
                skillStatus={skillStatus}
                onSkillStatusChange={onSkillStatusChange}
                reminderEnabled={skillReminderEnabled}
                onReminderEnabledChange={onSkillReminderEnabledChange}
              />
            )}
            {section === 'appearance' && (
              <AppearanceSection
                theme={theme}
                onThemeChange={onThemeChange}
                reportsPanelOpen={reportsPanelOpen}
                onReportsPanelOpenChange={onReportsPanelOpenChange}
                onResetLayout={onResetLayout}
              />
            )}
            {section === 'terminal' && <TerminalSection />}
            <div hidden={section !== 'presets'}>
              <PresetsSection
                presets={presets}
                resetSignal={resetAliasSignal}
                onDirtyChange={setAliasDirty}
              />
            </div>
            {section === 'recovery' && (
              <RecoverySection status={recoveryStatus} onRetryFailed={onRetryFailedRecovery} />
            )}
            {section === 'about' && <AboutSection kernelReady={kernelReady} />}
          </div>
        </div>
      </main>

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
