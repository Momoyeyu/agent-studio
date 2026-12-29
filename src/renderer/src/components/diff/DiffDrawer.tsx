import { ExternalLink, GitBranch, GitPullRequest, RefreshCw, Send, X } from 'lucide-react'
import { useEffect, useId, useMemo, useState } from 'react'
import { Button, ConfirmDialog, EmptyState, IconButton, useToast } from '@/ui'
import type { DiffCommentDraft, NodeDiffSummary } from '../../../../shared/diff-types.ts'
import type { AgentNode, NodeInteractionState } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { useWorkspaceDrawerFocus } from '../../hooks/useWorkspaceDrawers.ts'
import {
  DELIVERY_REQUEST_FAILED,
  describeDeliveryFailure,
  describeQueuedDelivery,
} from '../../message-delivery.ts'
import {
  addDiffComment,
  loadDiffFile,
  refreshDiffSummary,
  removeDiffComment,
  selectDiffFile,
  sendDiffMessage,
  setDiffMode,
  updateDiffComment,
  useDiffStore,
} from '../../store-diff.ts'
import { isNodeLiveStatus } from '../../store-events.ts'
import { DiffFileList } from './DiffFileList.tsx'
import { DiffPatchView } from './DiffPatchView.tsx'
import { DiffScopeControls } from './DiffScopeControls.tsx'
import {
  buildCommitOrPrInstruction,
  buildReviewCommentsMessage,
  DIFF_MESSAGE_SOFT_LIMIT,
  isMessageNearLimit,
  measureMessageBytes,
} from './diff-comments.ts'

const DiffDrawerHeader = ({
  summary,
  loading,
  onRefresh,
  onClose,
}: {
  summary: NodeDiffSummary | null
  loading: boolean
  onRefresh: () => void
  onClose: () => void
}) => (
  <div className="flex items-center justify-between gap-3 border-b border-line bg-panel px-4 py-2.5">
    <div className="flex min-w-0 items-center gap-2.5">
      <span className="text-[13.5px] font-semibold text-ink">代码变更</span>
      {summary?.branch && (
        <span className="flex min-w-0 items-center gap-1 rounded-full border border-line bg-fill-1 px-2 py-0.5 font-mono text-[11px] text-muted select-text">
          <GitBranch size={11} aria-hidden="true" />
          <span className="truncate">{summary.branch}</span>
        </span>
      )}
      {summary && (
        <span className="shrink-0 font-mono text-[11.5px]">
          <span className="text-success">+{summary.total_added}</span>{' '}
          <span className="text-danger">-{summary.total_deleted}</span>
        </span>
      )}
    </div>
    <div className="flex shrink-0 items-center gap-1.5">
      {summary?.pr_url && (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => void api.openExternal(summary.pr_url ?? '').catch(() => undefined)}
        >
          <ExternalLink />
          打开 PR ↗
        </Button>
      )}
      <IconButton
        size="sm"
        tooltip="刷新 Diff"
        aria-label="刷新 Diff"
        disabled={loading}
        onClick={onRefresh}
      >
        <RefreshCw className={loading ? 'motion-safe:animate-spin' : undefined} />
      </IconButton>
      <IconButton size="sm" tooltip="关闭（Esc）" aria-label="关闭" onClick={onClose}>
        <X />
      </IconButton>
    </div>
  </div>
)

