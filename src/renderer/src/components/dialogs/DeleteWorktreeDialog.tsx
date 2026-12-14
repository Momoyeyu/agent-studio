import { AlertTriangle, GitBranch } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Button, cn, ErrorAlert, formatErrorMessage, Modal, Switch } from '@/ui'
import type { AgentNode, ManagedWorktreeInfo } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { formatWorktreeRisk, hasAnyWorktreeRisk, isWorktreeRisky } from '../worktree-ui.ts'

const WorktreeStatusList = ({
  worktrees,
  inspectFailed,
}: {
  worktrees: ManagedWorktreeInfo[] | null
  inspectFailed: boolean
}) => {
  if (inspectFailed) {
    return (
      <div className="flex items-start gap-2 rounded-[var(--as-radius-md)] border border-danger/35 bg-danger-soft p-3 text-[12.5px] text-danger">
        <AlertTriangle size={15} strokeWidth={1.75} className="mt-0.5 shrink-0" />
        <span>无法检查 Worktree 状态。强制删除可能丢失未提交修改或未合并提交。</span>
      </div>
    )
  }
  if (!worktrees || worktrees.length === 0) return null
  const risky = hasAnyWorktreeRisk(worktrees, false)

  return (
    <div
      className={cn(
        'space-y-2.5 rounded-[var(--as-radius-md)] border p-3',
        risky ? 'border-danger/35 bg-danger-soft' : 'border-line bg-elevated/60'
      )}
    >
      {!risky && <p className="text-[12px] text-muted">以下独立 Worktree 均无未提交修改：</p>}
      {worktrees.map((wt) => {
        const wtRisky = isWorktreeRisky(wt)
        return (
          <div key={wt.node_id} className="space-y-1 text-[12px]">
            <div className="flex items-center gap-1.5 font-medium text-ink">
              <span className="truncate">{wt.name}</span>
              {wt.branch && (
                <span className="inline-flex min-w-0 items-center gap-1 font-mono text-[11px] text-muted">
                  <GitBranch size={11} strokeWidth={1.75} className="shrink-0" />
                  <span className="truncate">{wt.branch}</span>
                </span>
              )}
            </div>
            <p className="font-mono text-[11.5px] break-all text-muted select-text">{wt.path}</p>
            {wtRisky && (
              <ul
                className={cn(
                  'list-disc space-y-0.5 pl-4',
                  wt.risks.length > 0 ? 'text-danger' : 'text-muted'
                )}
              >
                {wt.risks.length > 0 ? (
                  wt.risks.map((risk) => (
                    <li key={risk.code} title={risk.summary} className="select-text">
                      {formatWorktreeRisk(risk)}
                    </li>
                  ))
                ) : (
                  <li>工作区存在需确认的状态</li>
                )}
              </ul>
            )}
          </div>
        )
      })}
    </div>
  )
}

export const DeleteWorktreeDialog = ({
  title,
  description,
  taskId,
  managedNodes,
  onClose,
  onConfirm,
}: {
  title: string
  description: string
  taskId: string
  managedNodes: readonly Pick<AgentNode, 'id'>[]
  onClose: () => void
  onConfirm: (cleanupWorktrees: boolean) => Promise<void>
}) => {
  const nodeIdsKey = managedNodes.map((node) => node.id).join(',')
  const [worktrees, setWorktrees] = useState<ManagedWorktreeInfo[] | null>(null)
  const [inspectFailed, setInspectFailed] = useState(false)
  const [cleanup, setCleanup] = useState(false)
  const [forceArmed, setForceArmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    api
      .inspectWorktrees(taskId, nodeIdsKey ? nodeIdsKey.split(',') : undefined)
      .then((result) => {
        if (!cancelled) setWorktrees(result.worktrees)
      })
      .catch(() => {
        if (!cancelled) setInspectFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [taskId, nodeIdsKey])

  const loading = worktrees === null && !inspectFailed
  const risky = hasAnyWorktreeRisk(worktrees, inspectFailed)

  const confirm = async (cleanupWorktrees: boolean) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await onConfirm(cleanupWorktrees)
      onClose()
    } catch (err) {
      setError(formatErrorMessage(err))
      setBusy(false)
    }
  }

  const handleForceDelete = () => {
    if (!forceArmed) {
      setCleanup(true)
      setForceArmed(true)
      return
    }
    void confirm(true)
  }

  const footer = risky ? (
    <>
      <Button variant="secondary" onClick={onClose} disabled={busy}>
        取消
      </Button>
      <Button
        variant="primary"
        onClick={() => void confirm(false)}
        loading={busy && !forceArmed}
        disabled={busy || loading}
      >
        仅移除节点，保留磁盘文件
      </Button>
      <Button variant="danger" onClick={handleForceDelete} disabled={busy || loading}>
        {forceArmed ? '确认强制删除（不可恢复）' : '强制删除 Worktree 与分支'}
      </Button>
    </>
  ) : (
    <>
      <Button variant="secondary" onClick={onClose} disabled={busy}>
        取消
      </Button>
      <Button
        variant={cleanup ? 'danger' : 'primary'}
        onClick={() => void confirm(cleanup)}
        loading={busy}
        disabled={loading}
      >
        {cleanup ? '删除并清理 Worktree' : '仅移除节点，保留磁盘文件'}
      </Button>
    </>
  )

  return (
    <Modal
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose()
      }}
      title={title}
      description={description}
      width="max-w-[560px]"
      footer={footer}
    >
      <div className="space-y-3.5">
        <div className="rounded-[var(--as-radius-md)] border border-line bg-elevated/60 p-3.5">
          <Switch
            label="同时删除独立 Worktree 与分支"
            checked={cleanup}
            disabled={busy}
            onCheckedChange={(checked) => {
              setCleanup(checked)
              setForceArmed(false)
            }}
          />
        </div>
        {loading ? (
          <p className="text-[12.5px] text-muted">正在检查 Worktree 状态…</p>
        ) : (
          <WorktreeStatusList worktrees={worktrees} inspectFailed={inspectFailed} />
        )}
        {forceArmed && (
          <p className="text-[12.5px] font-medium text-danger">
            再次点击「确认强制删除」将永久删除上述 Worktree 目录、未提交修改与本地分支，无法恢复。
          </p>
        )}
        <ErrorAlert message={error} />
      </div>
    </Modal>
  )
}
