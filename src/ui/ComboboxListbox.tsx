import { Check, CornerDownLeft } from 'lucide-react'
import { cn } from './cn.ts'

export interface ComboboxOption {
  value: string
  label?: string
  description?: string
  tag?: string
}

export interface ResolvedItem {
  key: string
  value: string
  label?: string
  description?: string
  tag?: string
  custom: boolean
}

const tagToneClasses = (tag: string, custom: boolean): string => {
  const tone = tag.toLowerCase()
  if (custom || tone === 'custom') return 'border border-accent/25 bg-accent-soft text-accent'
  if (tone === 'config') return 'bg-accent-soft text-accent'
  if (tone === 'recent') return 'bg-success-soft text-success'
  return 'bg-fill-2 text-muted'
}

const ComboboxOptionRow = ({
  item,
  index,
  listId,
  active,
  selected,
  onHover,
  onPick,
}: {
  item: ResolvedItem
  index: number
  listId: string
  active: boolean
  selected: boolean
  onHover: (index: number) => void
  onPick: (value: string) => void
}) => {
  const hasDistinctLabel = Boolean(item.label && item.label !== item.value)
  const primary = hasDistinctLabel ? item.label : item.value
  const showSecondary = hasDistinctLabel || Boolean(item.description)

  return (
    <button
      id={`${listId}-${index}`}
      type="button"
      role="option"
      aria-selected={selected}
      onMouseDown={(e) => e.preventDefault()}
      onMouseEnter={() => onHover(index)}
      onClick={() => onPick(item.value)}
      className={cn(
        'flex min-h-[38px] w-full cursor-default items-center justify-between gap-3 rounded-[var(--as-radius-xs)] px-3 py-2 text-left text-[13.5px] transition-colors outline-none',
        active ? 'bg-selected text-ink' : 'text-ink/90'
      )}
    >
      <span className="flex min-w-0 flex-1 items-center gap-2.5">
        {item.custom && (
          <CornerDownLeft size={15} strokeWidth={1.75} className="shrink-0 text-accent" />
        )}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span
            className={cn(
              'truncate leading-snug font-medium',
              !hasDistinctLabel && 'font-mono text-[13px]'
            )}
          >
            {primary}
          </span>
          {showSecondary && (
            <span className="flex min-w-0 items-center gap-1.5 truncate text-[12px] leading-snug text-muted">
              {hasDistinctLabel && (
                <span className="shrink-0 font-mono text-[11.5px] text-faint">{item.value}</span>
              )}
              {hasDistinctLabel && item.description && (
                <span aria-hidden="true" className="text-faint">
                  ·
                </span>
              )}
              {item.description && <span className="truncate">{item.description}</span>}
            </span>
          )}
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-2">
        {item.tag && (
          <span
            className={cn(
              'rounded-full px-2 py-0.5 text-[11px] leading-tight font-medium',
              tagToneClasses(item.tag, item.custom)
            )}
          >
            {item.tag}
          </span>
        )}
        {selected && <Check size={15} strokeWidth={2} className="shrink-0 text-accent" />}
      </span>
    </button>
  )
}

export const ComboboxListbox = ({
  listId,
  ariaLabel,
  dropUp,
  items,
  value,
  activeIndex,
  optionsCount,
  isFiltering,
  allowCustom,
  emptyMessage,
  countLabel,
  onHover,
  onPick,
}: {
  listId: string
  ariaLabel?: string
  dropUp: boolean
  items: ResolvedItem[]
  value: string
  activeIndex: number
  optionsCount: number
  isFiltering: boolean
  allowCustom: boolean
  emptyMessage: string
  countLabel: string
  onHover: (index: number) => void
  onPick: (value: string) => void
}) => {
  const trimmedValue = value.trim()
  const matchedCount = items.filter((item) => !item.custom).length

  return (
    <div
      id={listId}
      role="listbox"
      aria-label={ariaLabel ? `${ariaLabel} suggestions` : 'Suggestions'}
      className={cn(
        'absolute right-0 left-0 z-[80] flex max-h-[300px] flex-col overflow-hidden rounded-[var(--as-radius-md)] border border-line bg-elevated shadow-popover motion-safe:animate-fade-in',
        dropUp ? 'bottom-full mb-1.5' : 'top-full mt-1.5'
      )}
    >
      <div className="as-scroll min-h-0 flex-1 overflow-y-auto p-1.5">
        {items.length === 0 ? (
          <div className="px-3 py-3 text-[13px] text-faint">{emptyMessage}</div>
        ) : (
          items.map((item, index) => (
            <ComboboxOptionRow
              key={item.key}
              item={item}
              index={index}
              listId={listId}
              active={index === activeIndex}
              selected={Boolean(trimmedValue) && item.value === trimmedValue}
              onHover={onHover}
              onPick={onPick}
            />
          ))
        )}
      </div>
      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-line bg-panel/60 px-3 py-2 text-[12px] text-faint select-none">
        <span className="truncate">
          {isFiltering ? `${matchedCount} / ${optionsCount}` : optionsCount} {countLabel}
          {allowCustom ? ' · type any custom ID' : ''}
        </span>
        <span aria-hidden="true" className="shrink-0 text-[11px] text-faint">
          ↑↓ · ↵
        </span>
      </div>
    </div>
  )
}
