import { History, Loader2, RotateCw } from 'lucide-react'
import { useState } from 'react'
import { Button, EmptyState, ErrorAlert, IconButton, Modal } from '@/ui'
import type { AgentNode, CommandPreset } from '../../../../shared/types.ts'
import { useSessionHistory } from '../../hooks/useSessionHistory.ts'
import { matchReturnEligibility } from '../../session-history-view.ts'
import type { HandoffReturnRequest } from './HandoffReturnConfirm.tsx'
import { SessionHistoryEntryRow } from './SessionHistoryEntry.tsx'

export interface SessionHistoryDialogProps {
  node: AgentNode
  presets: CommandPreset[]
  /** Changes after each return attempt settles. */
  refreshKey: unknown
  returnBusy: boolean
  onClose: () => void
  onRequestReturn: (request: HandoffReturnRequest) => void
}

export const SessionHistoryDialog = ({
  node,
  presets,
  refreshKey,
  returnBusy,
  onClose,
  onRequestReturn,
}: SessionHistoryDialogProps) => {
  const [recheck, setRecheck] = useState(0)
  // A new session (handoff, /clear, return) or a settled return attempt re-reads the first page.
  const history = useSessionHistory(
    node.task_id,
    node.id,
    `${node.session_id ?? ''}|${String(refreshKey)}|${recheck}`
  )
  const refresh = () => setRecheck((value) => value + 1)
  const { entries, loading, error } = history

  return (
    <Modal
      open
      onOpenChange={(open) => !open && onClose()}
      title={`会话历史 · ${node.name}`}
      width="max-w-[640px]"
      footer={
        <>
          <IconButton
            size="sm"
            tooltip="刷新"
            className="mr-auto"
            disabled={loading}
            onClick={refresh}
          >
            <RotateCw className={loading ? 'motion-safe:animate-spin' : undefined} />
          </IconButton>
          <Button variant="secondary" onClick={onClose}>
            关闭
          </Button>
        </>
      }
    >
      {entries.length === 0 && loading && (
        <div className="grid place-items-center py-10">
          <Loader2 size={18} className="animate-spin text-muted" aria-label="正在加载会话历史" />
        </div>
      )}
      {entries.length === 0 && !loading && !error && (
        <EmptyState
          size="sm"
          icon={<History size={22} className="text-faint" />}
          title="暂无会话历史"
        />
      )}
      {entries.length > 0 && (
        <ol className="divide-y divide-line/60" aria-label="会话历史" data-session-history="">
          {entries.map((entry, index) => (
            <SessionHistoryEntryRow
              key={entry.segment_id}
              entry={entry}
              latest={index === 0}
              taskId={node.task_id}
              nodeId={node.id}
              presets={presets}
              availability={
                index === 0 ? matchReturnEligibility(entry.segment_id, history.eligibility) : null
              }
              returnBusy={returnBusy}
              onReturn={(target) => onRequestReturn({ node, segmentId: entry.segment_id, target })}
              onRecheck={refresh}
            />
          ))}
        </ol>
      )}
      <ErrorAlert message={error} className="mt-3" />
      {history.nextBeforeSeq !== null && entries.length > 0 && (
        <div className="flex justify-center pt-3">
          <Button
            variant="secondary"
            size="sm"
            loading={history.loadingMore}
            onClick={history.loadMore}
          >
            加载更多
          </Button>
        </div>
      )}
    </Modal>
  )
}
