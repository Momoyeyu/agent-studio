import type { AgentNode, ResolvedLaunch, SessionIssue } from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { ensureNodeSessionSegment, hasMaterializedSegment } from './db-session-segments.ts'
import type { PtyManagerEvents } from './pty-types.ts'
import { extractSessionIdFromCommand } from './session-capture.ts'
import {
  type ActiveSessionHolder,
  closeForeignOpenSegments,
  describeSessionOwnerConflict,
} from './session-conflict.ts'
import { hasSessionTranscriptOnDisk } from './session-resume-guard.ts'

export interface SessionLaunchBlock {
  issue: SessionIssue
  holder?: ActiveSessionHolder
  detail?: string
}

export const inspectSessionLaunchBlock = (
  db: StudioDb,
  node: AgentNode,
  launch: ResolvedLaunch
): SessionLaunchBlock | null => {
  const boundId = node.session_id?.trim() || null
  const targetId = boundId ?? extractSessionIdFromCommand(node.startup_command)
  if (!targetId) return null
  const conflict = describeSessionOwnerConflict(db.db, node.id, targetId)
  if (conflict) {
    return {
      issue: 'owner_conflict',
      holder: { id: conflict.primary.id, name: conflict.primary.name },
      detail: conflict.detail,
    }
  }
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
    // Resolved owner_conflict / missing_transcript clear before the retry spawn. spawn_fault only
    // clears after an explicit launch succeeds (see clearSpawnFaultAfterSpawn).
    if (node.session_issue && node.session_issue !== 'spawn_fault') {
      db.updateNode(node.id, { session_issue: null, session_issue_detail: null })
      events.onNodesChanged(node.task_id)
    }
    return false
  }
  db.updateNode(node.id, {
    status: 'stopped',
    session_issue: block.issue,
    session_issue_detail: block.detail ?? null,
  })
  if (node.session_issue !== block.issue) {
    events.onSessionIssue?.(node.id, block.issue, block.holder?.name)
  }
  events.onNodesChanged(node.task_id)
  return true
}

// A spawn_fault retry keeps its banner through the spawn so a synchronous spawn failure cannot
// erase the recovery hint; clear only once the PTY actually launched (an early local_service exit
// re-records spawn_fault via createSpawnFaultHandler).
export const clearSpawnFaultAfterSpawn = (
  db: Pick<StudioDb, 'getNode' | 'updateNode'>,
  nodeId: string,
  events: Pick<PtyManagerEvents, 'onNodesChanged'>
): void => {
  const node = db.getNode(nodeId)
  if (!node || node.session_issue !== 'spawn_fault') return
  db.updateNode(nodeId, { session_issue: null, session_issue_detail: null })
  events.onNodesChanged(node.task_id)
}

export const clearNodeSessionForFreshStart = (db: StudioDb, node: AgentNode): void => {
  db.updateNode(node.id, { session_id: null, session_issue: null, session_issue_detail: null })
  db.prepare(
    'UPDATE recovery_entries SET session_id = NULL, updated_at = ? WHERE node_id = ? AND session_id IS NOT NULL'
  ).run(Date.now(), node.id)
  closeForeignOpenSegments(db.db, node.id)
  ensureNodeSessionSegment(db.db, { ...node, session_id: null })
}

export const notifyParentSessionIssue = (
  db: StudioDb,
  node: AgentNode,
  issue: SessionIssue,
  holderName?: string
): void => {
  if (!node.parent_id) return
  const detail = node.session_issue_detail?.trim().split('\n')[0]?.slice(0, 200) ?? ''
  let reason = `本地服务启动失败${detail ? `（${detail}）` : ''}，已保持停止以免反复崩溃`
  let hint =
    '请检查本地服务是否正常运行后点击提示条「重试启动」，或使用节点「重启」，必要时选择「以新会话启动」。'
  if (issue === 'owner_conflict') {
    const conflict = detail || (holderName ? `当前属主：${holderName}` : '其他节点')
    reason = `会话归属冲突（${conflict}），已保持停止以免串会话`
    hint = '可在提示条点击「解除占用并恢复」释放占用并继续原会话，或选择「以新会话启动」。'
  } else if (issue === 'missing_transcript') {
    reason = '原会话转录文件已丢失，已保持停止以免静默覆盖会话'
    hint = '可在界面选择「以新会话启动」或恢复文件后点击「重试恢复」。'
  }
  db.insertMessage({
    task_id: node.task_id,
    from_node_id: null,
    to_node_id: node.parent_id,
    kind: 'system',
    body: `[session_issue:${issue}] 子节点 ${node.name} (${node.id}) ${reason}。${hint}`,
  })
  db.incrementUnread(node.parent_id, 1)
}
