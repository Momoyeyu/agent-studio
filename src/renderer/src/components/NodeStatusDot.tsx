import { StatusDot, type StatusDotSize } from '@/ui'
import type { AgentNode } from '../../../shared/types.ts'
import { formatNodeStatusLabel, resolveNodeDotStatus } from '../workspace-badges.ts'

export const NodeStatusDot = ({
  node,
  size = 'md',
  className,
}: {
  node: AgentNode
  size?: StatusDotSize
  className?: string
}) => (
  <StatusDot
    status={resolveNodeDotStatus(node)}
    size={size}
    title={formatNodeStatusLabel(node)}
    className={className}
  />
)
