import type { BadgeTone } from '@/ui'
import type { NodeHandoffState } from '../../../shared/types.ts'

export const HANDOFF_STATUS_META: Record<
  NodeHandoffState['status'],
  { label: string; tone: BadgeTone }
> = {
  starting: { label: '等待新会话就绪', tone: 'accent' },
  waiting_user: { label: '等待终端确认', tone: 'warning' },
  sending: { label: '正在发送接力提示', tone: 'accent' },
  delivered: { label: '已送达新会话', tone: 'success' },
  failed: { label: '接力发送失败', tone: 'danger' },
}

export const formatHandoffBannerText = (handoff: NodeHandoffState): string => {
  switch (handoff.status) {
    case 'starting':
      return '正在等待新会话就绪，完成后自动注入接力提示…'
    case 'sending':
      return '新会话已就绪，正在发送接力提示…'
    case 'waiting_user':
      return `等待你在下方终端确认（${handoff.reason ?? '交互提示'}），确认后将自动发送接力`
    case 'delivered':
      return '接力提示已送达新会话，请查看终端确认接续状态'
    case 'failed':
      return `接力未自动送达：${handoff.reason ?? '请重试或手动复制提示词'}`
  }
}
