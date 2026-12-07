import type * as React from 'react'
import { useRef } from 'react'
import { cn } from './cn.ts'

export interface SegmentedControlOption {
  value: string
  label: string
  disabled?: boolean
  title?: string
}

export interface SegmentedControlProps {
  options: SegmentedControlOption[]
  value: string
  onChange: (value: string) => void
  size?: 'sm' | 'md'
  disabled?: boolean
  className?: string
  'aria-label'?: string
}

export const SegmentedControl = ({
  options,
  value,
  onChange,
  size = 'md',
  disabled = false,
  className,
  'aria-label': ariaLabel,
}: SegmentedControlProps) => {
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([])

  if (options.length === 0) return null

  if (options.length === 1) {
    const only = options[0]
    return (
      <div
        className={cn('flex rounded-as-sm border border-line bg-app p-0.5 opacity-75', className)}
      >
        <span
          className={cn(
            'flex flex-1 items-center justify-center truncate rounded-as-xs bg-fill-2 font-medium text-muted select-none',
            size === 'sm' ? 'h-6 px-2 text-[12px]' : 'h-7 px-2.5 text-[12px]'
          )}
          title={only?.title ?? only?.label}
        >
          {only?.label}
        </span>
      </div>
    )
  }

  const enabledIndexes = options
    .map((opt, index) => (!disabled && !opt.disabled ? index : -1))
    .filter((index) => index >= 0)

  const moveFocus = (fromIndex: number, delta: number) => {
    if (enabledIndexes.length === 0) return
    const currentPos = Math.max(0, enabledIndexes.indexOf(fromIndex))
    const nextPos = (currentPos + delta + enabledIndexes.length) % enabledIndexes.length
    const nextIndex = enabledIndexes[nextPos]
    if (nextIndex === undefined) return
    const nextOption = options[nextIndex]
    if (!nextOption) return
    onChange(nextOption.value)
    itemRefs.current[nextIndex]?.focus()
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault()
      moveFocus(index, 1)
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault()
      moveFocus(index, -1)
    } else if (event.key === 'Home' && enabledIndexes.length > 0) {
      event.preventDefault()
      const first = enabledIndexes[0]
      const opt = first !== undefined ? options[first] : undefined
      if (first !== undefined && opt) {
        onChange(opt.value)
        itemRefs.current[first]?.focus()
      }
    } else if (event.key === 'End' && enabledIndexes.length > 0) {
      event.preventDefault()
      const last = enabledIndexes.at(-1)
      const opt = last !== undefined ? options[last] : undefined
      if (last !== undefined && opt) {
        onChange(opt.value)
        itemRefs.current[last]?.focus()
      }
    }
  }

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      aria-disabled={disabled || undefined}
      className={cn('grid gap-0.5 rounded-as-sm border border-line bg-app p-0.5', className)}
      style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
    >
      {options.map((opt, index) => {
        const selected = opt.value === value
        const itemDisabled = disabled || opt.disabled
        return (
          // biome-ignore lint/a11y/useSemanticElements: WAI-ARIA radiogroup segmented control uses roving radio buttons
          <button
            key={opt.value}
            ref={(el) => {
              itemRefs.current[index] = el
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={itemDisabled}
            tabIndex={selected || (!options.some((o) => o.value === value) && index === 0) ? 0 : -1}
            title={opt.title ?? opt.label}
            onClick={() => onChange(opt.value)}
            onKeyDown={(e) => handleKeyDown(e, index)}
            className={cn(
              'flex cursor-default items-center justify-center truncate rounded-as-xs font-medium transition-colors select-none',
              'outline-none focus-visible:ring-2 focus-visible:ring-focus-ring disabled:pointer-events-none disabled:opacity-40',
              size === 'sm' ? 'h-6 px-2 text-[12px]' : 'h-7 px-2.5 text-[12px]',
              selected
                ? 'bg-selected text-ink shadow-xs'
                : 'text-muted hover:bg-fill-1 hover:text-ink'
            )}
          >
            <span className="truncate">{opt.label}</span>
          </button>
        )
      })}
    </div>
  )
}
