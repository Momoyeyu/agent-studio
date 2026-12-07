import { ChevronRight } from 'lucide-react'
import type * as React from 'react'
import { cn } from './cn.ts'

export interface TreeItemProps extends React.HTMLAttributes<HTMLDivElement> {
  depth: number
  selected?: boolean
  hasChildren?: boolean
  expanded?: boolean
  onToggleExpand?: () => void
  onSelect?: () => void
  icon?: React.ReactNode
  label: React.ReactNode
  badge?: React.ReactNode
  trailing?: React.ReactNode
  editing?: boolean
  editValue?: string
  onEditChange?: (value: string) => void
  onEditCommit?: () => void
  onEditCancel?: () => void
  indentStep?: number
  ref?: React.Ref<HTMLDivElement>
}

const BASE_INDENT = 8

export const TreeItem = ({
  depth,
  selected = false,
  hasChildren = false,
  expanded = false,
  onToggleExpand,
  onSelect,
  icon,
  label,
  badge,
  trailing,
  editing = false,
  editValue = '',
  onEditChange,
  onEditCommit,
  onEditCancel,
  indentStep = 18,
  className,
  style,
  onClick,
  onKeyDown,
  ref,
  ...props
}: TreeItemProps) => (
  <div
    {...props}
    ref={ref}
    role="treeitem"
    aria-selected={selected}
    aria-expanded={hasChildren ? expanded : undefined}
    tabIndex={0}
    data-selected={selected}
    className={cn(
      'group relative flex h-9 min-h-[36px] cursor-default items-center gap-2.5 rounded-[var(--as-radius-sm)] pr-2.5 text-[13.5px] outline-none transition-colors select-none',
      'focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus-ring',
      selected ? 'bg-selected text-ink' : 'text-ink/90 hover:bg-fill-1',
      className
    )}
    style={{ paddingLeft: `${BASE_INDENT + depth * indentStep}px`, ...style }}
    onClick={(e) => {
      onClick?.(e)
      if (!e.defaultPrevented) onSelect?.()
    }}
    onKeyDown={(e) => {
      onKeyDown?.(e)
      if (e.defaultPrevented) return
      if (e.key === 'Enter') {
        e.preventDefault()
        onSelect?.()
      } else if (e.key === 'ArrowRight' && hasChildren && !expanded) {
        e.preventDefault()
        onToggleExpand?.()
      } else if (e.key === 'ArrowLeft' && hasChildren && expanded) {
        e.preventDefault()
        onToggleExpand?.()
      }
    }}
  >
    {depth > 0 &&
      Array.from({ length: depth }).map((_, level) => (
        <span
          // biome-ignore lint/suspicious/noArrayIndexKey: static indent guides never reorder
          key={level}
          aria-hidden="true"
          className="pointer-events-none absolute top-0 bottom-0 border-l border-line"
          style={{ left: `${BASE_INDENT + 12 + level * indentStep}px` }}
        />
      ))}

    <button
      type="button"
      tabIndex={-1}
      aria-label={expanded ? 'Collapse' : 'Expand'}
      onClick={(e) => {
        e.stopPropagation()
        onToggleExpand?.()
      }}
      className={cn(
        'flex h-6 w-6 shrink-0 items-center justify-center rounded-[var(--as-radius-xs)] text-muted transition-colors hover:bg-fill-2 hover:text-ink',
        !hasChildren && 'invisible'
      )}
    >
      <ChevronRight
        size={14}
        strokeWidth={1.75}
        className={cn('transition-transform duration-150', expanded && 'rotate-90')}
      />
    </button>

    {icon && (
      <span className="flex h-4 w-4 shrink-0 items-center justify-center [&_svg]:h-4 [&_svg]:w-4">
        {icon}
      </span>
    )}

    {editing ? (
      <input
        // biome-ignore lint/a11y/noAutofocus: inline tree rename requires immediate focus
        autoFocus
        aria-label="Rename"
        value={editValue}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => onEditChange?.(e.target.value)}
        onClick={(e) => e.stopPropagation()}
        onBlur={() => onEditCommit?.()}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.key === 'Enter') {
            e.preventDefault()
            onEditCommit?.()
          } else if (e.key === 'Escape') {
            e.preventDefault()
            onEditCancel?.()
          }
        }}
        className="h-7 min-w-0 flex-1 rounded-[var(--as-radius-xs)] border border-accent bg-app px-2 text-[13.5px] text-ink outline-none"
      />
    ) : (
      <span className="min-w-0 flex-1 truncate text-[13.5px]">{label}</span>
    )}

    {badge && <span className="ml-1 shrink-0">{badge}</span>}
    {trailing && <span className="ml-1 flex shrink-0 items-center gap-1.5">{trailing}</span>}
  </div>
)
