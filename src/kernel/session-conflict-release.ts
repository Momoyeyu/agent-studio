import type { AgentNode, Task } from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import type { PtyManager } from './pty-manager.ts'
import {
  closeForeignOpenSegments,
  describeSessionOwnerConflict,
  listSessionConflictHolders,
  type SessionConflictHolder,
} from './session-conflict.ts'

export interface SessionConflictReleaseHost {
  readonly db: StudioDb
  readonly pty: PtyManager
  readonly emit: { nodes: (taskId: string) => void }
  resolveNode(taskId: string, target: string, callerId?: string | null): AgentNode
  requireNode(id: string): AgentNode
  requireTask(id: string): Task
  startNode(taskId: string, target: string): Promise<AgentNode>
}

const CLEAR_SESSION_MODEL = `
  detected_model = CASE WHEN detected_model_source = 'session' THEN NULL ELSE detected_model END,
  detected_model_source = CASE WHEN detected_model_source = 'session' THEN NULL ELSE detected_model_source END`

const releaseLocks = new Map<string, Promise<void>>()

const collectImpactedTaskIds = (db: StudioDb, nodeId: string, sid: string): Set<string> => {
  const rows = db
    .prepare(
      `SELECT DISTINCT task_id FROM nodes
       WHERE id != ? AND (
         session_id = ?
         OR id IN (SELECT node_id FROM node_session_segments WHERE session_id = ? AND ended_at IS NULL)
         OR id IN (SELECT node_id FROM recovery_entries WHERE session_id = ?)
       )`
    )
    .all(nodeId, sid, sid, sid) as unknown as Array<{ task_id: string }>
  return new Set(rows.map((row) => String(row.task_id)))
}

const buildExclusion = (column: string, ids: readonly string[]): string =>
  ids.length === 0 ? '' : ` AND ${column} NOT IN (${ids.map(() => '?').join(', ')})`

const needsStop = (pty: PtyManager, holder: SessionConflictHolder, sid: string): boolean => {
  if ((holder.session_id ?? '').trim() !== sid) return false
  if (holder.status !== 'stopped' || pty.isLive(holder.id)) return true
  if (pty.isStopping?.(holder.id)) return true
  return Boolean(pty.liveNodes?.has?.(holder.id))
}

const switchedToOtherSession = (pty: PtyManager, nodeId: string, sid: string): boolean => {
  const live = pty.liveNodes?.get?.(nodeId)
  if (!live) return false
  const bound = live.boundSessionId?.trim() || null
  const expected = live.expectedInitialSessionId?.trim() || null
  if (bound && bound !== sid) return true
  if (expected && expected !== sid) return true
  return bound === null && live.pendingSwitchAt > 0
}

const releaseOtherHolders = (
  db: StudioDb,
  nodeId: string,
  sid: string,
  protectedIds: ReadonlySet<string>,
  now: number
): void => {
  const protectedList = [...protectedIds]
  const stoppedExclusion = buildExclusion('id', protectedList)
  const cleared = db
    .prepare(
      `SELECT id FROM nodes
       WHERE id != ? AND session_id = ? AND status = 'stopped'${stoppedExclusion}`
    )
    .all(nodeId, sid, ...protectedList) as unknown as Array<{ id: string }>
  const clearedIds = cleared.map((row) => String(row.id))
  db.transaction(() => {
    if (clearedIds.length > 0) {
      const marks = clearedIds.map(() => '?').join(', ')
      db.prepare(
        `UPDATE nodes SET session_issue = NULL, session_issue_detail = NULL, updated_at = ?
         WHERE id IN (${marks}) AND session_issue = 'owner_conflict'`
      ).run(now, ...clearedIds)
    }
    db.prepare(
      `UPDATE node_session_segments SET ended_at = MAX(started_at, ?)
       WHERE session_id = ? AND ended_at IS NULL AND node_id != ?${buildExclusion('node_id', protectedList)}`
    ).run(now, sid, nodeId, ...protectedList)
    db.prepare(
      `UPDATE recovery_entries SET session_id = NULL, updated_at = ?
       WHERE node_id != ? AND session_id = ?${buildExclusion('node_id', protectedList)}`
    ).run(now, nodeId, sid, ...protectedList)
    db.prepare(
      `UPDATE nodes SET session_id = NULL, ${CLEAR_SESSION_MODEL}, updated_at = ?
       WHERE id != ? AND session_id = ? AND status = 'stopped'${stoppedExclusion}`
    ).run(now, nodeId, sid, ...protectedList)
    db.prepare(
      "UPDATE nodes SET session_issue = NULL, session_issue_detail = NULL, updated_at = ? WHERE id = ? AND session_issue = 'owner_conflict' AND session_id = ?"
    ).run(now, nodeId, sid)
  })
  for (const id of clearedIds) closeForeignOpenSegments(db.db, id, now)
}

