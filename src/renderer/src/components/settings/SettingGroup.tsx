import type * as React from 'react'
import { cn } from '@/ui'

export interface SettingGroupProps {
  caption?: React.ReactNode
  action?: React.ReactNode
  className?: string
  children: React.ReactNode
}

export const SettingGroup = ({ caption, action, className, children }: SettingGroupProps) => (
  <section className={cn('space-y-2', className)}>
    {(caption || action) && (
      <div className="flex min-h-7 items-center justify-between gap-3 px-1">
        {caption ? (
          <h2 className="text-[12px] font-semibold tracking-[0.03em] text-muted select-none">
            {caption}
          </h2>
        ) : (
          <span />
        )}
        {action}
      </div>
    )}
    <div className="divide-y divide-line overflow-hidden rounded-as-lg border border-line bg-paper shadow-card">
      {children}
    </div>
  </section>
)