const DiffDrawerBody = ({
  node,
  diff,
  isLive,
  commentCountByPath,
  fileListId,
  filesVisible,
}: {
  node: AgentNode
  diff: ReturnType<typeof useDiffStore>
  isLive: boolean
  commentCountByPath: Map<string, number>
  fileListId: string
  filesVisible: boolean
}) => {
  const { summary } = diff
  if (!summary && diff.loadingSummary) {
    return (
      <div className="flex h-full items-center justify-center text-[13px] text-faint">
        正在读取工作区改动…
      </div>
    )
  }
  if (!summary) return <EmptyState size="sm" title="暂无 Diff 数据" />
  if (!summary.is_git_repo) {
    return (
      <EmptyState
        size="sm"
        title="当前目录不是 Git 仓库"
        description="仅在 Git 工作区中提供代码变更审阅。"
      />
    )
  }
  if (summary.files.length === 0) {
    return <EmptyState size="sm" title="当前没有未合并的改动" />
  }
  return (
    <div className="flex h-full min-h-0 @max-[640px]/review:flex-col">
      <div
        id={fileListId}
        hidden={!filesVisible}
        className="w-[min(250px,38%)] shrink-0 border-r border-line bg-panel/60 @max-[640px]/review:h-[min(32%,156px)] @max-[640px]/review:w-full @max-[640px]/review:border-r-0 @max-[640px]/review:border-b"
      >
        <DiffFileList
          files={summary.files}
          selectedPath={diff.selectedPath}
          commentCountByPath={commentCountByPath}
          onSelect={(path) => selectDiffFile(node.id, path)}
        />
      </div>
      <div className="min-h-0 min-w-0 flex-1">
        <DiffPatchView
          key={`${diff.mode}:${diff.selectedPath ?? ''}`}
          patch={diff.selectedPatch}
          loading={diff.selectedLoading}
          error={diff.selectedError}
          comments={diff.comments.filter((c) => c.path === diff.selectedPath)}
          readOnly={!isLive}
          onAddComment={(draft) => addDiffComment(node.id, draft)}
          onUpdateComment={(id, patch) => updateDiffComment(node.id, id, patch)}
          onRemoveComment={(id) => removeDiffComment(node.id, id)}
          onRetry={() => {
            if (diff.selectedPath) void loadDiffFile(node.id, diff.selectedPath, diff.mode)
          }}
        />
      </div>
    </div>
  )
}

const DiffDrawerFooter = ({
  node,
  parent,
  isLive,
  sending,
  commentCount,
  overLimit,
  reviewBytes,
  onSendComments,
  onRequestPr,
}: {
  node: AgentNode
  parent: AgentNode | null
  isLive: boolean
  sending: boolean
  commentCount: number
  overLimit: boolean
  reviewBytes: number
  onSendComments: (target: AgentNode, clearAfter: boolean) => void
  onRequestPr: () => void
}) => (
  <div className="space-y-2 border-t border-line bg-panel px-4 py-3">
    {commentCount > 0 && isMessageNearLimit(reviewBytes) && (
      <div className="text-[11.5px] text-warning select-text">
        批注总长度约 {Math.round(reviewBytes / 1024)} KB，接近 32KB 上限，建议分批发送。
      </div>
    )}
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          size="sm"
          disabled={!isLive || sending || commentCount === 0 || overLimit}
          loading={sending}
          title={!isLive ? '节点已退出，仅可只读浏览 Diff' : undefined}
          onClick={() => onSendComments(node, true)}
        >
          <Send />
          发送 {commentCount} 条批注给 @{node.name}
        </Button>
        {parent && (
          <Button
            size="sm"
            variant="secondary"
            disabled={!isLive || sending || commentCount === 0 || overLimit}
            onClick={() => onSendComments(parent, false)}
          >
            发给上级 @{parent.name} 汇总
          </Button>
        )}
      </div>
      <Button size="sm" variant="ghost" disabled={!isLive || sending} onClick={onRequestPr}>
        <GitPullRequest />
        交给节点提交 / 发起 PR
      </Button>
    </div>
  </div>
)

interface DiffDrawerProps {
  node: AgentNode
  nodes: AgentNode[]
  interaction: NodeInteractionState | undefined
  compact?: boolean
  onTop?: boolean
  onClose: () => void
}

const useSelectedDiffFile = (
  nodeId: string,
  {
    mode,
    selectedPath,
    selectedPatch,
    selectedLoading,
    selectedError,
    loadingSummary,
  }: ReturnType<typeof useDiffStore>
) => {
  useEffect(() => {
    if (selectedPath && !loadingSummary && !selectedPatch && !selectedLoading && !selectedError) {
      void loadDiffFile(nodeId, selectedPath, mode)
    }
  }, [loadingSummary, mode, nodeId, selectedError, selectedLoading, selectedPatch, selectedPath])
}

