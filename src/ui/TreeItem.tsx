import { ChevronRight } from 'lucide-react'
import type * as React from 'react'
import { useCallback, useEffect, useRef } from 'react'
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
  const inputRef = useRef<HTMLInputElement>(null)
  const isComposingRef = useRef(false)
  const lastCompositionEndRef = useRef(0)
  const settledRef = useRef(false)
  const openedAtRef = useRef(0)

  const focusInput = useCallback(() => {
    const el = inputRef.current
    if (!el) return
    el.focus({ preventScroll: true })
    el.select()
  }, [])

  useEffect(() => {
    if (!editing) {
      settledRef.current = false
      return
    }
    settledRef.current = false
    isComposingRef.current = false
    lastCompositionEndRef.current = 0
    openedAtRef.current = Date.now()
    focusInput()
    const raf = requestAnimationFrame(focusInput)
    const timer = setTimeout(() => {
      if (document.activeElement !== inputRef.current) focusInput()
    }, 60)
    return () => {
      cancelAnimationFrame(raf)
      clearTimeout(timer)
    }
  }, [editing, focusInput])

  const commitOnce = () => {
    if (settledRef.current) return
    settledRef.current = true
    onEditCommit?.()
  }

  const cancelOnce = () => {
    if (settledRef.current) return
    settledRef.current = true
    onEditCancel?.()
  }

  const isImeKey = (e: React.KeyboardEvent<HTMLInputElement>) =>
    e.nativeEvent.isComposing ||
    isComposingRef.current ||
    e.keyCode === 229 ||
    Date.now() - lastCompositionEndRef.current < 100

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
        selected ? 'bg-selected text-ink' : 'text-ink/90 hover:bg-fill-1',
        className
      )}
      style={{ paddingLeft: `${BASE_INDENT + depth * indentStep}px`, ...style }}
      onClick={(e) => {
        onClick?.(e)
        if (!e.defaultPrevented && !editing) onSelect?.()
      }}
      onKeyDown={(e) => {
        onKeyDown?.(e)
        if (e.defaultPrevented || editing) return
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
      {dropIndicator && (
        <span
          aria-hidden="true"
          className={cn(
            'pointer-events-none absolute right-2 z-20 h-0.5 rounded-full bg-accent',
            dropIndicator === 'before' ? '-top-[1px]' : '-bottom-[1px]'
          )}
          style={{ left: `${BASE_INDENT + depth * indentStep + 6}px` }}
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
        onDoubleClick={(e) => e.stopPropagation()}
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

      {icon && <span className="flex h-5 w-5 shrink-0 items-center justify-center">{icon}</span>}

      {editing ? (
        <input
          ref={inputRef}
          // biome-ignore lint/a11y/noAutofocus: inline tree rename requires immediate focus
          autoFocus
          draggable={false}
          aria-label="Rename"
          value={editValue}
          onChange={(e) => onEditChange?.(e.target.value)}
          onPointerDown={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onCompositionStart={() => {
            isComposingRef.current = true
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false
            lastCompositionEndRef.current = Date.now()
          }}
          onBlur={() => {
            if (settledRef.current || isComposingRef.current) return
            if (Date.now() - openedAtRef.current < 180) {
              requestAnimationFrame(focusInput)
              return
            }
            commitOnce()
          }}
          onKeyDown={(e) => {
            e.stopPropagation()
            if (isImeKey(e)) return
            if (e.key === 'Enter') {
              e.preventDefault()
              commitOnce()
            } else if (e.key === 'Escape') {
              e.preventDefault()
              cancelOnce()
            }
          }}
          className="h-7 min-w-0 flex-1 rounded-[var(--as-radius-xs)] border border-accent bg-app px-2 text-[13.5px] text-ink outline-none select-text"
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
