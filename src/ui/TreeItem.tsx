import { ChevronRight } from 'lucide-react'
import type * as React from 'react'
import { cn } from './cn.ts'
import { TreeRenameInput } from './TreeRenameInput.tsx'

export interface TreeItemProps extends React.HTMLAttributes<HTMLDivElement> {
  depth: number
  selected?: boolean
  hasChildren?: boolean
  expanded?: boolean
  onToggleExpand?: () => void
  onSelect?: () => void
  icon?: React.ReactNode
  label: React.ReactNode
  actions?: React.ReactNode
  badge?: React.ReactNode
  trailing?: React.ReactNode
  dropIndicator?: 'before' | 'after' | null
  editing?: boolean
  editValue?: string
  onEditChange?: (value: string) => void
  onEditCommit?: () => void
  onEditCancel?: () => void
  indentStep?: number
  ref?: React.Ref<HTMLDivElement>
}

const BASE_INDENT = 8
const MIN_TREE_CONTENT_WIDTH = 190
const capTreeIndent = (pixels: number): string =>
  `min(${pixels}px, max(${BASE_INDENT}px, calc(100% - ${MIN_TREE_CONTENT_WIDTH}px)))`

const handleItemKeyDown = (
  e: React.KeyboardEvent<HTMLDivElement>,
  {
    editing,
    hasChildren,
    expanded,
    onKeyDown,
    onActivate,
    onToggleExpand,
  }: Pick<
    TreeItemProps,
    'editing' | 'hasChildren' | 'expanded' | 'onKeyDown' | 'onToggleExpand'
  > & { onActivate: () => void }
) => {
  if (e.target !== e.currentTarget) return
  onKeyDown?.(e)
  if (e.defaultPrevented || editing) return
  if (e.key === 'Enter') {
    e.preventDefault()
    onActivate()
  } else if (e.key === 'ArrowRight' && hasChildren && !expanded && onToggleExpand) {
    e.preventDefault()
    onToggleExpand()
  } else if (e.key === 'ArrowLeft' && hasChildren && expanded && onToggleExpand) {
    e.preventDefault()
    onToggleExpand()
  }
}

const TreeRowDecorations = ({
  depth,
  indentStep,
  dropIndicator,
}: {
  depth: number
  indentStep: number
  dropIndicator: 'before' | 'after' | null
}) => (
  <>
    {dropIndicator && (
      <span
        aria-hidden="true"
        className={cn(
          'pointer-events-none absolute right-2 z-20 h-0.5 rounded-full bg-accent',
          dropIndicator === 'before' ? '-top-[1px]' : '-bottom-[1px]'
        )}
        style={{ left: capTreeIndent(BASE_INDENT + depth * indentStep + 6) }}
      >
        <span className="absolute -top-[2px] -left-1 h-1.5 w-1.5 rounded-full bg-accent" />
      </span>
    )}
    {depth > 0 &&
      Array.from({ length: depth }).map((_, level) => (
        <span
          // biome-ignore lint/suspicious/noArrayIndexKey: static indent guides never reorder
          key={level}
          aria-hidden="true"
          className="pointer-events-none absolute top-0 bottom-0 border-l border-line"
          style={{ left: capTreeIndent(BASE_INDENT + 12 + level * indentStep) }}
        />
      ))}
  </>
)

const TreeExpandButton = ({
  hasChildren,
  expanded,
  onToggleExpand,
}: Pick<TreeItemProps, 'hasChildren' | 'expanded' | 'onToggleExpand'>) => (
  <button
    type="button"
    tabIndex={-1}
    disabled={!onToggleExpand}
    aria-label={expanded ? 'Collapse' : 'Expand'}
    onClick={(e) => {
      e.stopPropagation()
      onToggleExpand?.()
    }}
    onDoubleClick={(e) => e.stopPropagation()}
    className={cn(
      'flex h-6 w-6 shrink-0 items-center justify-center rounded-as-xs text-muted transition-colors enabled:hover:bg-fill-2 enabled:hover:text-ink',
      !hasChildren && 'invisible'
    )}
  >
    <ChevronRight
      size={14}
      strokeWidth={1.75}
      className={cn('motion-safe:transition-transform duration-150', expanded && 'rotate-90')}
    />
  </button>
)

export const TreeItem = ({
  depth,
  selected = false,
  hasChildren = false,
  expanded = false,
  onToggleExpand,
  onSelect,
  icon,
  label,
  actions,
  badge,
  trailing,
  dropIndicator = null,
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
}: TreeItemProps) => {
  const activate = () => {
    if (selected && hasChildren && onToggleExpand) {
      onToggleExpand()
      return
    }
    onSelect?.()
  }

  return (
    <div
      {...props}
      ref={ref}
      role="treeitem"
      aria-selected={selected}
      aria-expanded={hasChildren ? expanded : undefined}
      tabIndex={editing ? -1 : 0}
      data-selected={selected}
      className={cn(
        'group relative flex h-9 min-h-[36px] cursor-default items-center gap-2 rounded-[var(--as-radius-sm)] pr-2 text-[13.5px] outline-none transition-colors select-none',
        'focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus-ring',
        selected
          ? 'bg-selected text-ink shadow-[inset_0_0_0_1px_var(--as-accent-soft)]'
          : 'text-ink/90 hover:bg-fill-1',
        className
      )}
      style={{ paddingLeft: capTreeIndent(BASE_INDENT + depth * indentStep), ...style }}
      onClick={(e) => {
        onClick?.(e)
        if (!e.defaultPrevented && !editing) activate()
      }}
      onKeyDown={(e) =>
        handleItemKeyDown(e, {
          editing,
          hasChildren,
          expanded,
          onKeyDown,
          onActivate: activate,
          onToggleExpand,
        })
      }
    >
      <TreeRowDecorations depth={depth} indentStep={indentStep} dropIndicator={dropIndicator} />
      <TreeExpandButton
        hasChildren={hasChildren}
        expanded={expanded}
        onToggleExpand={onToggleExpand}
      />

      {icon && <span className="flex h-5 w-5 shrink-0 items-center justify-center">{icon}</span>}

      {editing ? (
        <TreeRenameInput
          value={editValue}
          onChange={onEditChange}
          onCommit={onEditCommit}
          onCancel={onEditCancel}
        />
      ) : (
        <span className="min-w-0 flex-1 truncate text-[13.5px]">{label}</span>
      )}

      {((!editing && actions) || badge || trailing) && (
        <span data-no-rename="" className="flex shrink-0 items-center gap-1.5">
          {!editing && actions && (
            <span className="hidden shrink-0 items-center group-hover:inline-flex group-has-[:focus-visible]:inline-flex">
              {actions}
            </span>
          )}
          {badge}
          {trailing}
        </span>
      )}
    </div>
  )
}
