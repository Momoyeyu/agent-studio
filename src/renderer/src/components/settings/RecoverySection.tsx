import { RotateCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Badge, Button, formatErrorMessage, Switch, useToast } from '@/ui'
import type { RecoverySettings, RecoveryStatus } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { SettingGroup } from './SettingGroup.tsx'
import { SettingRow } from './SettingRow.tsx'
import { formatRecoveryPhaseLabel } from './settings-sections.ts'

export interface RecoverySectionProps {
  recoveryStatus: RecoveryStatus | null
  onRetryFailed: () => Promise<void> | void
}

const RecoveryBehaviorGroup = ({
  settings,
  savingKey,
  onUpdate,
}: {
  settings: RecoverySettings
  savingKey: keyof RecoverySettings | null
  onUpdate: (key: keyof RecoverySettings, checked: boolean) => void
}) => (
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
          onCheckedChange={(checked) => onUpdate('auto_restore_on_startup', checked)}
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
          onCheckedChange={(checked) => onUpdate('auto_continue_interrupted', checked)}
        />
      }
    />
  </SettingGroup>
)

const RecoveryStatusGroup = ({
  recoveryStatus,
  retrying,
  onRetry,
}: {
  recoveryStatus: RecoveryStatus | null
  retrying: boolean
  onRetry: () => void
}) => {
  const phase = recoveryStatus?.phase ?? 'idle'
  const hasHistory = Boolean(recoveryStatus && recoveryStatus.total > 0)
  const failed = recoveryStatus?.failed ?? 0
  let phaseTone: 'danger' | 'accent' | 'neutral' = 'neutral'
  if (failed > 0) phaseTone = 'danger'
  else if (phase === 'running') phaseTone = 'accent'
  const summary = !hasHistory
    ? '本次启动没有需要恢复的 Agent 会话。'
    : `共 ${recoveryStatus?.total ?? 0} 个会话 · 已启动 ${recoveryStatus?.restored ?? 0} · 已续跑 ${recoveryStatus?.continued ?? 0}${
        failed > 0 ? ` · 失败 ${failed}` : ''
      }${(recoveryStatus?.skipped ?? 0) > 0 ? ` · 已跳过 ${recoveryStatus?.skipped ?? 0}` : ''}`

  return (
    <SettingGroup caption="本次恢复状态">
      <SettingRow
        title="恢复进度"
        badge={<Badge tone={phaseTone}>{formatRecoveryPhaseLabel(phase)}</Badge>}
        description={summary}
        control={
          failed > 0 && phase !== 'running' ? (
            <Button variant="secondary" size="sm" loading={retrying} onClick={onRetry}>
              <RotateCw />
              重试失败项（{failed}）
            </Button>
          ) : undefined
        }
      />
    </SettingGroup>
  )
}

export const RecoverySection = ({ recoveryStatus, onRetryFailed }: RecoverySectionProps) => {
  const toast = useToast()
  const [settings, setSettings] = useState<RecoverySettings>({
    auto_restore_on_startup: true,
    auto_continue_interrupted: true,
    quit_behavior: 'ask',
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
      toast.error(`保存失败：${formatErrorMessage(err)}`)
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
      toast.error(formatErrorMessage(err))
    } finally {
      setRetrying(false)
    }
  }

  return (
    <>
      <RecoveryBehaviorGroup
        settings={settings}
        savingKey={savingKey}
        onUpdate={(key, checked) => void updateSetting(key, checked)}
      />
      <RecoveryStatusGroup
        recoveryStatus={recoveryStatus}
        retrying={retrying}
        onRetry={() => void retryFailed()}
      />
    </>
  )
}
