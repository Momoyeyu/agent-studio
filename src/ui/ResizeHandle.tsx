import type * as React from 'react'
import { cn } from './cn.ts'

export interface ResizeHandleProps {
  label: string
  value: number
  min: number
  max: number
  side: 'left' | 'right'
  resizing?: boolean
  onResizeStart: (event: React.PointerEvent<HTMLDivElement>) => void
  onChange: (value: number) => void
  onReset: () => void
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

export const ResizeHandle = ({
  label,
  value,
  min,
  max,
  side,
  resizing = false,
  onResizeStart,
  onChange,
  onReset,
}: ResizeHandleProps) => {
  const outward = side === 'right' ? 1 : -1
  return (
    // biome-ignore lint/a11y/useSemanticElements: WAI-ARIA window splitter requires a focusable vertical separator
    <div
      role="separator"
      aria-label={label}
      aria-orientation="vertical"
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      tabIndex={0}
      onPointerDown={onResizeStart}
      onDoubleClick={onReset}
      onKeyDown={(event) => {
        if (event.key === 'ArrowLeft') {
          event.preventDefault()
          onChange(clamp(value - 16 * outward, min, max))
        } else if (event.key === 'ArrowRight') {
          event.preventDefault()
          onChange(clamp(value + 16 * outward, min, max))
        } else if (event.key === 'Home') {
          event.preventDefault()
          onChange(min)
        } else if (event.key === 'End') {
          event.preventDefault()
          onChange(max)
        }
      }}
      className={cn(
        'absolute top-0 z-30 h-full w-1 cursor-col-resize touch-none outline-none',
        side === 'right' ? '-right-0.5' : '-left-0.5',
        'after:absolute after:inset-y-0 after:left-0.5 after:w-0.5 after:bg-transparent after:transition-colors',
        'hover:after:bg-accent/60 focus-visible:after:bg-accent',
        resizing && 'after:bg-accent'
      )}
    />
  )
}
