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

const handleSegmentKeyDown = (
  event: React.KeyboardEvent<HTMLButtonElement>,
  index: number,
  enabledIndexes: number[],
  options: SegmentedControlOption[],
  itemRefs: React.RefObject<Array<HTMLButtonElement | null>>,
  onChange: (value: string) => void
) => {
  const selectIndex = (target: number | undefined) => {
    if (target === undefined) return
    const opt = options[target]
    if (!opt) return
    onChange(opt.value)
    itemRefs.current[target]?.focus()
  }
  const moveFocus = (delta: number) => {
    if (enabledIndexes.length === 0) return
    const currentPos = Math.max(0, enabledIndexes.indexOf(index))
    const nextPos = (currentPos + delta + enabledIndexes.length) % enabledIndexes.length
    selectIndex(enabledIndexes[nextPos])
  }

  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
    event.preventDefault()
    moveFocus(1)
  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
    event.preventDefault()
    moveFocus(-1)
  } else if (event.key === 'Home' && enabledIndexes.length > 0) {
    event.preventDefault()
    selectIndex(enabledIndexes[0])
  } else if (event.key === 'End' && enabledIndexes.length > 0) {
    event.preventDefault()
    selectIndex(enabledIndexes.at(-1))
  }
}

const SingleSegment = ({
  option,
  size,
  className,
  ariaLabel,
}: {
  option: SegmentedControlOption | undefined
  size: 'sm' | 'md'
  className?: string
  ariaLabel?: string
}) => (
  <div
    role="radiogroup"
    aria-label={ariaLabel}
    className={cn(
      'flex rounded-[var(--as-radius-sm)] border border-line bg-app p-1 opacity-75',
      size === 'sm' ? 'min-h-[32px]' : 'min-h-[38px]',
      className
    )}
  >
    <span
      className={cn(
        'flex flex-1 items-center justify-center rounded-[var(--as-radius-xs)] bg-fill-2 px-3 py-1.5 font-medium whitespace-nowrap text-muted select-none',
        size === 'sm' ? 'text-[12.5px]' : 'text-[13px]'
      )}
      title={option?.title ?? option?.label}
    >
      {option?.label}
    </span>
  </div>
)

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
    return (
      <SingleSegment option={options[0]} size={size} className={className} ariaLabel={ariaLabel} />
    )
  }

  const wrap = options.length >= 4
  const enabledIndexes = options
    .map((opt, index) => (!disabled && !opt.disabled ? index : -1))
    .filter((index) => index >= 0)

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      aria-disabled={disabled || undefined}
      className={cn(
        'rounded-[var(--as-radius-sm)] border border-line bg-app p-1',
        size === 'sm' ? 'min-h-[32px]' : 'min-h-[38px]',
        wrap
          ? 'flex flex-wrap gap-1'
          : cn(
              'grid gap-1',
              options.length === 2 && 'grid-cols-2',
              options.length === 3 && 'grid-cols-3'
            ),
        className
      )}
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
            onKeyDown={(e) =>
              handleSegmentKeyDown(e, index, enabledIndexes, options, itemRefs, onChange)
            }
            className={cn(
              'flex cursor-default items-center justify-center rounded-[var(--as-radius-xs)] px-3 py-1.5 font-medium whitespace-nowrap transition-colors select-none',
              'outline-none focus-visible:ring-2 focus-visible:ring-focus-ring disabled:pointer-events-none disabled:opacity-40',
              wrap ? 'min-w-[fit-content] flex-1' : 'min-w-0',
              size === 'sm' ? 'px-2.5 py-1 text-[12.5px]' : 'text-[13px]',
              selected
                ? 'bg-selected text-ink shadow-xs'
                : 'text-muted hover:bg-fill-1 hover:text-ink'
            )}
          >
            {opt.label}
          </button>
        )
      })}
    </div>
  )
}
