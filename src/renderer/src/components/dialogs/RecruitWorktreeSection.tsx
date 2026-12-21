import { useEffect, useId, useState } from 'react'
import { Field, Input, Switch } from '@/ui'
import type { ProjectGitInfo } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { canOfferWorktree, resolveRecruitWorktreeInput } from '../worktree-ui.ts'
import { DirectoryField } from './DirectoryField.tsx'

const useDirectoryGitInfo = (cwd: string | null) => {
  const [result, setResult] = useState<{ cwd: string; info: ProjectGitInfo | null } | null>(null)
  useEffect(() => {
    setResult(null)
    if (!cwd) return
    let cancelled = false
    const timer = setTimeout(() => {
      void api
        .getDirGitInfo(cwd)
        .then((info) => {
          if (!cancelled) setResult({ cwd, info })
        })
        .catch(() => {
          if (!cancelled) setResult({ cwd, info: null })
        })
    }, 150)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [cwd])
  return {
    gitInfo: result?.cwd === cwd ? (result?.info ?? null) : null,
    checkingGit: Boolean(cwd && result?.cwd !== cwd),
  }
}

export const useRecruitWorkspace = (defaultDir: string | null) => {
  const [cwdOverride, setCwdOverride] = useState<string | null>(null)
  const [worktreeEnabled, setWorktreeEnabled] = useState(true)
  const [worktreeBase, setWorktreeBase] = useState('')
  const override = cwdOverride?.trim()
  const selectedDir =
    override && defaultDir && !/^(?:[A-Za-z]:[\\/]|[\\/])/.test(override)
      ? `${defaultDir}/${override}`
      : override || defaultDir
  const { gitInfo, checkingGit } = useDirectoryGitInfo(selectedDir)
  return {
    cwdOverride,
    gitInfo,
    checkingGit,
    worktreeEnabled,
    worktreeBase,
    setWorktreeEnabled,
    setWorktreeBase,
    setDirectory: (cwd: string | null) => {
      setCwdOverride(cwd)
      setWorktreeBase('')
    },
    input: resolveRecruitWorktreeInput(
      canOfferWorktree(gitInfo) && worktreeEnabled,
      worktreeBase,
      override ? selectedDir : null
    ),
  }
}

const RecruitWorktreeSection = ({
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
  if (!canOfferWorktree(gitInfo))
    return (
      <p className="text-[12px] text-muted">
        {gitInfo?.is_git_repo
          ? '目标 Git 仓库尚无提交，暂不能创建独立 Worktree。'
          : '当前目录未检测到可创建 Worktree 的 Git 仓库。'}
      </p>
    )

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
              list={`${baseRefId}-branches`}
              onChange={(e) => onBaseRefChange(e.target.value)}
            />
            <datalist id={`${baseRefId}-branches`}>
              {gitInfo?.branches.map((branch) => (
                <option key={branch} value={branch} />
              ))}
            </datalist>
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

export const RecruitWorkspaceFields = ({
  workspace,
  directories,
  defaultDir,
  disabled,
}: {
  workspace: ReturnType<typeof useRecruitWorkspace>
  directories: string[]
  defaultDir: string | null
  disabled: boolean
}) => (
  <>
    <DirectoryField
      directories={directories}
      defaultDir={defaultDir}
      override={workspace.cwdOverride}
      onChange={workspace.setDirectory}
      disabled={disabled}
    />
    {workspace.checkingGit ? (
      <p className="text-[12px] text-muted">正在检测目标目录的 Git 状态…</p>
    ) : (
      <RecruitWorktreeSection
        gitInfo={workspace.gitInfo}
        enabled={workspace.worktreeEnabled}
        baseRef={workspace.worktreeBase}
        onEnabledChange={workspace.setWorktreeEnabled}
        onBaseRefChange={workspace.setWorktreeBase}
      />
    )}
  </>
)
