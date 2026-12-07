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
  indentStep = 14,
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
      'group relative flex h-7 cursor-default items-center pr-2 outline-none transition-colors select-none',
      'focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-focus-ring',
      selected ? 'bg-selected text-ink' : 'text-ink/90 hover:bg-fill-1',
      className
    )}
    style={{ paddingLeft: `${6 + depth * indentStep}px`, ...style }}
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
          style={{ left: `${14 + level * indentStep}px` }}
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
        'mr-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-as-xs text-muted transition-colors hover:bg-fill-2 hover:text-ink',
        !hasChildren && 'invisible'
      )}
    >
      <ChevronRight
        size={13}
        strokeWidth={1.75}
        className={cn('transition-transform duration-150', expanded && 'rotate-90')}
      />
    </button>

    {icon && (
      <span className="mr-1.5 flex shrink-0 items-center justify-center [&_svg]:h-3.5 [&_svg]:w-3.5">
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
        className="h-5 min-w-0 flex-1 rounded-as-xs border border-accent bg-app px-1 text-[13px] text-ink outline-none"
      />
    ) : (
      <span className="min-w-0 flex-1 truncate text-[13px]">{label}</span>
    )}

    {badge && <span className="ml-1.5 shrink-0">{badge}</span>}
    {trailing && <span className="ml-1 flex shrink-0 items-center gap-0.5">{trailing}</span>}
  </div>
)
