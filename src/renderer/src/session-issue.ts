import { formatShortSessionId } from '../../shared/presets.ts'
import type { SessionIssue } from '../../shared/types.ts'

export type SessionIssuePrimaryAction = 'retry' | 'release_conflict'

export interface SessionIssuePresentation {
  badgeLabel: string
  bannerTitle: string
  description: string
  tone: 'danger' | 'warning'
  canFreshStart: boolean
  primaryAction: SessionIssuePrimaryAction
  primaryLabel: string
}

const formatOwnerConflictDescription = (shortId: string, trimmedDetail: string): string => {
  if (!trimmedDetail) return `会话 ${shortId} 已由其他节点持有，已暂停启动避免串话`
  const subject = shortId ? `会话 ${shortId} ` : ''
  return `${subject}被占用：${trimmedDetail}`
}

export const describeSessionIssue = (
  issue: SessionIssue | null | undefined,
  detail: string | null | undefined,
  sessionId: string | null | undefined
): SessionIssuePresentation | null => {
  const shortId = formatShortSessionId(sessionId ?? '')
  const trimmedDetail = detail?.trim() ?? ''
  if (issue === 'spawn_fault') {
    return {
      badgeLabel: '启动失败',
      bannerTitle: '启动失败',
      description: trimmedDetail || '进程启动失败，请检查启动命令与模型配置',
      tone: 'danger',
      canFreshStart: Boolean(sessionId),
      primaryAction: 'retry',
      primaryLabel: '重试启动',
    }
  }
  if (issue === 'owner_conflict') {
    return {
      badgeLabel: '归属冲突',
      bannerTitle: '会话归属冲突',
      description: formatOwnerConflictDescription(shortId, trimmedDetail),
      tone: 'warning',
      canFreshStart: true,
      primaryAction: 'release_conflict',
      primaryLabel: '解除占用并恢复',
    }
  }
  if (issue === 'missing_transcript') {
    return {
      badgeLabel: '转录缺失',
      bannerTitle: '会话转录缺失',
      description: `会话 ${shortId} 的转录文件已不存在，无法继续原上下文`,
      tone: 'warning',
      canFreshStart: true,
      primaryAction: 'retry',
      primaryLabel: '重试恢复',
    }
  }
  return null
}
