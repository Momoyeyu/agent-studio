import { Square } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Badge, Button, ConfirmDialog, formatErrorMessage, SegmentedControl, useToast } from '@/ui'
import { type DaemonStatus, isQuitBehavior, type QuitBehavior } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { saveQuitBehavior, stopAllBackgroundAgents } from '../../daemon-status.ts'
import { SettingGroup } from './SettingGroup.tsx'
import { SettingRow } from './SettingRow.tsx'

const QUIT_OPTIONS: Record<QuitBehavior, { label: string; description: string }> = {
  ask: {
    label: '每次询问',
    description: '每次退出时询问如何处理运行中的 Agent（推荐）。',
  },
  keep_running: {
    label: '后台运行',
    description: '保留 Agent 后台运行，重新打开秒连；后台会继续占用内存。',
  },
  stop_all: {
    label: '停止全部',
    description: '退出并停止全部 Agent，下次打开快速恢复。',
  },
}
const QUIT_OPTION_LIST = (Object.keys(QUIT_OPTIONS) as QuitBehavior[]).map((value) => ({
  value,
  label: QUIT_OPTIONS[value].label,
  title: QUIT_OPTIONS[value].description,
}))

export interface QuitAndBackgroundGroupProps {
  daemonStatus: DaemonStatus | null
  liveAgentCount: number
  onRefreshDaemonStatus: () => Promise<void>
}

const QuitBehaviorRow = () => {
  const toast = useToast()
  const [behavior, setBehavior] = useState<QuitBehavior>('ask')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let cancelled = false
    void api
      .getSettings()
      .then((loaded) => {
        if (!cancelled && loaded && isQuitBehavior(loaded.quit_behavior)) {
          setBehavior(loaded.quit_behavior)
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  const updateBehavior = async (next: string) => {
    if (saving || !isQuitBehavior(next) || next === behavior) return
    const previous = behavior
    setBehavior(next)
    setSaving(true)
    try {
      await saveQuitBehavior(next)
    } catch (err) {
      setBehavior(previous)
      toast.error(`保存失败：${formatErrorMessage(err)}`)
    } finally {
      setSaving(false)
    }
  }

  const description = QUIT_OPTIONS[behavior].description

  return (
    <SettingRow
      title="退出应用时"
      description={description}
      control={
        <SegmentedControl
          size="sm"
          aria-label="退出应用时"
          options={QUIT_OPTION_LIST}
          value={behavior}
          disabled={saving}
          onChange={(value) => void updateBehavior(value)}
          className="w-[264px]"
        />
      }
    />
  )
}

const daemonBadge = (
  daemonStatus: DaemonStatus | null,
  liveAgentCount: number
): { tone: 'success' | 'neutral'; label: string } => {
  if (daemonStatus?.running && !daemonStatus.attached) {
    return { tone: 'success', label: '后台运行中' }
  }
  if (liveAgentCount > 0 || daemonStatus?.running) {
    return { tone: 'success', label: '运行中' }
  }
  return { tone: 'neutral', label: '未运行' }
}

const describeDaemon = (daemonStatus: DaemonStatus | null, liveAgentCount: number): string => {
  const countText = `当前存活 Agent：${liveAgentCount} 个`
  if (!daemonStatus?.running) return `${countText}。`
  const modeText = daemonStatus.attached ? '守护进程运行中（当前窗口已连接）' : '守护进程后台运行中'
  return `${countText} · ${modeText}（PID ${daemonStatus.pid}）。`
}

const BackgroundAgentsRow = ({
  daemonStatus,
  liveAgentCount,
  onRefreshDaemonStatus,
}: QuitAndBackgroundGroupProps) => {
  const toast = useToast()
  const [confirmOpen, setConfirmOpen] = useState(false)
  const detachedRunning = Boolean(daemonStatus?.running && !daemonStatus.attached)
  const badge = daemonBadge(daemonStatus, liveAgentCount)

  const stopAll = async () => {
    const result = await stopAllBackgroundAgents()
    await onRefreshDaemonStatus()
    toast.success(
      result.stopped > 0 ? `已停止 ${result.stopped} 个后台 Agent` : '已停止全部后台 Agent'
    )
  }

  return (
    <>
      <SettingRow
        title="后台 Agent"
        badge={<Badge tone={badge.tone}>{badge.label}</Badge>}
        description={describeDaemon(daemonStatus, liveAgentCount)}
        control={
          <Button
            variant="danger"
            size="sm"
            disabled={liveAgentCount === 0 && !detachedRunning}
            data-testid="stop-all-background-agents"
            onClick={() => setConfirmOpen(true)}
          >
            <Square />
            停止全部后台 Agent
          </Button>
        }
      />
      {confirmOpen && (
        <ConfirmDialog
          title="停止全部后台 Agent？"
          description="将保存并停止所有正在运行的 Agent；若应用在后台运行，后台守护也会退出。"
          confirmLabel="停止全部"
          cancelLabel="取消"
          danger
          onClose={() => setConfirmOpen(false)}
          onConfirm={stopAll}
        />
      )}
    </>
  )
}

export const QuitAndBackgroundGroup = (props: QuitAndBackgroundGroupProps) => {
  const { onRefreshDaemonStatus } = props
  useEffect(() => {
    void onRefreshDaemonStatus()
  }, [onRefreshDaemonStatus])

  return (
    <SettingGroup caption="退出与后台 Agent">
      <QuitBehaviorRow />
      <BackgroundAgentsRow {...props} />
    </SettingGroup>
  )
}