const releaseNodeSessionConflictLocked = async (
  host: SessionConflictReleaseHost,
  taskId: string,
  nodeId: string,
  sid: string
): Promise<AgentNode> => {
  const { db, pty } = host
  const current = db.getNode(nodeId)
  if (!current) throw new Error(`Node not found: ${nodeId}`)
  if (current.session_issue !== 'owner_conflict') {
    throw new Error('该节点当前不是会话归属冲突，无需释放')
  }
  if ((current.session_id?.trim() || '') !== sid) {
    throw new Error('该节点会话归属已变化，请重试')
  }
  const previousDetail = current.session_issue_detail
  const impactedTaskIds = collectImpactedTaskIds(db, nodeId, sid)
  impactedTaskIds.add(current.task_id)
  const emitAffected = () => {
    for (const impacted of impactedTaskIds) host.emit.nodes(impacted)
  }

  const protectedIds = new Set<string>()
  const holders = listSessionConflictHolders(db.db, nodeId, sid)
  for (const holder of holders) {
    if (!needsStop(pty, holder, sid)) continue
    if (switchedToOtherSession(pty, holder.id, sid)) {
      protectedIds.add(holder.id)
      continue
    }
    try {
      await pty.stop(holder.id)
    } catch {
      protectedIds.add(holder.id)
      continue
    }
    const afterStop = db.getNode(holder.id)
    if (
      afterStop &&
      afterStop.status !== 'stopped' &&
      !pty.isLive(holder.id) &&
      !pty.isStopping?.(holder.id)
    ) {
      db.updateNode(holder.id, { status: 'stopped' })
    }
    const settled = db.getNode(holder.id)
    const stillBound = (settled?.session_id?.trim() || '') === sid
    const stillActive =
      pty.isLive(holder.id) ||
      Boolean(pty.isStopping?.(holder.id)) ||
      (settled !== undefined && settled.status !== 'stopped')
    if (stillBound && stillActive) protectedIds.add(holder.id)
  }

  const refreshed = db.getNode(nodeId)
  if (!refreshed) throw new Error(`Node not found: ${nodeId}`)
  if (
    refreshed.session_issue !== 'owner_conflict' ||
    (refreshed.session_id?.trim() || '') !== sid
  ) {
    emitAffected()
    return refreshed
  }

  releaseOtherHolders(db, nodeId, sid, protectedIds, Date.now())

  const conflict = describeSessionOwnerConflict(db.db, nodeId, sid, { strict: true })
  if (conflict) {
    db.updateNode(nodeId, {
      status: 'stopped',
      session_issue: 'owner_conflict',
      session_issue_detail: conflict.detail,
    })
    emitAffected()
    return host.requireNode(nodeId)
  }

  let started: AgentNode | null = null
  try {
    started = await host.startNode(taskId, nodeId)
  } catch {
    // Restored below when the node did not become live.
  }
  const after = db.getNode(nodeId) ?? started ?? host.requireNode(nodeId)
  if (after.session_issue) {
    if (after.session_issue === 'owner_conflict') {
      const latest = describeSessionOwnerConflict(db.db, nodeId, sid, { strict: true })
      if (latest && after.session_issue_detail !== latest.detail) {
        db.updateNode(nodeId, { session_issue_detail: latest.detail })
      }
    }
    emitAffected()
    return host.requireNode(nodeId)
  }
  if (!pty.isLive(nodeId)) {
    const latest = describeSessionOwnerConflict(db.db, nodeId, sid, { strict: true })
    db.updateNode(nodeId, {
      status: 'stopped',
      session_issue: 'owner_conflict',
      session_issue_detail: latest?.detail ?? previousDetail ?? null,
    })
    emitAffected()
    return host.requireNode(nodeId)
  }
  emitAffected()
  return host.requireNode(nodeId)
}

export const releaseNodeSessionConflict = async (
  host: SessionConflictReleaseHost,
  taskId: string,
  target: string
): Promise<AgentNode> => {
  host.requireTask(taskId)
  const node = host.resolveNode(taskId, target)
  if (node.session_issue !== 'owner_conflict') {
    throw new Error('该节点当前不是会话归属冲突，无需释放')
  }
  const sid = node.session_id?.trim() || ''
  if (!sid) throw new Error('该节点未绑定会话，无法释放归属冲突')
  const prior = releaseLocks.get(sid)
  if (prior) await prior.catch(() => undefined)
  let releaseLock: () => void = () => {}
  const lock = new Promise<void>((resolve) => {
    releaseLock = resolve
  })
  releaseLocks.set(sid, lock)
  try {
    return await releaseNodeSessionConflictLocked(host, taskId, node.id, sid)
  } finally {
    releaseLock()
    if (releaseLocks.get(sid) === lock) releaseLocks.delete(sid)
  }
}
