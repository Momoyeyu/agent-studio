import type * as React from 'react'
import { cn } from './cn.ts'

export interface EmptyStateProps {
  icon?: React.ReactNode
  title: React.ReactNode
  description?: React.ReactNode
  action?: React.ReactNode
  size?: 'sm' | 'md'
  className?: string
}

export const EmptyState = ({
  icon,
  title,
  description,
  action,
  size = 'md',
  className,
}: EmptyStateProps) => (
  <div
    className={cn(
      'flex flex-col items-center justify-center text-center',
      size === 'sm' ? 'gap-3 px-6 py-8' : 'h-full gap-5 px-8',
      className
    )}
  >
    {icon}
    <div className={cn('select-text', size === 'sm' ? 'space-y-1' : 'max-w-[360px] space-y-2')}>
      {size === 'sm' ? (
        <h2 className="text-[13.5px] font-semibold text-ink">{title}</h2>
      ) : (
        <h1 className="text-[18px] font-semibold tracking-tight text-ink">{title}</h1>
      )}
      {description && (
        <p
          className={cn(
            'leading-relaxed break-words text-muted',
            size === 'sm' ? 'text-[12.5px]' : 'text-[14px]'
          )}
        >
          {description}
        </p>
      )}
    </div>
    {action}
  </div>
)
