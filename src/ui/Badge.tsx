import type * as React from 'react'
import { cn } from './cn.ts'

export type BadgeTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
export type BadgeSize = 'xs' | 'sm'

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone
  size?: BadgeSize
  surface?: 'fill-1' | 'fill-2'
  mono?: boolean
}

const toneClasses: Record<Exclude<BadgeTone, 'neutral'>, string> = {
  accent: 'bg-accent-soft text-accent',
  success: 'bg-success-soft text-success',
  warning: 'bg-fill-2 text-warning',
  danger: 'bg-danger-soft text-danger',
}

export const Badge = ({
  tone = 'neutral',
  size = 'sm',
  surface = 'fill-2',
  mono = false,
  className,
  children,
  ...props
}: BadgeProps) => (
  <span
    {...props}
    className={cn(
      'inline-flex shrink-0 items-center gap-1 rounded-full font-medium',
      size === 'xs' ? 'px-1.5 py-0.5 text-[11px] leading-none' : 'px-2 py-0.5 text-[11px]',
      tone === 'neutral'
        ? cn(surface === 'fill-1' ? 'bg-fill-1' : 'bg-fill-2', 'text-muted')
        : toneClasses[tone],
      mono && 'font-mono',
      className
    )}
  >
    {children}
  </span>
)
