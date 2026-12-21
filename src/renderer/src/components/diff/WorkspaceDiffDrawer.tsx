import { lazy, Suspense } from 'react'
import { cn } from '@/ui'
import type { AgentNode, NodeInteractionState } from '../../../../shared/types.ts'
import { closeDiffDrawer } from '../../store-diff.ts'
import type { DiffDrawerLayout } from '../../workspace-drawers.ts'

const DiffDrawer = lazy(() =>
  import('./DiffDrawer.tsx').then((module) => ({ default: module.DiffDrawer }))
)

export const WorkspaceDiffDrawer = ({
  node,
  nodes,
  interaction,
  layout,
  onTop,
  visible,
}: {
  node: AgentNode
  nodes: AgentNode[]
  interaction: NodeInteractionState | undefined
  layout: DiffDrawerLayout
  onTop: boolean
  visible: boolean
}) => (
  <div
    className={cn(
      'min-w-0 shrink-0 bg-app',
      layout.overlay && 'absolute inset-y-0 left-0 shadow-modal',
      layout.overlay && (onTop ? 'z-40' : 'z-30')
    )}
    style={{ width: layout.width ?? '100%' }}
    inert={layout.overlay && !onTop && visible}
  >
    <Suspense fallback={null}>
      <DiffDrawer
        key={node.id}
        node={node}
        nodes={nodes}
        interaction={interaction}
        compact={layout.compact}
        onTop={onTop}
        onClose={closeDiffDrawer}
      />
    </Suspense>
  </div>
)
