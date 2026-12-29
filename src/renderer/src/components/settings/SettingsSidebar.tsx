import {
  Archive,
  AudioLines,
  Cpu,
  Info,
  Keyboard,
  Monitor,
  RotateCcw,
  Search,
  SlidersHorizontal,
  TerminalSquare,
} from 'lucide-react'
import type * as React from 'react'
import { useRef } from 'react'
import { Button, cn, Input } from '@/ui'
import {
  SETTINGS_SIDEBAR_CLASSES,
  type SettingsSectionId,
  type SettingsSectionMeta,
} from './settings-sections.ts'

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

const SECTION_ICONS = {
  general: SlidersHorizontal,
  appearance: Monitor,
  terminal: Keyboard,
  voice: AudioLines,
  presets: TerminalSquare,
  llm: Cpu,
  recovery: RotateCcw,
  'archived-tasks': Archive,
  about: Info,
} as const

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
      const Icon = SECTION_ICONS[item.id]
      return (
        <Button
          variant="ghost"
          size="sm"
          key={item.id}
          type="button"
          data-settings-nav-item
          aria-current={active ? 'page' : undefined}
          onClick={() => onSelect(item.id)}
          onKeyDown={onKeyDown}
          className={cn(
            SETTINGS_SIDEBAR_CLASSES.navItem,
            'justify-start border-0',
            active
              ? SETTINGS_SIDEBAR_CLASSES.navItemActive
              : SETTINGS_SIDEBAR_CLASSES.navItemInactive
          )}
        >
          <Icon size={16} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
          <span className="truncate">{item.label}</span>
        </Button>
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

export const SettingsSidebar = ({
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
    <aside className="flex w-56 shrink-0 flex-col border-r border-line bg-rail">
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
