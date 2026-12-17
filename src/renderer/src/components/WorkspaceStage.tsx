import { LoaderCircle, Play } from 'lucide-react'
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, cn } from '@/ui'
import type { NodeViewKind } from '../../../shared/diff-types.ts'
import type {
  AgentNode,
  CommandPreset,
  NodeHandoffState,
  NodeInteractionState,
  RecoveryStatus,
} from '../../../shared/types.ts'
import { api } from '../api.ts'
import { useNodeView } from '../node-view-store.ts'
import { closeDiffDrawer, handleDiffNodeStatusChange, useDiffStore } from '../store-diff.ts'
import { isNodeDormant, isNodeLiveStatus, isNodeRecovering } from '../store-events.ts'
import { onNodeViewFocusRequest, scheduleViewFocus } from '../view-focus.ts'
import type { TerminalViewProps } from './TerminalView.tsx'
import {
  DormantNodeHint,
  HandoffBanner,
  InteractionBanner,
  SessionIssueBanner,
} from './WorkspaceBanners.tsx'
import { WorkspaceEmptyState } from './WorkspaceEmptyState.tsx'

export const loadTerminalView = () => import('./TerminalView.tsx')
const TerminalView = lazy(() => loadTerminalView().then((m) => ({ default: m.TerminalView })))
const ChatView = lazy(() => import('./chat/ChatView.tsx').then((m) => ({ default: m.ChatView })))
const DiffDrawer = lazy(() =>
  import('./diff/DiffDrawer.tsx').then((m) => ({ default: m.DiffDrawer }))
)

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

const TerminalInactiveLayer = ({
  node,
  recovering,
  starting,
  onStart,
}: {
  node: AgentNode
  recovering: boolean
  starting: boolean
  onStart: (node: AgentNode) => void
}) => {
  if (recovering) return <RecoveryPendingHint />
  if (isNodeDormant(node)) return <DormantNodeHint />
  if (!isNodeLiveStatus(node) && !node.session_issue) {
    return <InactiveNodeOverlay node={node} starting={starting} onStart={onStart} />
  }
  return null
}

const shouldShowInteractionBanner = (
  chatActive: boolean,
  interaction: NodeInteractionState | undefined,
  handoff: NodeHandoffState | undefined
): boolean =>
  Boolean(
    !chatActive &&
      interaction &&
      (interaction.escalated_to_user || handoff?.status !== 'waiting_user')
  )

const useDiffDrawerLifecycle = (
  nodeId: string | null,
  nodeStatus: string | undefined,
  drawerOpen: boolean
) => {
  const prevStatusRef = useRef<string | undefined>(nodeStatus)
  useEffect(() => {
    const prev = prevStatusRef.current
    prevStatusRef.current = nodeStatus
    if (nodeId && nodeStatus) handleDiffNodeStatusChange(nodeId, prev, nodeStatus)
  }, [nodeId, nodeStatus])

  useEffect(() => {
    if (!drawerOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return
      const target = event.target as HTMLElement | null
      if (target?.closest('[role="dialog"]')) return
      event.stopPropagation()
      closeDiffDrawer()
    }
    window.addEventListener('keydown', onKeyDown, { capture: true })
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true })
  }, [drawerOpen])
}

const useStageViewFocus = (
  nodeId: string | null,
  terminalWrapRef: React.RefObject<HTMLDivElement | null>,
  chatWrapRef: React.RefObject<HTMLDivElement | null>
) => {
  const nodeIdRef = useRef(nodeId)
  nodeIdRef.current = nodeId
  const cancelRef = useRef<(() => void) | null>(null)

  const focusView = useCallback(
    (targetView: NodeViewKind) => {
      cancelRef.current?.()
      const expectedNodeId = nodeIdRef.current
      if (!expectedNodeId) return
      cancelRef.current = scheduleViewFocus({
        isCurrent: () =>
          nodeIdRef.current === expectedNodeId &&
          !document.querySelector('[role="dialog"][data-state="open"]'),
        getRoot: () => (targetView === 'terminal' ? terminalWrapRef.current : chatWrapRef.current),
        syncTerminal:
          targetView === 'terminal'
            ? () => void api.setActiveTerminal(expectedNodeId).catch(() => undefined)
            : undefined,
      })
    },
    [chatWrapRef, terminalWrapRef]
  )

  useEffect(() => {
    const unsubscribe = onNodeViewFocusRequest(focusView)
    return () => {
      unsubscribe()
      cancelRef.current?.()
      cancelRef.current = null
    }
  }, [focusView])

  return focusView
}

const useSessionIssueActions = (node: AgentNode | null, onError: (err: unknown) => void) => {
  const [busy, setBusy] = useState(false)
  const run = useCallback(
    (action: () => Promise<unknown>) => {
      setBusy(true)
      void action()
        .catch(onError)
        .finally(() => setBusy(false))
    },
    [onError]
  )
  if (!node) return { busy, retry: () => undefined, freshStart: () => undefined }
  return {
    busy,
    retry: () => run(() => api.startNode(node.task_id, node.id)),
    freshStart: () => run(() => api.setNodeSession(node.task_id, node.id, null, true)),
  }
}

