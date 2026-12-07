import { Check, ChevronDown, CornerDownLeft } from 'lucide-react'
import type * as React from 'react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { cn } from './cn.ts'

export interface ComboboxOption {
  value: string
  label?: string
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
  'aria-label'?: string
  className?: string
  ref?: React.Ref<HTMLInputElement>
}

interface ResolvedItem {
  key: string
  value: string
  label: string
  tag?: string
  custom: boolean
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
  'aria-label': ariaLabel,
  className,
  ref,
}: ComboboxProps) => {
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)
  const [dropUp, setDropUp] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const listId = useId()

  const items = useMemo<ResolvedItem[]>(() => {
    const query = value.trim().toLowerCase()
    const filtered = query
      ? options.filter(
          (opt) =>
            opt.value.toLowerCase().includes(query) ||
            (opt.label ?? '').toLowerCase().includes(query)
        )
      : options
    const resolved: ResolvedItem[] = filtered.map((opt) => ({
      key: `opt:${opt.value}`,
      value: opt.value,
      label: opt.label ?? opt.value,
      tag: opt.tag,
      custom: false,
    }))
    const trimmed = value.trim()
    if (
      allowCustom &&
      trimmed &&
      !options.some((opt) => opt.value.toLowerCase() === trimmed.toLowerCase())
    ) {
      resolved.push({
        key: `custom:${trimmed}`,
        value: trimmed,
        label: trimmed,
        tag: customTag,
        custom: true,
      })
    }
    return resolved
  }, [options, value, allowCustom, customTag])

  const updatePlacement = () => {
    const rect = rootRef.current?.getBoundingClientRect()
    if (!rect) return
    const spaceBelow = window.innerHeight - rect.bottom
    setDropUp(spaceBelow < 210 && rect.top > spaceBelow)
  }

  const openList = () => {
    if (disabled) return
    updatePlacement()
    setOpen(true)
  }

  const closeList = () => {
    setOpen(false)
    setActiveIndex(-1)
  }

  const pick = (next: string) => {
    onChange(next)
    closeList()
    inputRef.current?.focus()
  }

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false)
        setActiveIndex(-1)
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
        setOpen(false)
        setActiveIndex(-1)
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDownCapture, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDownCapture, true)
    }
  }, [open])

  useEffect(() => {
    if (!open || activeIndex < 0) return
    document.getElementById(`${listId}-${activeIndex}`)?.scrollIntoView({ block: 'nearest' })
  }, [open, activeIndex, listId])

  const setRefs = (node: HTMLInputElement | null) => {
    inputRef.current = node
    if (typeof ref === 'function') ref(node)
    else if (ref) ref.current = node
  }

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
          onChange(e.target.value)
          openList()
          setActiveIndex(-1)
        }}
        onFocus={() => openList()}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            if (items.length === 0) return
            openList()
            setActiveIndex((prev) => (prev + 1) % items.length)
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            if (items.length === 0) return
            openList()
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
          'h-8 w-full rounded-as-sm border border-line bg-app pr-8 pl-3 text-[13px] text-ink transition-colors outline-none',
          'placeholder:text-faint hover:border-line-strong focus:border-accent focus:ring-2 focus:ring-accent/20',
          'disabled:cursor-not-allowed disabled:opacity-50'
        )}
      />
      <button
        type="button"
        tabIndex={-1}
        aria-label="Toggle suggestions"
        disabled={disabled}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          inputRef.current?.focus()
          if (open) closeList()
          else openList()
        }}
        className="absolute top-1/2 right-2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-as-xs text-muted transition-colors outline-none hover:text-ink"
      >
        <ChevronDown
          size={14}
          strokeWidth={1.75}
          className={cn('transition-transform', open && 'rotate-180')}
        />
      </button>

      {open && (
        <div
          id={listId}
          role="listbox"
          aria-label={ariaLabel ? `${ariaLabel} suggestions` : 'Suggestions'}
          className={cn(
            'absolute right-0 left-0 z-[80] max-h-48 overflow-y-auto rounded-as-sm border border-line bg-elevated p-1 shadow-popover motion-safe:animate-fade-in',
            dropUp ? 'bottom-full mb-1' : 'top-full mt-1'
          )}
        >
          {items.length === 0 ? (
            <div className="px-2.5 py-2 text-[12px] text-faint">{emptyMessage}</div>
          ) : (
            items.map((item, index) => {
              const selected = !item.custom && item.value === value.trim()
              const active = index === activeIndex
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
                    'flex w-full cursor-default items-center justify-between gap-2 rounded-as-xs px-2.5 py-1.5 text-left text-[13px] transition-colors outline-none',
                    active ? 'bg-selected text-ink' : 'text-ink/90'
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {item.custom && (
                      <CornerDownLeft
                        size={13}
                        strokeWidth={1.75}
                        className="shrink-0 text-muted"
                      />
                    )}
                    <span className="truncate font-mono text-[12.5px]">{item.label}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {item.tag && (
                      <span
                        className={cn(
                          'rounded-as-xs px-1.5 py-0.5 text-[10.5px] leading-none font-medium',
                          item.custom ? 'bg-accent-soft text-accent' : 'bg-fill-2 text-muted'
                        )}
                      >
                        {item.tag}
                      </span>
                    )}
                    {selected && <Check size={13} strokeWidth={1.75} className="text-accent" />}
                  </span>
                </button>
              )
            })
          )}
        </div>
      )}
    </div>
  )
}
