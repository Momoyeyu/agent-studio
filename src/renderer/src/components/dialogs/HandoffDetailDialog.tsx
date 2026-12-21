import {
  AlertCircle,
  ArrowLeftRight,
  CheckCircle2,
  Copy,
  FileText,
  Loader2,
  RotateCw,
} from 'lucide-react'
import { useState } from 'react'
import { Badge, Button, cn, Modal, useCopy, useToast } from '@/ui'
import type { NodeHandoffState } from '../../../../shared/types.ts'
import { HANDOFF_STATUS_META } from '../handoff-status.ts'
import { reportLaunchError } from '../PresetInstallHint.tsx'

const HandoffBadgeIcon = ({ handoffStatus }: { handoffStatus: NodeHandoffState['status'] }) => {
  if (handoffStatus === 'delivered') return <CheckCircle2 size={12} />
  if (handoffStatus === 'failed' || handoffStatus === 'waiting_user')
    return <AlertCircle size={12} />
  return <Loader2 size={12} className="animate-spin" />
}

export const HandoffDetailDialog = ({
  nodeName,
  handoff,
  onClose,
  onRetry,
}: {
  nodeName: string
  handoff: NodeHandoffState
  onClose: () => void
  onRetry: () => Promise<void>
}) => {
  const toast = useToast()
  const { copy } = useCopy()
  const [retrying, setRetrying] = useState(false)
  const meta = HANDOFF_STATUS_META[handoff.status]

  const handleRetry = async () => {
    if (retrying) return
    setRetrying(true)
    try {
      await onRetry()
      onClose()
    } catch (err) {
      reportLaunchError(toast, err)
      setRetrying(false)
    }
  }

  return (
    <Modal
      open
      onOpenChange={(v) => !v && onClose()}
      title={`接力交接详情 · ${nodeName}`}
      width="max-w-[600px]"
      footer={
        <>
          <Button variant="secondary" onClick={() => void copy(handoff.prompt, '已复制接力提示词')}>
            <Copy />
            复制提示词
          </Button>
          {(handoff.status === 'failed' || handoff.status === 'waiting_user') && (
            <Button onClick={() => void handleRetry()} loading={retrying}>
              <RotateCw />
              重试发送
            </Button>
          )}
          <Button variant="secondary" onClick={onClose}>
            关闭
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--as-radius-md)] border border-line bg-fill-1/60 px-3.5 py-2.5 text-[13px]">
          <div className="flex min-w-0 items-center gap-2 text-ink">
            <ArrowLeftRight size={14} className="shrink-0 text-muted" />
            <span className="truncate font-medium">
              {handoff.from_label} → {handoff.to_label}
            </span>
          </div>
          <Badge tone={meta.tone} className="gap-1.5 px-2.5 text-[11.5px]">
            <HandoffBadgeIcon handoffStatus={handoff.status} />
            {meta.label}
          </Badge>
        </div>

        {handoff.reason && (
          <p
            className={cn(
              'rounded-[var(--as-radius-sm)] px-3.5 py-2.5 text-[12.5px]',
              handoff.status === 'failed' ? 'bg-danger-soft text-danger' : 'bg-fill-2 text-warning'
            )}
          >
            {handoff.reason}
          </p>
        )}

        <div className="space-y-2 text-[12.5px]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted">前序 Session ID</span>
            <span className="font-mono text-ink">
              {handoff.previous_session_id ?? '尚未捕获（已通过日志/摘要交接）'}
            </span>
          </div>

          {handoff.handoff_file && (
            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1.5 text-muted">
                  <FileText size={13} />
                  工作区交接摘要文件
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-[11.5px]"
                  onClick={() => void copy(handoff.handoff_file ?? '', '已复制摘要路径')}
                >
                  <Copy />
                  复制路径
                </Button>
              </div>
              <div className="rounded-[var(--as-radius-xs)] border border-line bg-fill-1 px-2.5 py-1.5 font-mono text-[11.5px] break-all text-ink/90">
                {handoff.handoff_file}
              </div>
            </div>
          )}

          {handoff.transcript_paths.length > 0 && (
            <div className="space-y-1">
              <span className="text-muted">关联的原生会话记录</span>
              <div className="space-y-1 rounded-[var(--as-radius-xs)] border border-line bg-fill-1 px-2.5 py-1.5 font-mono text-[11.5px] break-all text-muted">
                {handoff.transcript_paths.map((file) => (
                  <div key={file}>{file}</div>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="space-y-1.5">
          <span className="text-[12.5px] text-muted">发送给新会话的接力提示词</span>
          <pre className="max-h-[220px] overflow-auto rounded-[var(--as-radius-sm)] border border-line bg-terminal p-3 font-mono text-[12px] leading-relaxed whitespace-pre-wrap text-ink/90 select-text">
            {handoff.prompt}
          </pre>
        </div>
      </div>
    </Modal>
  )
}
