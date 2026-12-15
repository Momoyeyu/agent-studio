import { Check, Copy, RotateCw, Sparkles } from 'lucide-react'
import { useState } from 'react'
import {
  Badge,
  Button,
  formatErrorMessage,
  SegmentedControl,
  Switch,
  useCopy,
  useToast,
} from '@/ui'
import type { DaemonStatus, RuntimeSyncFailure, SkillStatus } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { requestOpenOnboarding, useUiSettings } from '../../ui-settings-store.ts'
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

const DefaultNodeViewGroup = () => {
  const toast = useToast()
  const { uiSettings, updateUiSettings } = useUiSettings()
  return (
    <SettingGroup caption="工作区视图">
      <SettingRow
        controlId="setting-default-node-view"
        title="新节点默认视图"
        description="选择节点打开时默认展示的视图；单个节点的视图偏好可通过顶栏或 ⌘⇧J / Ctrl+Shift+J 单独切换。"
        control={
          <SegmentedControl
            size="sm"
            aria-label="新节点默认视图"
            value={uiSettings.default_node_view}
            onChange={(value) => {
              const next = value === 'chat' ? 'chat' : 'terminal'
              void updateUiSettings({ default_node_view: next }).catch((err) =>
                toast.error(`保存失败：${formatErrorMessage(err)}`)
              )
            }}
            options={[
              { value: 'terminal', label: '终端' },
              { value: 'chat', label: '对话' },
            ]}
          />
        }
      />
    </SettingGroup>
  )
}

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

const isSystemNotificationDenied = (): boolean => {
  try {
    return typeof window !== 'undefined' && window.Notification?.permission === 'denied'
  } catch {
    return false
  }
}

const NotificationsGroup = () => {
  const toast = useToast()
  const { uiSettings, updateUiSettings } = useUiSettings()
  const denied = isSystemNotificationDenied()

  const save = (patch: Parameters<typeof updateUiSettings>[0]) => {
    void updateUiSettings(patch).catch((err) => toast.error(`保存失败：${formatErrorMessage(err)}`))
  }

  const desktopDescription = denied
    ? '系统通知权限未开启，请在系统设置中允许 Agent Studio 发送通知；Dock 角标仍会正常显示。'
    : 'Agent 等待权限、登录或上级升级决策时合并为一条系统通知；仅在窗口失焦时提醒。'

  return (
    <SettingGroup caption="通知与提醒">
      <SettingRow
        controlId="setting-desktop-notifications"
        title="待决策时发送桌面通知"
        description={desktopDescription}
        badge={denied ? <Badge tone="neutral">系统通知权限未开启</Badge> : undefined}
        control={
          <Switch
            id="setting-desktop-notifications"
            checked={uiSettings.desktop_notifications}
            onCheckedChange={(checked) => save({ desktop_notifications: checked })}
          />
        }
      />
      <SettingRow
        controlId="setting-notify-user-report"
        title="新关键汇报也发送桌面通知"
        description="仅在窗口失焦时提醒；未读数仍会显示在汇报面板中"
        className="bg-fill-1/30"
        control={
          <Switch
            id="setting-notify-user-report"
            checked={uiSettings.notify_on_user_report}
            disabled={!uiSettings.desktop_notifications}
            onCheckedChange={(checked) => save({ notify_on_user_report: checked })}
          />
        }
      />
      <SettingRow
        controlId="setting-dock-badge"
        title="在 Dock / 任务栏显示待决策数量"
        description="实时显示需要你拍板的 Agent 数量；处理完成后自动清除。"
        control={
          <Switch
            id="setting-dock-badge"
            checked={uiSettings.dock_badge}
            onCheckedChange={(checked) => save({ dock_badge: checked })}
          />
        }
      />
    </SettingGroup>
  )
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

      <NotificationsGroup />

      <DefaultNodeViewGroup />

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
        <SettingRow
          title="快速上手引导"
          description="重新查看 Agent Studio 的三张快速上手卡片。"
          control={
            <Button
              variant="secondary"
              size="sm"
              data-testid="reopen-onboarding"
              onClick={requestOpenOnboarding}
            >
              查看快速上手
            </Button>
          }
        />
      </SettingGroup>
    </>
  )
}
