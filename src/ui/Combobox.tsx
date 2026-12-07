import { Check, ChevronDown, CornerDownLeft, X } from 'lucide-react'
import type * as React from 'react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { cn } from './cn.ts'

export interface ComboboxOption {
  value: string
  label?: string
  description?: string
  tag?: string
}

export interface ComboboxProps {
  id?: string
  value: string
  onChange: (value: string) => void
  options: ComboboxOption[]
  placeholder?: string
  disabled?: boolean
  allowCustom?: boolean
  customTag?: string
  emptyMessage?: string
  countLabel?: string
  'aria-label'?: string
  className?: string
  ref?: React.Ref<HTMLInputElement>
}

interface ResolvedItem {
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

export const Combobox = ({
  id,
  value,
  onChange,
  options,
  placeholder,
  disabled = false,
  allowCustom = true,
  customTag = 'custom',
  emptyMessage = 'No matches',
  countLabel = 'options',
  'aria-label': ariaLabel,
  className,
  ref,
}: ComboboxProps) => {
  const [open, setOpen] = useState(false)
  const [filter, setFilter] = useState<string | null>(null)
  const [activeIndex, setActiveIndex] = useState(-1)
  const [dropUp, setDropUp] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const listId = useId()

  const items = useMemo<ResolvedItem[]>(() => {
    const query = (filter ?? '').trim().toLowerCase()
    const filtered = query
      ? options.filter((opt) =>
          [opt.value, opt.label, opt.description].some((text) =>
            text?.toLowerCase().includes(query)
          )
        )
      : options
    const resolved: ResolvedItem[] = filtered.map((opt) => ({
      key: `opt:${opt.value}`,
      value: opt.value,
      label: opt.label,
      description: opt.description,
      tag: opt.tag,
      custom: false,
    }))
    const candidate = (filter ?? value).trim()
    if (
      allowCustom &&
      candidate &&
      !options.some((opt) => opt.value.toLowerCase() === candidate.toLowerCase())
    ) {
      resolved.push({
        key: `custom:${candidate}`,
        value: candidate,
        description: filter !== null ? 'Use custom model ID' : undefined,
        tag: customTag,
        custom: true,
      })
    }
    return resolved
  }, [options, filter, value, allowCustom, customTag])

  const updatePlacement = () => {
    const rect = rootRef.current?.getBoundingClientRect()
    if (!rect) return
    const spaceBelow = window.innerHeight - rect.bottom
    setDropUp(spaceBelow < 280 && rect.top > spaceBelow)
  }

  const browseAll = () => {
    setFilter(null)
    const selectedIdx = options.findIndex((opt) => opt.value === value.trim())
    setActiveIndex(selectedIdx)
  }

  const openList = () => {
    if (disabled) return
    updatePlacement()
    setOpen(true)
  }

  const closeList = useCallback(() => {
    setOpen(false)
    setFilter(null)
    setActiveIndex(-1)
  }, [])

  const pick = (next: string) => {
    onChange(next)
    closeList()
    inputRef.current?.focus()
  }

  const clearValue = () => {
    onChange('')
    browseAll()
    openList()
    inputRef.current?.focus()
  }

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        closeList()
      }
    }
    const onKeyDownCapture = (event: KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        !event.isComposing &&
        rootRef.current?.contains(event.target as Node)
      ) {
        event.preventDefault()
        event.stopPropagation()
        closeList()
        inputRef.current?.focus()
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDownCapture, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDownCapture, true)
    }
  }, [open, closeList])

  useEffect(() => {
    if (!open || activeIndex < 0) return
    document.getElementById(`${listId}-${activeIndex}`)?.scrollIntoView({ block: 'nearest' })
  }, [open, activeIndex, listId])

  const setRefs = (node: HTMLInputElement | null) => {
    inputRef.current = node
    if (typeof ref === 'function') ref(node)
    else if (ref) ref.current = node
  }

  const showClear = Boolean(value) && !disabled
  const matchedCount = items.filter((item) => !item.custom).length
  const isFiltering = Boolean(filter?.trim())

  return (
    <div ref={rootRef} className={cn('relative', className)}>
      <input
        id={id}
        ref={setRefs}
        role="combobox"
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={open && activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined}
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        placeholder={placeholder}
        value={value}
        onChange={(e) => {
          const next = e.target.value
          onChange(next)
          setFilter(next)
          setActiveIndex(-1)
          openList()
        }}
        onFocus={() => {
          if (!open) {
            browseAll()
            openList()
          }
        }}
        onClick={() => {
          if (!open) {
            browseAll()
            openList()
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            if (!open) {
              browseAll()
              openList()
              return
            }
            if (items.length === 0) return
            setActiveIndex((prev) => (prev + 1) % items.length)
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            if (!open) {
              browseAll()
              openList()
              return
            }
            if (items.length === 0) return
            setActiveIndex((prev) => (prev <= 0 ? items.length - 1 : prev - 1))
          } else if (e.key === 'Enter' && open && activeIndex >= 0) {
            const item = items[activeIndex]
            if (item) {
              e.preventDefault()
              pick(item.value)
            }
          } else if (e.key === 'Escape' && open) {
            e.preventDefault()
            e.stopPropagation()
            closeList()
          } else if (e.key === 'Tab') {
            closeList()
          }
        }}
        className={cn(
          'h-10 w-full rounded-[var(--as-radius-sm)] border border-line bg-app pl-3.5 text-[14px] text-ink transition-colors outline-none',
          showClear ? 'pr-15' : 'pr-9',
          'placeholder:text-faint hover:border-line-strong focus:border-accent focus:ring-2 focus:ring-accent/25',
          'disabled:cursor-not-allowed disabled:opacity-50'
        )}
      />
      {showClear && (
        <button
          type="button"
          tabIndex={-1}
          aria-label="Clear selection"
          onMouseDown={(e) => e.preventDefault()}
          onClick={clearValue}
          className="absolute top-1/2 right-8 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-[var(--as-radius-xs)] text-muted transition-colors outline-none hover:bg-fill-2 hover:text-ink focus-visible:ring-2 focus-visible:ring-focus-ring"
        >
          <X size={14} strokeWidth={1.75} />
        </button>
      )}
      <button
        type="button"
        tabIndex={-1}
        aria-label="Toggle suggestions"
        disabled={disabled}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          inputRef.current?.focus()
          if (open) closeList()
          else {
            browseAll()
            openList()
          }
        }}
        className="absolute top-1/2 right-2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-[var(--as-radius-xs)] text-muted transition-colors outline-none hover:bg-fill-2 hover:text-ink"
      >
        <ChevronDown
          size={16}
          strokeWidth={1.75}
          className={cn('transition-transform duration-150', open && 'rotate-180')}
        />
      </button>

      {open && (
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
              items.map((item, index) => {
                const trimmedValue = value.trim()
                const selected = Boolean(trimmedValue) && item.value === trimmedValue
                const active = index === activeIndex
                const hasDistinctLabel = Boolean(item.label && item.label !== item.value)
                const primary = hasDistinctLabel ? item.label : item.value
                const showSecondary = hasDistinctLabel || Boolean(item.description)
                return (
                  <button
                    key={item.key}
                    id={`${listId}-${index}`}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => pick(item.value)}
                    className={cn(
                      'flex min-h-[38px] w-full cursor-default items-center justify-between gap-3 rounded-[var(--as-radius-xs)] px-3 py-2 text-left text-[13.5px] transition-colors outline-none',
                      active ? 'bg-selected text-ink' : 'text-ink/90'
                    )}
                  >
                    <span className="flex min-w-0 flex-1 items-center gap-2.5">
                      {item.custom && (
                        <CornerDownLeft
                          size={15}
                          strokeWidth={1.75}
                          className="shrink-0 text-accent"
                        />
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
                              <span className="shrink-0 font-mono text-[11.5px] text-faint">
                                {item.value}
                              </span>
                            )}
                            {hasDistinctLabel && item.description && (
                              <span aria-hidden="true" className="text-faint">
                                ·
                              </span>
                            )}
                            {item.description && (
                              <span className="truncate">{item.description}</span>
                            )}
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
                      {selected && (
                        <Check size={15} strokeWidth={2} className="shrink-0 text-accent" />
                      )}
                    </span>
                  </button>
                )
              })
            )}
          </div>
          <div className="flex shrink-0 items-center justify-between gap-2 border-t border-line bg-panel/60 px-3 py-2 text-[12px] text-faint select-none">
            <span className="truncate">
              {isFiltering ? `${matchedCount} / ${options.length}` : options.length} {countLabel}
              {allowCustom ? ' · type any custom ID' : ''}
            </span>
            <span aria-hidden="true" className="shrink-0 text-[11px] text-faint">
              ↑↓ · ↵
            </span>
          </div>
        </div>
      )}
    </div>
  )
}
