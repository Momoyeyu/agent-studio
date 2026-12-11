import { RotateCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Button, cn, Switch, useToast } from '@/ui'
import type { RecoverySettings, RecoveryStatus } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { SettingGroup } from './SettingGroup.tsx'
import { SettingRow } from './SettingRow.tsx'
import { formatRecoveryPhaseLabel, formatSettingsError } from './settings-sections.ts'

export interface RecoverySectionProps {
  status: RecoveryStatus | null
  onRetryFailed: () => Promise<void> | void
}

export const RecoverySection = ({ status, onRetryFailed }: RecoverySectionProps) => {
  const toast = useToast()
  const [settings, setSettings] = useState<RecoverySettings>({
    auto_restore_on_startup: true,
    auto_continue_interrupted: true,
  })
  const [savingKey, setSavingKey] = useState<keyof RecoverySettings | null>(null)
  const [retrying, setRetrying] = useState(false)

  useEffect(() => {
    let cancelled = false
    void api
      .getSettings()
      .then((loaded) => {
        if (!cancelled && loaded) setSettings(loaded)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  const updateSetting = async (key: keyof RecoverySettings, checked: boolean) => {
    if (savingKey) return
    const previous = settings
    setSettings({ ...previous, [key]: checked })
    setSavingKey(key)
    try {
      const saved = await api.updateSettings({ [key]: checked })
      if (saved && typeof saved.auto_restore_on_startup === 'boolean') {
        setSettings(saved)
      }
    } catch (err) {
      setSettings(previous)
      toast.error(`保存失败：${formatSettingsError(err)}`)
    } finally {
      setSavingKey(null)
    }
  }

  const retryFailed = async () => {
    if (retrying) return
    setRetrying(true)
    try {
      await onRetryFailed()
    } catch (err) {
      toast.error(formatSettingsError(err))
    } finally {
      setRetrying(false)
    }
  }

  const phase = status?.phase ?? 'idle'
  const hasHistory = Boolean(status && status.total > 0)
  const failed = status?.failed ?? 0
  const summary = !hasHistory
    ? '本次启动没有需要恢复的 Agent 会话。'
    : `共 ${status?.total ?? 0} 个会话 · 已启动 ${status?.restored ?? 0} · 已续跑 ${status?.continued ?? 0}${
        failed > 0 ? ` · 失败 ${failed}` : ''
      }${(status?.skipped ?? 0) > 0 ? ` · 已跳过 ${status?.skipped ?? 0}` : ''}`

  return (
    <>
      <SettingGroup caption="恢复行为">
        <SettingRow
          controlId="setting-auto-restore"
          title="应用启动时自动恢复上次运行中的 Agent"
          description="重新打开应用时自动拉起上次退出前仍在运行的 Agent 会话。"
          control={
            <Switch
              id="setting-auto-restore"
              data-testid="setting-auto-restore"
              checked={settings.auto_restore_on_startup}
              disabled={savingKey !== null}
              onCheckedChange={(checked) => void updateSetting('auto_restore_on_startup', checked)}
            />
          }
        />
        <SettingRow
          controlId="setting-auto-continue"
          title="对中断时正在执行任务的 Agent 自动发送 continue 续跑"
          description="启动自动恢复或手动重试失败项时生效，向中断前正在工作的 Agent 发送 continue 接续未完成的回复。"
          control={
            <Switch
              id="setting-auto-continue"
              data-testid="setting-auto-continue"
              checked={settings.auto_continue_interrupted}
              disabled={savingKey !== null}
              onCheckedChange={(checked) =>
                void updateSetting('auto_continue_interrupted', checked)
              }
            />
          }
        />
      </SettingGroup>

      <SettingGroup caption="本次恢复状态">
        <SettingRow
          title="恢复进度"
          badge={
            <span
              className={cn(
                'rounded-full px-2 py-0.5 text-[11px] font-medium',
                failed > 0
                  ? 'bg-danger-soft text-danger'
                  : phase === 'running'
                    ? 'bg-accent-soft text-accent'
                    : 'bg-fill-2 text-muted'
              )}
            >
              {formatRecoveryPhaseLabel(phase)}
            </span>
          }
          description={summary}
          control={
            failed > 0 && phase !== 'running' ? (
              <Button
                variant="secondary"
                size="sm"
                loading={retrying}
                onClick={() => void retryFailed()}
              >
                <RotateCw />
                重试失败项（{failed}）
              </Button>
            ) : undefined
          }
        />
      </SettingGroup>
    </>
  )
}
