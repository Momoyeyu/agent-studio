import { AlertCircle, ChevronDown, ChevronUp, Copy, RotateCw, Settings2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Button, IconButton, useToast } from '@/ui'
import type { SkillStatus } from '../../../shared/types.ts'
import { api } from '../api.ts'
import {
  collectSkillSyncFailures,
  formatSettingsError,
  hasSkillSyncFailure,
  isSkillSyncHealthy,
  SKILL_INSTALL_COMMAND,
  shortenHomePath,
} from './settings/settings-sections.ts'

export interface SkillSyncBannerProps {
  status: SkillStatus | null
  onStatusChange: (status: SkillStatus) => void
  onOpenSettings: () => void
}

export const SkillSyncBanner = ({
  status,
  onStatusChange,
  onOpenSettings,
}: SkillSyncBannerProps) => {
  const toast = useToast()
  const [expanded, setExpanded] = useState(false)
  const [retrying, setRetrying] = useState(false)

  const visible = hasSkillSyncFailure(status)

  useEffect(() => {
    if (!visible) setExpanded(false)
  }, [visible])

  if (!status || !visible) return null

  const failures = collectSkillSyncFailures(status)
  const first = failures[0]
  const firstSummary = first
    ? `${shortenHomePath(first.path)}：${first.error}`
    : '部分全局目录尚未同步到最新版本'

  const retrySync = async () => {
    if (retrying) return
    setRetrying(true)
    try {
      const next = await api.installSkill()
      onStatusChange(next)
      if (isSkillSyncHealthy(next)) {
        toast.success('Skill 与 CLI 已同步到最新版本')
      } else {
        toast.error('自动安装仍未完成，请查看失败原因或手动执行 studio skill install')
      }
    } catch (err) {
      toast.error(formatSettingsError(err))
    } finally {
      setRetrying(false)
    }
  }

  const copyInstallCommand = async () => {
    try {
      await navigator.clipboard.writeText(SKILL_INSTALL_COMMAND)
      toast.success(`已复制安装命令：${SKILL_INSTALL_COMMAND}`)
    } catch (err) {
      toast.error(formatSettingsError(err))
    }
  }

  return (
    <div
      role="alert"
      data-testid="skill-sync-banner"
      className="shrink-0 border-b border-line bg-danger-soft/80 px-4 py-2 text-[12.5px] text-ink"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <AlertCircle size={14} className="shrink-0 text-danger" />
          <span className="shrink-0 font-medium text-ink">
            Agent Studio Skill / CLI 自动更新未完成
          </span>
          <span className="min-w-0 truncate text-muted" title={firstSummary}>
            {firstSummary}
            {failures.length > 1 ? `（共 ${failures.length} 处失败）` : ''}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {failures.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-[12px]"
              aria-expanded={expanded}
              data-testid="skill-sync-details-toggle"
              onClick={() => setExpanded((prev) => !prev)}
            >
              {expanded ? <ChevronUp /> : <ChevronDown />}
              {expanded ? '收起' : `查看全部（${failures.length}）`}
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-[12px]"
            data-testid="skill-sync-copy-command"
            onClick={() => void copyInstallCommand()}
          >
            <Copy />
            复制安装命令
          </Button>
          <Button
            variant="secondary"
            size="sm"
            className="h-7 px-2.5 text-[12px]"
            loading={retrying}
            data-testid="skill-sync-retry"
            onClick={() => void retrySync()}
          >
            <RotateCw />
            重试
          </Button>
          <IconButton
            size="xs"
            tooltip="在设置中查看"
            aria-label="在设置中查看 Skill 同步状态"
            onClick={onOpenSettings}
          >
            <Settings2 />
          </IconButton>
        </div>
      </div>
      {expanded && failures.length > 0 && (
        <ul
          data-testid="skill-sync-details-list"
          className="as-scroll mt-2 max-h-36 space-y-1.5 overflow-y-auto rounded-[var(--as-radius-sm)] border border-line bg-panel/80 px-3 py-2 text-[12px]"
        >
          {failures.map((item) => (
            <li key={`${item.path}:${item.error}`} className="space-y-0.5">
              <code className="block truncate font-mono text-ink/90" title={item.path}>
                {shortenHomePath(item.path)}
              </code>
              <p className="text-muted">{item.error}</p>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