interface StageBannersProps {
  node: AgentNode
  handoff: NodeHandoffState | undefined
  interaction: NodeInteractionState | undefined
  showInteraction: boolean
  starting: boolean
  retryingHandoff: boolean
  onShowHandoffDetail: (nodeId: string) => void
  onRetryHandoff: (node: AgentNode) => void
  onError: (err: unknown) => void
}

const StageBanners = ({
  node,
  handoff,
  interaction,
  showInteraction,
  starting,
  retryingHandoff,
  onShowHandoffDetail,
  onRetryHandoff,
  onError,
}: StageBannersProps) => {
  const sessionIssue = useSessionIssueActions(node, onError)
  return (
    <>
      {handoff && (
        <HandoffBanner
          handoff={handoff}
          retrying={retryingHandoff}
          onShowDetail={() => onShowHandoffDetail(node.id)}
          onRetry={() => onRetryHandoff(node)}
        />
      )}
      {interaction && showInteraction && (
        <InteractionBanner
          interaction={interaction}
          onDismiss={() => void api.dismissInteraction(node.id).catch(onError)}
        />
      )}
      {node.session_issue && (
        <SessionIssueBanner
          node={node}
          busy={sessionIssue.busy || starting}
          onRetry={sessionIssue.retry}
          onFreshStart={sessionIssue.freshStart}
        />
      )}
    </>
  )
}

interface WorkspaceStageProps {
  node: AgentNode | null
  nodes: AgentNode[]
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
  onSelectNode: (nodeId: string) => void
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
  nodes,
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
  onSelectNode,
  onShowHandoffDetail,
  onRetryHandoff,
  onError,
  onNewProject,
  onNewTask,
  onRecruitRoot,
  onTerminalData,
  onNodeLifecycle,
}: WorkspaceStageProps) {
  const nodeId = node?.id ?? null
  const { view, setView } = useNodeView()
  const diff = useDiffStore(nodeId)
  const terminalWrapRef = useRef<HTMLDivElement | null>(null)
  const chatWrapRef = useRef<HTMLDivElement | null>(null)
  const chatActive = Boolean(node) && view === 'chat'
  const preset = useMemo(
    () => (node ? presets.find((p) => p.id === node.preset_id) : undefined),
    [node, presets]
  )
  useDiffDrawerLifecycle(nodeId, node?.status, diff.open)
  const focusView = useStageViewFocus(nodeId, terminalWrapRef, chatWrapRef)

  const openTerminalView = useCallback(() => {
    if (!nodeId) return
    void setView('terminal').catch(() => undefined)
    focusView('terminal')
  }, [nodeId, setView, focusView])

  const showInteractionBanner = shouldShowInteractionBanner(chatActive, interaction, handoff)
  const recovering = node ? isNodeRecovering(recoveryStatus, node.id) : false

  return (
    <main className="relative flex min-w-0 flex-1 flex-col bg-terminal">
      {node && (
        <StageBanners
          node={node}
          handoff={handoff}
          interaction={interaction}
          showInteraction={showInteractionBanner}
          starting={starting}
          retryingHandoff={retryingHandoff}
          onShowHandoffDetail={onShowHandoffDetail}
          onRetryHandoff={onRetryHandoff}
          onError={onError}
        />
      )}
      <div className="flex min-h-0 min-w-0 flex-1">
        <div className="relative min-h-0 min-w-0 flex-1">
          {node ? (
            <>
              <div
                ref={terminalWrapRef}
                className={cn('absolute inset-0', chatActive && 'invisible pointer-events-none')}
                aria-hidden={chatActive}
              >
                <Suspense fallback={<div className="h-full w-full bg-terminal" />}>
                  <TerminalView
                    node={node}
                    visible={!chatActive}
                    presets={presets}
                    projectRootDir={projectRootDir}
                    recoveryStatus={recoveryStatus}
                    kernelBootId={kernelBootId}
                    onTerminalData={onTerminalData}
                    onNodeLifecycle={onNodeLifecycle}
                  />
                </Suspense>
              </div>
              {chatActive && (
                <div ref={chatWrapRef} className="absolute inset-0 z-10">
                  <Suspense fallback={<div className="h-full w-full bg-panel" />}>
                    <ChatView
                      node={node}
                      nodes={nodes}
                      preset={preset}
                      interaction={interaction}
                      projectRootDir={projectRootDir}
                      starting={starting}
                      onStartNode={onStartNode}
                      onOpenTerminal={openTerminalView}
                      onSelectNode={onSelectNode}
                    />
                  </Suspense>
                </div>
              )}
              {!chatActive && (
                <TerminalInactiveLayer
                  node={node}
                  recovering={recovering}
                  starting={starting}
                  onStart={onStartNode}
                />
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
        {node && diff.open && (
          <Suspense fallback={<div className="w-[360px] shrink-0 border-l border-line bg-app" />}>
            <DiffDrawer node={node} interaction={interaction} onClose={closeDiffDrawer} />
          </Suspense>
        )}
      </div>
    </main>
  )
})
