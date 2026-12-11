import { Check, Copy, RotateCw, Sparkles } from 'lucide-react'
import { useState } from 'react'
import { Button, cn, Switch, useToast } from '@/ui'
import type { SkillStatus } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { SettingGroup } from './SettingGroup.tsx'
import { SettingRow } from './SettingRow.tsx'
import {
  collectSkillSyncFailures,
  formatSettingsError,
  formatSkillHashLabel,
  hasSkillSyncFailure,
  isSkillSyncHealthy,
  SKILL_INSTALL_COMMAND,
  shortenHomePath,
} from './settings-sections.ts'

export interface GeneralSectionProps {
  skillStatus: SkillStatus | null
  onSkillStatusChange: (status: SkillStatus) => void
  reminderEnabled: boolean
  onReminderEnabledChange: (enabled: boolean) => void
}

export const GeneralSection = ({
  skillStatus,
  onSkillStatusChange,
  reminderEnabled,
  onReminderEnabledChange,
}: GeneralSectionProps) => {
  const toast = useToast()
  const [installing, setInstalling] = useState(false)

  const installed = Boolean(skillStatus?.installed)
  const healthy = isSkillSyncHealthy(skillStatus)
  const syncFailed = hasSkillSyncFailure(skillStatus)
  const failures = collectSkillSyncFailures(skillStatus)
  const targets = skillStatus?.targets ?? []
  const installedSet = new Set(skillStatus?.installed_paths ?? [])
  const cliShim = skillStatus?.cli_shim ?? null

  const installSkill = async () => {
    if (installing) return
    setInstalling(true)
    try {
      const next = await api.installSkill()
      onSkillStatusChange(next)
      if (isSkillSyncHealthy(next)) {
        toast.success('Skill 与 CLI 已同步到最新版本')
      } else {
        toast.error('自动安装未完成，请查看失败路径或手动执行 studio skill install')
      }
    } catch (err) {
      toast.error(formatSettingsError(err))
    } finally {
      setInstalling(false)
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

  const statusBadge = !skillStatus ? (
    <span className="rounded-full bg-fill-2 px-2 py-0.5 text-[11px] font-medium text-muted">
      检测中…
    </span>
  ) : syncFailed ? (
    <span className="rounded-full bg-danger-soft px-2 py-0.5 text-[11px] font-medium text-danger">
      自动安装失败，需处理
    </span>
  ) : healthy ? (
    <span className="rounded-full bg-success-soft px-2 py-0.5 text-[11px] font-medium text-success">
      已是最新
    </span>
  ) : installed ? (
    <span className="rounded-full bg-fill-2 px-2 py-0.5 text-[11px] font-medium text-ink">
      可更新
    </span>
  ) : (
    <span className="rounded-full bg-danger-soft px-2 py-0.5 text-[11px] font-medium text-danger">
      未完整安装
    </span>
  )

  const hashLabel = formatSkillHashLabel(skillStatus?.skill_hash)
  const statusDescription = healthy
    ? `随版本更新自动安装到各 CLI 全局目录，Agent 可在终端内使用 studio 命令协作。${hashLabel} · CLI 已同步`
    : `随版本更新默认自动安装新版 Skill 与 CLI。${skillStatus ? `${hashLabel} · ` : ''}Agent 可在终端内使用 studio 命令协作。`

  return (
    <>
      <SettingGroup caption="全局协作 Skill 与 CLI">
        <div data-testid="skill-sync-status">
          <SettingRow
            className={failures.length > 0 ? 'items-start' : undefined}
            title="/agent-studio Skill"
            badge={statusBadge}
            description={statusDescription}
            control={
              <>
                {syncFailed && (
                  <Button
                    variant="ghost"
                    size="sm"
                    data-testid="skill-settings-copy-command"
                    onClick={() => void copyInstallCommand()}
                  >
                    <Copy />
                    复制安装命令
                  </Button>
                )}
                <Button
                  variant={healthy ? 'secondary' : 'primary'}
                  size="sm"
                  loading={installing}
                  data-testid="skill-settings-install"
                  onClick={() => void installSkill()}
                >
                  {healthy ? <Check /> : syncFailed ? <RotateCw /> : <Sparkles />}
                  {syncFailed
                    ? '重试自动安装'
                    : healthy
                      ? '重新安装'
                      : installed
                        ? '更新 Skill'
                        : '立即安装'}
                </Button>
              </>
            }
          >
            {failures.length > 0 && (
              <ul
                data-testid="skill-sync-failure-list"
                className="mt-2.5 space-y-2 rounded-[var(--as-radius-sm)] border border-danger/25 bg-danger-soft/50 px-3 py-2.5 text-[12px]"
              >
                {failures.map((item) => (
                  <li key={`${item.path}:${item.error}`} className="space-y-0.5">
                    <code className="block font-mono break-all text-ink/90">
                      {shortenHomePath(item.path)}
                    </code>
                    <p className="text-danger">{item.error}</p>
                  </li>
                ))}
                <li className="pt-0.5 text-muted">
                  也可在终端手动执行{' '}
                  <button
                    type="button"
                    onClick={() => void copyInstallCommand()}
                    className="cursor-pointer font-mono text-ink underline decoration-line underline-offset-2 hover:decoration-ink"
                  >
                    {SKILL_INSTALL_COMMAND}
                  </button>
                </li>
              </ul>
            )}
          </SettingRow>
        </div>
      </SettingGroup>

      {(targets.length > 0 || cliShim) && (
        <SettingGroup caption="全局安装路径">
          <div className="px-5 py-3">
            <ul className="space-y-1.5">
              {targets.map((target) => {
                const ok = installedSet.has(target)
                return (
                  <li key={target} className="flex items-center justify-between gap-3 py-0.5">
                    <code className="truncate font-mono text-[12px] text-ink/85" title={target}>
                      {shortenHomePath(target)}
                    </code>
                    <span
                      className={cn(
                        'shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium',
                        ok ? 'bg-success-soft text-success' : 'bg-fill-2 text-muted'
                      )}
                    >
                      {ok ? '已安装' : '待安装'}
                    </span>
                  </li>
                )
              })}
              {cliShim && (
                <li className="flex items-center justify-between gap-3 py-0.5">
                  <code
                    className="truncate font-mono text-[12px] text-ink/85"
                    title={cliShim.bin_dir}
                  >
                    {shortenHomePath(cliShim.bin_dir)}（CLI shim）
                  </code>
                  <span
                    className={cn(
                      'shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium',
                      cliShim.up_to_date
                        ? 'bg-success-soft text-success'
                        : 'bg-danger-soft text-danger'
                    )}
                  >
                    {cliShim.up_to_date ? '已同步' : '同步失败'}
                  </span>
                </li>
              )}
            </ul>
          </div>
        </SettingGroup>
      )}

      <SettingGroup caption="提醒">
        <SettingRow
          controlId="setting-skill-startup-prompt"
          title="自动安装失败时提醒"
          description="仅当 Skill 或 CLI 自动更新失败（如目录无写入权限）时显示提醒；版本更新会默认自动安装。"
          control={
            <Switch
              id="setting-skill-startup-prompt"
              checked={reminderEnabled}
              onCheckedChange={onReminderEnabledChange}
            />
          }
        />
      </SettingGroup>
    </>
  )
}