const useDiffSend = (node: AgentNode, isLive: boolean) => {
  const toast = useToast()
  return async (target: AgentNode, body: string, sentComments?: DiffCommentDraft[]) => {
    if (!isLive || !isNodeLiveStatus(target) || target.task_id !== node.task_id) return
    try {
      const send = await sendDiffMessage(node.id, target, body, sentComments)
      if (!send) return
      const { result } = send
      if (result?.delivery === 'delivered') toast.success(`已发送给 ${target.name}`)
      else if (result?.delivery === 'queued') toast.info(describeQueuedDelivery(result))
      else toast.error(describeDeliveryFailure(result))
    } catch {
      toast.error(DELIVERY_REQUEST_FAILED)
    }
  }
}

export const DiffDrawer = ({
  node,
  nodes,
  interaction,
  compact = false,
  onTop = false,
  onClose,
}: DiffDrawerProps) => {
  const diff = useDiffStore(node.id)
  const [confirmPrOpen, setConfirmPrOpen] = useState(false)
  const [filesCollapsed, setFilesCollapsed] = useState(false)
  const fileListId = useId()
  const filesVisible = !compact || !filesCollapsed
  const panelRef = useWorkspaceDrawerFocus(onTop)
  const isLive = isNodeLiveStatus(node)
  const sendTo = useDiffSend(node, isLive)
  const parent = nodes.find(
    (candidate) =>
      candidate.id === node.parent_id &&
      candidate.task_id === node.task_id &&
      isNodeLiveStatus(candidate)
  )
  const { summary, comments } = diff
  useSelectedDiffFile(node.id, diff)
  const commentCountByPath = useMemo(() => {
    const map = new Map<string, number>()
    for (const c of comments) map.set(c.path, (map.get(c.path) ?? 0) + 1)
    return map
  }, [comments])

  const hasStale = comments.some((c) => c.stale)
  const reviewMessage = useMemo(() => buildReviewCommentsMessage(comments), [comments])
  const reviewBytes = measureMessageBytes(reviewMessage)
  const overLimit = reviewBytes > DIFF_MESSAGE_SOFT_LIMIT * 2

  return (
    <aside
      ref={panelRef}
      tabIndex={-1}
      aria-label="代码变更审阅"
      className="@container/review flex h-full min-w-0 flex-col border-l border-line bg-app outline-none"
    >
      <DiffDrawerHeader
        summary={summary}
        loading={diff.loadingSummary}
        onRefresh={() => void refreshDiffSummary(node.id, diff.mode, true)}
        onClose={onClose}
      />
      <DiffScopeControls
        mode={diff.mode}
        summary={summary}
        onModeChange={(mode) => setDiffMode(node.id, mode)}
        files={
          compact
            ? {
                id: fileListId,
                visible: filesVisible,
                onToggle: () => setFilesCollapsed((collapsed) => !collapsed),
              }
            : undefined
        }
      />
      {(diff.summaryError || hasStale || interaction) && (
        <div className="space-y-1 border-b border-line bg-warning/5 px-4 py-1.5 text-[12px] text-warning select-text">
          {diff.summaryError && <div>{diff.summaryError}</div>}
          {hasStale && <div>代码已更新，请核对批注行号</div>}
          {interaction && <div>该节点正在等待终端确认，发送的消息可能会在确认后才会被处理。</div>}
        </div>
      )}
      <div className="min-h-0 flex-1">
        <DiffDrawerBody
          node={node}
          diff={diff}
          isLive={isLive}
          commentCountByPath={commentCountByPath}
          fileListId={fileListId}
          filesVisible={filesVisible}
        />
      </div>
      <DiffDrawerFooter
        node={node}
        parent={parent ?? null}
        isLive={isLive}
        sending={diff.sending}
        commentCount={comments.length}
        overLimit={overLimit}
        reviewBytes={reviewBytes}
        onSendComments={(target, clearAfter) => {
          if (comments.length === 0 || overLimit) return
          void sendTo(target, reviewMessage, clearAfter ? comments : undefined)
        }}
        onRequestPr={() => setConfirmPrOpen(true)}
      />
      {confirmPrOpen && (
        <ConfirmDialog
          title="交给节点提交并发起 PR？"
          description={`将向 @${node.name} 发送指令，请它检查当前改动、提交并推送/创建 PR（已包含「不要强推（--force）」约束）。`}
          confirmLabel="发送指令"
          cancelLabel="取消"
          danger={false}
          onClose={() => setConfirmPrOpen(false)}
          onConfirm={() => sendTo(node, buildCommitOrPrInstruction(summary?.branch))}
        />
      )}
    </aside>
  )
}
