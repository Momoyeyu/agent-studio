import { useEffect, useId, useState } from 'react'
import { Field, Input, Switch } from '@/ui'
import type { ProjectGitInfo } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { canOfferWorktree } from '../worktree-ui.ts'

export const useProjectGitInfo = (projectId: string | null): ProjectGitInfo | null => {
  const [gitInfo, setGitInfo] = useState<ProjectGitInfo | null>(null)
  useEffect(() => {
    if (!projectId) return
    let cancelled = false
    api
      .getProjectGitInfo(projectId)
      .then((info) => {
        if (!cancelled) setGitInfo(info)
      })
      .catch(() => {
        if (!cancelled) setGitInfo(null)
      })
    return () => {
      cancelled = true
    }
  }, [projectId])
  return gitInfo
}

export const RecruitWorktreeSection = ({
  gitInfo,
  enabled,
  baseRef,
  onEnabledChange,
  onBaseRefChange,
}: {
  gitInfo: ProjectGitInfo | null
  enabled: boolean
  baseRef: string
  onEnabledChange: (enabled: boolean) => void
  onBaseRefChange: (baseRef: string) => void
}) => {
  const baseRefId = useId()
  if (!canOfferWorktree(gitInfo)) return null

  return (
    <div className="space-y-3 rounded-[var(--as-radius-md)] border border-line bg-elevated/60 p-3.5">
      <Switch
        label="在独立 Git Worktree 中工作"
        checked={enabled}
        onCheckedChange={onEnabledChange}
      />
      {enabled && (
        <>
          <Field label="Base ref（可选）" htmlFor={baseRefId}>
            <Input
              id={baseRefId}
              placeholder="默认当前 HEAD"
              value={baseRef}
              onChange={(e) => onBaseRefChange(e.target.value)}
            />
          </Field>
          <p className="text-[12px] leading-relaxed text-muted">
            基于 {baseRef.trim() || gitInfo?.current_branch || 'HEAD'}{' '}
            创建独立分支与工作目录，不包含主目录未提交的修改。
          </p>
        </>
      )}
    </div>
  )
}
