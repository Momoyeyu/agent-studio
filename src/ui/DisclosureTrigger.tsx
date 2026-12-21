import { ChevronRight } from 'lucide-react'
import type { ComponentProps } from 'react'
import { cn } from './cn.ts'

export const DisclosureTrigger = ({
  open,
  variant = 'muted',
  className,
  children,
  ...props
}: ComponentProps<'button'> & { open: boolean; variant?: 'muted' | 'danger' }) => (
  <button
    {...props}
    type="button"
    aria-expanded={open}
    className={cn(
      'flex w-full min-w-0 items-center rounded-as-sm text-left outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus-ring',
      variant === 'muted'
        ? 'gap-1.5 px-1 py-1 text-[12px] text-muted transition-colors hover:bg-fill-1/80 hover:text-ink'
        : 'gap-2 text-danger',
      className
    )}
  >
    {children}
    <ChevronRight
      size={12}
      strokeWidth={1.75}
      aria-hidden="true"
      className={cn(
        'shrink-0 motion-safe:transition-transform',
        variant === 'muted' ? 'text-faint' : 'text-danger/70',
        open && 'rotate-90'
      )}
    />
  </button>
)
