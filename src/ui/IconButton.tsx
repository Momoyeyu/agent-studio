import type * as React from 'react'
import { cn } from './cn.ts'
import { Tooltip } from './Tooltip.tsx'

export type IconButtonVariant = 'ghost' | 'subtle'
export type IconButtonSize = 'xs' | 'sm' | 'md' | 'lg'

export interface IconButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  size?: IconButtonSize
  variant?: IconButtonVariant
  active?: boolean
  tooltip?: React.ReactNode
  tooltipSide?: 'top' | 'right' | 'bottom' | 'left'
  ref?: React.Ref<HTMLButtonElement>
}

const sizeClasses: Record<IconButtonSize, string> = {
  xs: 'h-6 w-6 rounded-[var(--as-radius-xs)] [&_svg]:h-3.5 [&_svg]:w-3.5',
  sm: 'h-8 w-8 rounded-[var(--as-radius-xs)] [&_svg]:h-4 [&_svg]:w-4',
  md: 'h-9 w-9 rounded-[var(--as-radius-sm)] [&_svg]:h-[17px] [&_svg]:w-[17px]',
  lg: 'h-10 w-10 rounded-[var(--as-radius-sm)] [&_svg]:h-[18px] [&_svg]:w-[18px]',
}

const variantClasses: Record<IconButtonVariant, string> = {
  ghost: 'text-muted hover:bg-fill-2 hover:text-ink active:bg-fill-3',
  subtle:
    'border border-line bg-fill-1 text-muted hover:border-line-strong hover:bg-fill-2 hover:text-ink',
}

export const IconButton = ({
  size = 'md',
  variant = 'ghost',
  active = false,
  tooltip,
  tooltipSide = 'bottom',
  className,
  children,
  type = 'button',
  'aria-label': ariaLabel,
  ref,
  ...props
}: IconButtonProps) => {
  const label = ariaLabel ?? (typeof tooltip === 'string' ? tooltip : undefined)
  const button = (
    <button
      {...props}
      ref={ref}
      type={type}
      aria-label={label}
      aria-pressed={active || undefined}
      className={cn(
        'inline-flex shrink-0 cursor-default items-center justify-center transition-colors select-none',
        'outline-none focus-visible:ring-2 focus-visible:ring-focus-ring disabled:pointer-events-none disabled:opacity-40',
        '[&_svg]:shrink-0 [&_svg]:[stroke-width:1.75]',
        variantClasses[variant],
        active && 'bg-selected text-ink hover:bg-selected hover:text-ink',
        sizeClasses[size],
        className
      )}
    >
      {children}
    </button>
  )

  if (!tooltip) return button
  return (
    <Tooltip content={tooltip} side={tooltipSide}>
      {button}
    </Tooltip>
  )
}
