import { Ban, GitBranch, History, Keyboard, RotateCw, Undo2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Button, ConfirmDialog, cn, IconButton } from '@/ui'
import type {
  HandoffReturnResult,
  HandoffReturnTarget,
} from '../../../../shared/session-history.ts'
import type { AgentNode, CommandPreset } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import {
  formatHandoffReturnError,
  handoffReturnReasonText,
  presetLabel,
  type ReturnAvailability,
  sessionLabel,
} from '../../session-history-view.ts'
import { CliIcon } from '../icons.tsx'

export interface HandoffReturnRequest {
  node: Pick<AgentNode, 'id' | 'task_id' | 'name'>
  /** The handoff destination the user saw; the kernel rejects stale or repeated clicks. */
  segmentId: string
  target: HandoffReturnTarget
}

const CONSEQUENCES = [
  { Icon: History, tone: 'text-success', text: '保留之后的会话历史和工作区文件' },
  { Icon: GitBranch, tone: 'text-muted', text: '不会还原代码或分支检出（checkout）' },
  { Icon: Keyboard, tone: 'text-warning', text: '请先发送或清空未发送的输入' },
] as const

export const HandoffReturnConfirm = ({
  request,
  presets,
  onClose,
  onReturned,
  onSettled,
}: {
  request: HandoffReturnRequest
  presets: CommandPreset[]
  onClose: () => void
  onReturned: (result: HandoffReturnResult) => void
  onSettled: () => void
}) => {
  const inFlight = useRef<Promise<void> | null>(null)
  const { node, segmentId, target } = request
  // The confirmation stacks over the panel or history dialog, where Modal skips focus restore.
  const [trigger] = useState(() =>
    document.activeElement instanceof HTMLElement ? document.activeElement : null
  )
  useEffect(
    () => () => {
      requestAnimationFrame(() => {
        if (trigger?.isConnected) trigger.focus({ preventScroll: true })
      })
    },
    [trigger]
  )

  // Repeated confirms share one request, so the dialog can never close before it settles.
  const confirm = () => {
    inFlight.current ??= api
      .returnHandoff({ task_id: node.task_id, target: node.id, segment_id: segmentId })
      .then(onReturned, (error: unknown) => {
        throw new Error(formatHandoffReturnError(error))
      })
      .finally(() => {
        inFlight.current = null
        onSettled()
      })
    return inFlight.current
  }

  return (
    <ConfirmDialog
      title="返回接力前的会话？"
      description={`${node.name} 会停止当前会话，切换回接力前的原生会话。`}
      confirmLabel="返回"
      cancelLabel="取消"
      danger={false}
      onClose={onClose}
      onConfirm={confirm}
    >
      <div className="space-y-3" data-handoff-return-confirm="">
        <div className="flex min-w-0 items-center gap-2.5 rounded-[var(--as-radius-md)] border border-line bg-fill-1/60 px-3.5 py-2.5 text-[13px]">
          <CliIcon presetId={target.preset_id} presets={presets} size={18} />
          <div className="min-w-0">
            <div className="truncate text-ink">
              {presetLabel(presets, target.preset_id)}
              <span className="text-faint"> · </span>
              <span className="font-mono">{sessionLabel(target.session_id)}</span>
            </div>
            <div className="truncate font-mono text-[11.5px] text-muted" title={target.cwd}>
              {target.cwd}
            </div>
          </div>
        </div>
        <ul className="space-y-1.5 text-[13px] text-ink">
          {CONSEQUENCES.map(({ Icon, tone, text }) => (
            <li key={text} className="flex items-center gap-2">
              <Icon size={14} className={cn('shrink-0', tone)} aria-hidden="true" />
              {text}
            </li>
          ))}
        </ul>
      </div>
    </ConfirmDialog>
  )
}

/** The return CTA when available, otherwise the localized reason it is blocked. */
export const HandoffReturnAction = ({
  availability,
  busy,
  onReturn,
  onRecheck,
}: {
  availability: ReturnAvailability | null
  busy: boolean
  onReturn: (target: HandoffReturnTarget) => void
  onRecheck?: () => void
}) => {
  if (!availability) return null
  if (availability.kind === 'available') {
    return (
      <Button
        variant="secondary"
        size="sm"
        className="h-7 px-2.5 text-[12px]"
        data-handoff-return="available"
        disabled={busy}
        onClick={() => onReturn(availability.target)}
      >
        <Undo2 />
        返回接力前的会话
      </Button>
    )
  }
  return (
    <span
      className="flex min-w-0 items-center gap-1.5 text-[12px] text-muted"
      data-handoff-return={availability.reason ?? 'blocked'}
    >
      <Ban size={12} className="shrink-0" aria-hidden="true" />
      <span className="min-w-0">{handoffReturnReasonText(availability.reason)}</span>
      {onRecheck && (
        <IconButton size="xs" tooltip="重新检查" onClick={onRecheck}>
          <RotateCw />
        </IconButton>
      )}
    </span>
  )
}
