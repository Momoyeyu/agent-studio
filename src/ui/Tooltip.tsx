import * as RadixTooltip from '@radix-ui/react-tooltip'
import type * as React from 'react'
import { cn } from './cn.ts'

export const TooltipProvider = ({
  delayDuration = 350,
  skipDelayDuration = 150,
  children,
}: {
  delayDuration?: number
  skipDelayDuration?: number
  children: React.ReactNode
}) => (
  <RadixTooltip.Provider delayDuration={delayDuration} skipDelayDuration={skipDelayDuration}>
    {children}
  </RadixTooltip.Provider>
)

export interface TooltipProps {
  content: React.ReactNode
  children: React.ReactNode
  side?: 'top' | 'right' | 'bottom' | 'left'
  align?: 'start' | 'center' | 'end'
  sideOffset?: number
  disabled?: boolean
  className?: string
}

export const Tooltip = ({
  content,
  children,
  side = 'top',
  align = 'center',
  sideOffset = 6,
  disabled = false,
  className,
}: TooltipProps) => {
  if (disabled || content === undefined || content === null || content === '') {
    return <>{children}</>
  }
  return (
    <RadixTooltip.Root>
      <RadixTooltip.Trigger asChild>{children}</RadixTooltip.Trigger>
      <RadixTooltip.Portal>
        <RadixTooltip.Content
          side={side}
          align={align}
          sideOffset={sideOffset}
          className={cn(
            'z-[120] max-w-[280px] select-none rounded-[var(--as-radius-xs)] border border-tooltip-line bg-tooltip-surface px-2.5 py-1.5 text-[12.5px] leading-snug text-tooltip-ink shadow-popover motion-safe:animate-fade-in',
            className
          )}
        >
          {content}
        </RadixTooltip.Content>
      </RadixTooltip.Portal>
    </RadixTooltip.Root>
  )
}
