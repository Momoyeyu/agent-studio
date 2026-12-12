import type { NodeStatus } from '../shared/types.ts'
import { cn } from './cn.ts'

export type StatusDotSize = 'sm' | 'md'

export interface StatusDotProps {
  status: NodeStatus
  size?: StatusDotSize
  className?: string
}

const statusColor: Record<NodeStatus, string> = {
  running: 'bg-running will-change-opacity motion-safe:animate-status-pulse',
  starting: 'bg-starting will-change-opacity motion-safe:animate-status-pulse',
  idle: 'bg-idle',
  exited: 'bg-exited',
  stopped: 'bg-stopped',
}

export const StatusDot = ({ status, size = 'md', className }: StatusDotProps) => (
  <span
    role="status"
    title={status}
    aria-label={status}
    className={cn(
      'inline-block shrink-0 rounded-full',
      size === 'sm' ? 'h-2 w-2' : 'h-2.5 w-2.5',
      statusColor[status],
      className
    )}
  />
)
