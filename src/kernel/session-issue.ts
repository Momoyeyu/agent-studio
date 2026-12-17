import type { AgentNode, ResolvedLaunch, SessionIssue } from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { type ActiveSessionHolder, findSessionOwnerConflict } from './db-session-guard.ts'
import { ensureNodeSessionSegment, hasMaterializedSegment } from './db-session-segments.ts'
import type { PtyManagerEvents } from './pty-types.ts'
import { extractSessionIdFromCommand } from './session-capture.ts'
import { hasSessionTranscriptOnDisk } from './session-resume-guard.ts'

export interface SessionLaunchBlock {
  issue: SessionIssue
  holder?: ActiveSessionHolder
}

export const inspectSessionLaunchBlock = (
  db: StudioDb,
  node: AgentNode,
  launch: ResolvedLaunch
): SessionLaunchBlock | null => {
  const boundId = node.session_id?.trim() || null
  const targetId = boundId ?? extractSessionIdFromCommand(node.startup_command)
  if (!targetId) return null
  const holder = findSessionOwnerConflict(db, node.id, targetId)
  if (holder) return { issue: 'owner_conflict', holder }
  if (
    boundId &&
    launch.capabilities?.resume_args &&
    !hasSessionTranscriptOnDisk(db, node, launch.brand, boundId) &&
    hasMaterializedSegment(db.db, node.id, boundId)
  ) {
    return { issue: 'missing_transcript' }
  }
  return null
}

export const blockSessionLaunchIfNeeded = (
  db: StudioDb,
  node: AgentNode,
  launch: ResolvedLaunch,
  events: Pick<PtyManagerEvents, 'onNodesChanged' | 'onSessionIssue'>
): boolean => {
  const block = inspectSessionLaunchBlock(db, node, launch)
  if (!block) {
    if (node.session_issue)
      db.updateNode(node.id, { session_issue: null, session_issue_detail: null })
    return false
  }
  db.updateNode(node.id, { status: 'stopped', session_issue: block.issue })
  if (node.session_issue !== block.issue) {
    events.onSessionIssue?.(node.id, block.issue, block.holder?.name)
  }
  events.onNodesChanged(node.task_id)
  return true
}

export const clearNodeSessionForFreshStart = (db: StudioDb, node: AgentNode): void => {
  db.updateNode(node.id, { session_id: null, session_issue: null, session_issue_detail: null })
  ensureNodeSessionSegment(db.db, { ...node, session_id: null })
  db.prepare(
    'UPDATE recovery_entries SET session_id = NULL, updated_at = ? WHERE node_id = ? AND session_id IS NOT NULL'
  ).run(Date.now(), node.id)
}

export const notifyParentSessionIssue = (
  db: StudioDb,
  node: AgentNode,
  issue: SessionIssue,
  holderName?: string
): void => {
  if (!node.parent_id) return
  const reason =
    issue === 'owner_conflict'
      ? `会话归属冲突（当前属主：${holderName ?? '其他节点'}），已保持停止以免串会话`
      : '原会话转录文件已丢失，已保持停止以免静默覆盖会话'
  db.insertMessage({
    task_id: node.task_id,
    from_node_id: null,
    to_node_id: node.parent_id,
    kind: 'system',
    body: `[session_issue:${issue}] 子节点 ${node.name} (${node.id}) ${reason}。可在界面选择「以新会话启动」或恢复文件后「重试恢复」。`,
  })
  db.incrementUnread(node.parent_id, 1)
}
