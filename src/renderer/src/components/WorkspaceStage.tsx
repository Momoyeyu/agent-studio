import { LoaderCircle, Play } from 'lucide-react'
import { lazy, memo, Suspense } from 'react'
import { Button } from '@/ui'
import type {
  AgentNode,
  CommandPreset,
  NodeHandoffState,
  NodeInteractionState,
  RecoveryStatus,
} from '../../../shared/types.ts'
import { api } from '../api.ts'
import { isNodeLiveStatus, isNodeRecovering } from '../store-events.ts'
import type { TerminalViewProps } from './TerminalView.tsx'
import { HandoffBanner, InteractionBanner } from './WorkspaceBanners.tsx'
import { WorkspaceEmptyState } from './WorkspaceEmptyState.tsx'

export const loadTerminalView = () => import('./TerminalView.tsx')
const TerminalView = lazy(() => loadTerminalView().then((m) => ({ default: m.TerminalView })))

const InactiveNodeOverlay = ({
  node,
  starting,
  onStart,
}: {
  node: AgentNode
  starting: boolean
  onStart: (node: AgentNode) => void
}) => (
  <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-terminal/45 p-6 backdrop-blur-[1px]">
    <div className="pointer-events-auto relative z-10 flex flex-col items-center gap-4 rounded-[var(--as-radius-lg)] border border-line bg-panel/95 px-6 py-5 text-center shadow-popover">
      <p className="text-[13.5px] text-muted">
        {node.status === 'exited' ? `进程已退出 (code ${node.exit_code ?? 0})` : 'Agent 尚未运行'}
      </p>
      <Button variant="secondary" loading={starting} onClick={() => void onStart(node)}>
        <Play />
        启动 Agent
      </Button>
    </div>
  </div>
)

const RecoveryPendingHint = () => (
  <div
    role="status"
    className="pointer-events-none absolute top-3 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 rounded-full border border-line bg-panel/90 px-3 py-1 text-[12px] text-muted shadow-popover"
  >
    <LoaderCircle
      size={13}
      strokeWidth={1.75}
      aria-hidden="true"
      className="motion-safe:animate-spin"
    />
    正在恢复会话…
  </div>
)

interface WorkspaceStageProps {
  node: AgentNode | null
  handoff: NodeHandoffState | undefined
  interaction: NodeInteractionState | undefined
  presets: CommandPreset[]
  recoveryStatus: RecoveryStatus | null
  kernelBootId: string | null
  projectRootDir: string | null
  starting: boolean
  retryingHandoff: boolean
  error: string | null
  ready: boolean
  hasProject: boolean
  hasTask: boolean
  hasRootNode: boolean
  onStartNode: (node: AgentNode) => void
  onShowHandoffDetail: (nodeId: string) => void
  onRetryHandoff: (node: AgentNode) => void
  onError: (err: unknown) => void
  onNewProject: () => void
  onNewTask: () => void
  onRecruitRoot: () => void
  onTerminalData: TerminalViewProps['onTerminalData']
  onNodeLifecycle: TerminalViewProps['onNodeLifecycle']
}

export const WorkspaceStage = memo(function WorkspaceStage({
  node,
  handoff,
  interaction,
  presets,
  recoveryStatus,
  kernelBootId,
  projectRootDir,
  starting,
  retryingHandoff,
  error,
  ready,
  hasProject,
  hasTask,
  hasRootNode,
  onStartNode,
  onShowHandoffDetail,
  onRetryHandoff,
  onError,
  onNewProject,
  onNewTask,
  onRecruitRoot,
  onTerminalData,
  onNodeLifecycle,
}: WorkspaceStageProps) {
  const showInteractionBanner = Boolean(
    interaction && (interaction.escalated_to_user || handoff?.status !== 'waiting_user')
  )
  const recovering = node ? isNodeRecovering(recoveryStatus, node.id) : false
  return (
    <main className="relative flex min-w-0 flex-1 flex-col bg-terminal">
      {node && handoff && (
        <HandoffBanner
          handoff={handoff}
          retrying={retryingHandoff}
          onShowDetail={() => onShowHandoffDetail(node.id)}
          onRetry={() => onRetryHandoff(node)}
        />
      )}
      {node && interaction && showInteractionBanner && (
        <InteractionBanner
          interaction={interaction}
          onDismiss={() => void api.dismissInteraction(node.id).catch(onError)}
        />
      )}
      <div className="relative min-h-0 flex-1">
        {node ? (
          <>
            <Suspense fallback={<div className="h-full w-full bg-terminal" />}>
              <TerminalView
                node={node}
                presets={presets}
                projectRootDir={projectRootDir}
                recoveryStatus={recoveryStatus}
                kernelBootId={kernelBootId}
                onTerminalData={onTerminalData}
                onNodeLifecycle={onNodeLifecycle}
              />
            </Suspense>
            {recovering && <RecoveryPendingHint />}
            {!isNodeLiveStatus(node) && !recovering && (
              <InactiveNodeOverlay node={node} starting={starting} onStart={onStartNode} />
            )}
          </>
        ) : (
          <WorkspaceEmptyState
            error={error}
            ready={ready}
            hasProject={hasProject}
            hasTask={hasTask}
            hasRootNode={hasRootNode}
            onNewProject={onNewProject}
            onNewTask={onNewTask}
            onRecruit={onRecruitRoot}
          />
        )}
      </div>
    </main>
  )
})
