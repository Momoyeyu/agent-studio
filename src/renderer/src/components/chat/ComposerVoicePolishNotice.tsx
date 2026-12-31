import { Info, KeyRound, X } from 'lucide-react'
import { useSyncExternalStore } from 'react'
import { Button, IconButton } from '@/ui'
import { requestSettingsSection } from '../../settings-nav-store.ts'
import {
  dismissVoicePolishNotice,
  getVoicePolishNotice,
  subscribeVoicePolishNotices,
} from './voice-polish-fallback.ts'

export const ComposerVoicePolishNotice = ({ nodeId }: { nodeId: string }) => {
  const notice = useSyncExternalStore(
    subscribeVoicePolishNotices,
    () => getVoicePolishNotice(nodeId),
    () => null
  )
  if (!notice) return null

  const isActionable = notice.tier === 'actionable'
  const handleOpenSettings = () => {
    requestSettingsSection('llm')
    dismissVoicePolishNotice(nodeId)
  }
  const Icon = isActionable ? KeyRound : Info

  return (
    <div
      role={isActionable ? 'alert' : 'status'}
      data-testid="composer-voice-polish-notice"
      data-tier={notice.tier}
      data-reason={notice.reason}
      data-count={notice.count}
      className={
        isActionable
          ? 'mb-2 grid grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-2 rounded-as-md border border-danger/30 bg-danger/5 px-2.5 py-2 text-[12px]'
          : 'mb-1.5 flex items-center gap-2 rounded-as-sm border border-line bg-fill-1 px-2.5 py-1.5 text-[12px] text-muted'
      }
    >
      <Icon
        size={14}
        strokeWidth={1.75}
        aria-hidden="true"
        className={isActionable ? 'shrink-0 text-danger' : 'shrink-0 text-faint'}
      />
      <span className="min-w-0 leading-relaxed select-text">
        {notice.message}
        {notice.count > 1 ? <span className="ml-1 text-faint">（×{notice.count}）</span> : null}
      </span>
      {isActionable && notice.actionLabel ? (
        <Button
          size="sm"
          variant="secondary"
          data-testid="composer-voice-polish-settings"
          title="打开模型服务设置"
          onClick={handleOpenSettings}
        >
          {notice.actionLabel}
        </Button>
      ) : null}
      <IconButton
        size="xs"
        data-testid="composer-voice-polish-dismiss"
        tooltip="关闭提示"
        aria-label="关闭提示"
        onClick={() => dismissVoicePolishNotice(nodeId)}
      >
        <X />
      </IconButton>
    </div>
  )
}
