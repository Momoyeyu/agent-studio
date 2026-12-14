import { Check, Copy, RotateCw, Sparkles } from 'lucide-react'
import { useState } from 'react'
import { Badge, Button, formatErrorMessage, Switch, useCopy, useToast } from '@/ui'
import type { RuntimeSyncFailure, SkillStatus } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import type { DaemonStatus } from '../../daemon-types.ts'
import { QuitAndBackgroundGroup } from './QuitAndBackgroundGroup.tsx'
import { SettingGroup } from './SettingGroup.tsx'
import { SettingRow } from './SettingRow.tsx'
import {
  collectSkillSyncFailures,
  formatSkillHashLabel,
  hasSkillSyncFailure,
  isSkillSyncHealthy,
  SKILL_INSTALL_COMMAND,
  shortenHomePath,
} from './settings-sections.ts'

export interface GeneralSectionProps {
  skillStatus: SkillStatus | null
  onSkillStatusChange: (skillStatus: SkillStatus) => void
  reminderEnabled: boolean
  onReminderEnabledChange: (enabled: boolean) => void
  daemonStatus: DaemonStatus | null
  liveAgentCount: number
  onRefreshDaemonStatus: () => Promise<void>
}

const SkillStatusBadge = ({ skillStatus }: { skillStatus: SkillStatus | null }) => {
  if (!skillStatus) return <Badge>检测中…</Badge>
  if (hasSkillSyncFailure(skillStatus)) return <Badge tone="danger">自动安装失败，需处理</Badge>
  if (isSkillSyncHealthy(skillStatus)) return <Badge tone="success">已是最新</Badge>
  if (skillStatus.installed) return <Badge className="text-ink">可更新</Badge>
  return <Badge tone="danger">未完整安装</Badge>
}

const SkillFailureList = ({
  failures,
  onCopyCommand,
}: {
  failures: RuntimeSyncFailure[]
  onCopyCommand: () => void
}) => (
  <ul
    data-testid="skill-sync-failure-list"
    className="mt-2.5 space-y-2 rounded-[var(--as-radius-sm)] border border-danger/25 bg-danger-soft/50 px-3 py-2.5 text-[12px]"
  >
    {failures.map((failure) => (
      <li key={`${failure.path}:${failure.error}`} className="space-y-0.5">
        <code className="block font-mono break-all text-ink/90">
          {shortenHomePath(failure.path)}
        </code>
        <p className="text-danger">{failure.error}</p>
      </li>
    ))}
    <li className="pt-0.5 text-muted">
      也可在终端手动执行{' '}
      <button
        type="button"
        onClick={onCopyCommand}
        className="cursor-pointer font-mono text-ink underline decoration-line underline-offset-2 hover:decoration-ink"
      >
        {SKILL_INSTALL_COMMAND}
      </button>
    </li>
  </ul>
)

const SkillInstallPathsGroup = ({ skillStatus }: { skillStatus: SkillStatus | null }) => {
  const targets = skillStatus?.targets ?? []
  const cliShim = skillStatus?.cli_shim ?? null
  if (targets.length === 0 && !cliShim) return null
  const installedSet = new Set(skillStatus?.installed_paths ?? [])

  return (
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
                <Badge tone={ok ? 'success' : 'neutral'}>{ok ? '已安装' : '待安装'}</Badge>
              </li>
            )
          })}
          {cliShim && (
            <li className="flex items-center justify-between gap-3 py-0.5">
              <code className="truncate font-mono text-[12px] text-ink/85" title={cliShim.bin_dir}>
                {shortenHomePath(cliShim.bin_dir)}（CLI shim）
              </code>
              <Badge tone={cliShim.up_to_date ? 'success' : 'danger'}>
                {cliShim.up_to_date ? '已同步' : '同步失败'}
              </Badge>
            </li>
          )}
        </ul>
      </div>
    </SettingGroup>
  )
}

const renderInstallIcon = (healthy: boolean, syncFailed: boolean) => {
  if (healthy) return <Check />
  return syncFailed ? <RotateCw /> : <Sparkles />
}

const installLabel = (healthy: boolean, syncFailed: boolean, installed: boolean): string => {
  if (syncFailed) return '重试自动安装'
  if (healthy) return '重新安装'
  return installed ? '更新 Skill' : '立即安装'
}

export const GeneralSection = ({
  skillStatus,
  onSkillStatusChange,
  reminderEnabled,
  onReminderEnabledChange,
  daemonStatus,
  liveAgentCount,
  onRefreshDaemonStatus,
}: GeneralSectionProps) => {
  const toast = useToast()
  const { copy } = useCopy()
  const [installing, setInstalling] = useState(false)

  const installed = Boolean(skillStatus?.installed)
  const healthy = isSkillSyncHealthy(skillStatus)
  const syncFailed = hasSkillSyncFailure(skillStatus)
  const failures = collectSkillSyncFailures(skillStatus)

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
      toast.error(formatErrorMessage(err))
    } finally {
      setInstalling(false)
    }
  }

  const copyInstallCommand = () =>
    copy(SKILL_INSTALL_COMMAND, `已复制安装命令：${SKILL_INSTALL_COMMAND}`)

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
            badge={<SkillStatusBadge skillStatus={skillStatus} />}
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
                  {renderInstallIcon(healthy, syncFailed)}
                  {installLabel(healthy, syncFailed, installed)}
                </Button>
              </>
            }
          >
            {failures.length > 0 && (
              <SkillFailureList
                failures={failures}
                onCopyCommand={() => void copyInstallCommand()}
              />
            )}
          </SettingRow>
        </div>
      </SettingGroup>

      <SkillInstallPathsGroup skillStatus={skillStatus} />

      <QuitAndBackgroundGroup
        daemonStatus={daemonStatus}
        liveAgentCount={liveAgentCount}
        onRefreshDaemonStatus={onRefreshDaemonStatus}
      />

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
