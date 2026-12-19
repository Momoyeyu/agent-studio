import { RotateCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import {
  Badge,
  Button,
  formatErrorMessage,
  Input,
  Switch,
  useImeCompositionGuard,
  useToast,
} from '@/ui'
import { formatRecoveryStatusSummary } from '../../../../shared/recovery-types.ts'
import type { RecoverySettings, RecoveryStatus } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { SettingGroup } from './SettingGroup.tsx'
import { SettingRow } from './SettingRow.tsx'
import {
  DEFAULT_AUTO_SLEEP_IDLE_MINUTES,
  formatAutoSleepIdleMinutes,
  formatRecoveryPhaseLabel,
  parseAutoSleepMinutesInput,
  resolveAutoSleepMinutesCommit,
} from './settings-sections.ts'

export interface RecoverySectionProps {
  recoveryStatus: RecoveryStatus | null
  onRetryFailed: () => Promise<void> | void
}

const AutoSleepMinutesControl = ({
  value,
  disabled,
  onChange,
  onCommit,
}: {
  value: string
  disabled: boolean
  onChange: (value: string) => void
  onCommit: () => void
}) => {
  const ime = useImeCompositionGuard()
  return (
    <div className="relative flex items-center">
      <Input
        id="setting-auto-sleep-minutes"
        data-testid="setting-auto-sleep-minutes"
        type="number"
        inputMode="decimal"
        min={0}
        step={0.5}
        value={value}
        disabled={disabled}
        invalid={value.trim() !== '' && parseAutoSleepMinutesInput(value) === null}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onCommit}
        onCompositionStart={ime.onCompositionStart}
        onCompositionEnd={ime.onCompositionEnd}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || ime.isImeKey(e.nativeEvent)) return
          e.preventDefault()
          e.currentTarget.blur()
        }}
        className="h-8 w-24 pr-10 pl-2.5 text-right font-mono text-[13px]"
      />
      <span className="pointer-events-none absolute right-2.5 text-[12px] text-muted select-none">
        分钟
      </span>
    </div>
  )
}

const RecoveryBehaviorGroup = ({
  settings,
  sleepDraft,
  savingKey,
  onSleepDraftChange,
  onSleepCommit,
  onUpdate,
}: {
  settings: RecoverySettings
  sleepDraft: string
  savingKey: keyof RecoverySettings | null
  onSleepDraftChange: (value: string) => void
  onSleepCommit: () => void
  onUpdate: (key: 'auto_restore_on_startup' | 'auto_continue_interrupted', checked: boolean) => void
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
    <SettingRow
      controlId="setting-auto-sleep-minutes"
      title="空闲自动休眠"
      description="完全空闲且无未发送草稿的节点在指定分钟数后自动休眠；填 0 关闭，支持小数。"
      control={
        <AutoSleepMinutesControl
          value={sleepDraft}
          disabled={savingKey !== null}
          onChange={onSleepDraftChange}
          onCommit={onSleepCommit}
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
  const failed = recoveryStatus?.failed ?? 0
  let phaseTone: 'danger' | 'accent' | 'neutral' = 'neutral'
  if (failed > 0) phaseTone = 'danger'
  else if (phase === 'running') phaseTone = 'accent'
  const summary = formatRecoveryStatusSummary(recoveryStatus)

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

const useRecoverySettings = () => {
  const toast = useToast()
  const [settings, setSettings] = useState<RecoverySettings>({
    auto_restore_on_startup: true,
    auto_continue_interrupted: true,
    auto_sleep_idle_minutes: DEFAULT_AUTO_SLEEP_IDLE_MINUTES,
  })
  const [sleepDraft, setSleepDraft] = useState(() =>
    formatAutoSleepIdleMinutes(DEFAULT_AUTO_SLEEP_IDLE_MINUTES)
  )
  const [savingKey, setSavingKey] = useState<keyof RecoverySettings | null>(null)

  useEffect(() => {
    let cancelled = false
    void api
      .getSettings()
      .then((loaded) => {
        if (cancelled || !loaded) return
        setSettings(loaded)
        setSleepDraft(formatAutoSleepIdleMinutes(loaded.auto_sleep_idle_minutes))
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  const updateSetting = async <K extends keyof RecoverySettings>(
    key: K,
    value: RecoverySettings[K]
  ) => {
    if (savingKey) return
    const previous = settings
    setSettings({ ...previous, [key]: value })
    setSavingKey(key)
    try {
      const saved = await api.updateSettings({ [key]: value })
      if (saved && typeof saved.auto_restore_on_startup === 'boolean') {
        setSettings(saved)
        setSleepDraft(formatAutoSleepIdleMinutes(saved.auto_sleep_idle_minutes))
      }
    } catch (err) {
      setSettings(previous)
      setSleepDraft(formatAutoSleepIdleMinutes(previous.auto_sleep_idle_minutes))
      toast.error(`保存失败：${formatErrorMessage(err)}`)
    } finally {
      setSavingKey(null)
    }
  }

  const commitSleepMinutes = () => {
    const next = resolveAutoSleepMinutesCommit(sleepDraft, settings.auto_sleep_idle_minutes)
    setSleepDraft(next.draft)
    if (next.shouldSave && !savingKey) void updateSetting('auto_sleep_idle_minutes', next.minutes)
  }

  return { settings, sleepDraft, setSleepDraft, savingKey, updateSetting, commitSleepMinutes }
}

export const RecoverySection = ({ recoveryStatus, onRetryFailed }: RecoverySectionProps) => {
  const toast = useToast()
  const recovery = useRecoverySettings()
  const [retrying, setRetrying] = useState(false)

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
        settings={recovery.settings}
        sleepDraft={recovery.sleepDraft}
        savingKey={recovery.savingKey}
        onSleepDraftChange={recovery.setSleepDraft}
        onSleepCommit={recovery.commitSleepMinutes}
        onUpdate={(key, checked) => void recovery.updateSetting(key, checked)}
      />
      <RecoveryStatusGroup
        recoveryStatus={recoveryStatus}
        retrying={retrying}
        onRetry={() => void retryFailed()}
      />
    </>
  )
}
