import { Loader2 } from 'lucide-react'
import type * as React from 'react'
import { cn } from './cn.ts'

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger'
export type ButtonSize = 'sm' | 'md' | 'lg'

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  size?: ButtonSize
  loading?: boolean
  ref?: React.Ref<HTMLButtonElement>
}

const variantClasses: Record<ButtonVariant, string> = {
  primary:
    'border border-transparent bg-accent text-accent-ink shadow-xs hover:bg-accent-hover active:bg-accent-hover focus-visible:ring-focus-ring',
  secondary:
    'border border-line bg-elevated text-ink shadow-xs hover:border-line-strong hover:bg-fill-2 active:bg-fill-3 focus-visible:ring-focus-ring',
  ghost:
    'border border-transparent bg-transparent text-muted hover:bg-fill-2 hover:text-ink active:bg-fill-3 focus-visible:ring-focus-ring',
  danger:
    'border border-transparent bg-danger text-accent-ink shadow-xs hover:bg-danger/90 active:bg-danger/85 focus-visible:ring-danger/45',
}

const sizeClasses: Record<ButtonSize, string> = {
  sm: 'h-7 gap-1.5 rounded-as-xs px-2.5 text-[12px] [&_svg]:h-3.5 [&_svg]:w-3.5',
  md: 'h-8 gap-1.5 rounded-as-sm px-3.5 text-[13px] [&_svg]:h-4 [&_svg]:w-4',
  lg: 'h-9 gap-2 rounded-as-sm px-4 text-[13px] [&_svg]:h-4 [&_svg]:w-4',
}

export const Button = ({
  variant = 'primary',
  size = 'md',
  loading = false,
  disabled,
  className,
  children,
  type = 'button',
  ref,
  ...props
}: ButtonProps) => (
  <button
    {...props}
    ref={ref}
    type={type}
    disabled={disabled || loading}
    aria-busy={loading || undefined}
    className={cn(
      'inline-flex shrink-0 cursor-default items-center justify-center font-medium whitespace-nowrap transition-colors select-none',
      'outline-none focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-45',
      '[&_svg]:shrink-0 [&_svg]:[stroke-width:1.75]',
      variantClasses[variant],
      sizeClasses[size],
      className
    )}
  >
    {loading && <Loader2 className="animate-spin" aria-hidden="true" />}
    {children}
  </button>
)
