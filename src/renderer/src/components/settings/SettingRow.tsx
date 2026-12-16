import { ChevronRight } from 'lucide-react'
import type * as React from 'react'
import { cn } from '@/ui'

export interface SettingRowProps {
  controlId?: string
  title: React.ReactNode
  description?: React.ReactNode
  badge?: React.ReactNode
  control?: React.ReactNode
  onClick?: () => void
  className?: string
  children?: React.ReactNode
}

export const SettingRow = ({
  controlId,
  title,
  description,
  badge,
  control,
  onClick,
  className,
  children,
}: SettingRowProps) => {
  const heading = (
    <div className="flex flex-wrap items-center gap-2">
      {controlId ? (
        <label htmlFor={controlId} className="cursor-default text-[14px] font-medium text-ink">
          {title}
        </label>
      ) : (
        <span className="text-[14px] font-medium text-ink">{title}</span>
      )}
      {badge}
    </div>
  )

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        className={cn(
          'flex w-full cursor-default items-center justify-between gap-6 px-5 py-4 text-left transition-colors outline-none hover:bg-fill-1 focus-visible:bg-fill-1 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus-ring',
          className
        )}
      >
        <div className="min-w-0 flex-1">
          {heading}
          {description && (
            <p className="mt-1 text-[13px] leading-relaxed text-muted">{description}</p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2 text-muted">
          {control}
          <ChevronRight size={16} strokeWidth={1.75} aria-hidden="true" />
        </div>
      </button>
    )
  }

  if (children) {
    return (
      <div className={cn('px-5 py-4', className)}>
        <div className="flex items-start justify-between gap-6">
          <div className="min-w-0 flex-1">
            {heading}
            {description && (
              <p className="mt-1 text-[13px] leading-relaxed text-muted">{description}</p>
            )}
          </div>
          {control && <div className="flex shrink-0 items-center gap-2">{control}</div>}
        </div>
        {children}
      </div>
    )
  }

  return (
    <div className={cn('flex items-center justify-between gap-6 px-5 py-4', className)}>
      <div className="min-w-0 flex-1">
        {heading}
        {description && (
          <p className="mt-1 text-[13px] leading-relaxed text-muted">{description}</p>
        )}
      </div>
      {control && <div className="flex shrink-0 items-center gap-2">{control}</div>}
    </div>
  )
}
