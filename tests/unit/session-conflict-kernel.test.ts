import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { claimNodeSession } from '../../src/kernel/db-session-guard.ts'
import {
  ensureNodeSessionSegment,
  listSessionSegments,
} from '../../src/kernel/db-session-segments.ts'
import {
  closeForeignOpenSegments,
  describeSessionOwnerConflict,
  reapZombieOpenSegments,
} from '../../src/kernel/session-conflict.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const SID_MAIN = '11111111-1111-4111-8111-111111111111'
const SID_OTHER = '22222222-2222-4222-8222-222222222222'
const dbs: StudioDb[] = []

afterEach(() => {
  vi.useRealTimers()
  for (const db of dbs.splice(0)) {
    try {
      db.close()
    } catch {
      // Already closed.
    }
  }
})

const setupDb = () => {
  const db = new StudioDb(':memory:')
  dbs.push(db)
  const project = db.createProject({ name: 'Conflict Project', root_dir: '/tmp/session-conflict' })
  const now = 1000
  const root: AgentNode = {
    id: 'n-root',
    task_id: 'task-main',
    parent_id: null,
    name: 'Lead',
    role: 'leader',
    emoji: null,
    preset_id: 'claude',
    model: null,
    mode: 'default',
    startup_command: null,
    cwd: '/tmp/session-conflict',
    status: 'stopped',
    session_id: null,
    sort_order: 0,
    unread_count: 0,
    last_active_at: null,
    exit_code: null,
    created_at: now,
    updated_at: now,
  }
  db.insertTaskWithRoot(
    {
      id: 'task-main',
      project_id: project.id,
      name: 'Main Task',
      root_node_id: root.id,
      created_at: now,
      updated_at: now,
    },
    root,
    'token-root'
  )
  return { db, project, root }
}

const addNode = (db: StudioDb, root: AgentNode, id: string, name: string): AgentNode =>
  db.createNode({
    id,
    task_id: root.task_id,
    parent_id: root.id,
    name,
    role: 'worker',
    emoji: null,
    preset_id: 'claude',
    model: null,
    mode: 'default',
    startup_command: null,
    cwd: root.cwd,
    status: 'stopped',
    session_id: null,
    last_active_at: null,
    exit_code: null,
  }).node

const setNodeState = (db: StudioDb, id: string, status: string, sessionId: string | null) => {
  db.db
    .prepare('UPDATE nodes SET status = ?, session_id = ? WHERE id = ?')
    .run(status, sessionId, id)
}

const clearSegments = (db: StudioDb, nodeId: string) => {
  db.db.prepare('DELETE FROM node_session_segments WHERE node_id = ?').run(nodeId)
}

let segmentSeq = 0
const insertSegment = (
  db: StudioDb,
  node: Pick<AgentNode, 'id' | 'task_id' | 'cwd'>,
  sessionId: string | null,
  startedAt: number,
  endedAt: number | null = null
) => {
  segmentSeq += 1
  db.db
    .prepare(
      `INSERT INTO node_session_segments (id, node_id, task_id, seq, kind, preset_id, session_id, cwd, started_at, ended_at)
       VALUES (?, ?, ?, ?, 'resume', 'claude', ?, ?, ?, ?)`
    )
    .run(
      `seg-test-${segmentSeq}`,
      node.id,
      node.task_id,
      segmentSeq,
      sessionId,
      node.cwd,
      startedAt,
      endedAt
    )
}

const addPendingRecovery = (
  db: StudioDb,
  projectId: string,
  node: AgentNode,
  sid: string,
  state: 'pending' | 'starting' = 'pending'
) => {
  db.db
    .prepare(
      `INSERT INTO recovery_entries (node_id, task_id, project_id, node_name, source, was_status,
        needs_continue, had_interaction, session_id, priority, state, error, captured_at, continued_at, updated_at)
       VALUES (?, ?, ?, ?, 'shutdown', 'running', 0, 0, ?, 0, ?, NULL, 1000, NULL, 1000)`
    )
    .run(node.id, node.task_id, projectId, node.name, sid, state)
}

const openSegmentsFor = (db: StudioDb, sid: string) =>
  db.db
    .prepare(
      'SELECT node_id, ended_at FROM node_session_segments WHERE session_id = ? AND ended_at IS NULL'
    )
    .all(sid) as Array<{ node_id: string; ended_at: number | null }>

describe('K1 zombie open segment ownership correction', () => {
  it.each([
    'idle',
    'stopped',
  ] as const)('reaps the stale open segment of a %s null-session holder and releases the legitimate owner', async (holderStatus) => {
    vi.useFakeTimers()
    vi.setSystemTime(5000)
    const { db, root } = setupDb()
    const owner = addNode(db, root, 'n-owner', 'Owner')
    clearSegments(db, owner.id)
    setNodeState(db, owner.id, 'stopped', SID_MAIN)
    insertSegment(db, owner, SID_MAIN, 100, 200)
    const holder = addNode(db, root, 'n-holder', 'Holder')
    clearSegments(db, holder.id)
    setNodeState(db, holder.id, holderStatus, null)
    insertSegment(db, holder, SID_MAIN, 1000)

    expect(describeSessionOwnerConflict(db.db, owner.id, SID_MAIN)).toBeNull()
    expect(listSessionSegments(db.db, holder.id)[0]).toMatchObject({
      session_id: SID_MAIN,
      ended_at: 5000,
    })
    vi.setSystemTime(7000)
    expect(describeSessionOwnerConflict(db.db, owner.id, SID_MAIN)).toBeNull()
    expect(listSessionSegments(db.db, holder.id)[0]?.ended_at).toBe(5000)

    expect(claimNodeSession(db, owner.id, SID_MAIN)).toEqual({ ok: true, changed: false })
    expect(openSegmentsFor(db, SID_MAIN)).toEqual([{ node_id: owner.id, ended_at: null }])
  })

  it('reaps a stale segment whose holder has been rebound to another session', () => {
    const { db, root } = setupDb()
    const owner = addNode(db, root, 'n-owner', 'Owner')
    clearSegments(db, owner.id)
    setNodeState(db, owner.id, 'stopped', SID_MAIN)
    insertSegment(db, owner, SID_MAIN, 100, 200)
    const holder = addNode(db, root, 'n-rebound', 'Rebound')
    clearSegments(db, holder.id)
    setNodeState(db, holder.id, 'idle', SID_OTHER)
    insertSegment(db, holder, SID_MAIN, 1000)

    expect(describeSessionOwnerConflict(db.db, owner.id, SID_MAIN)).toBeNull()
    expect(listSessionSegments(db.db, holder.id)[0]?.ended_at).not.toBeNull()
  })

  it('keeps zombie segments conservative when owner count is not unique or a pending recovery exists', () => {
    const { db, project, root } = setupDb()
    const probe = addNode(db, root, 'n-probe', 'Probe')
    const holder = addNode(db, root, 'n-holder', 'Holder')
    clearSegments(db, holder.id)
    setNodeState(db, holder.id, 'stopped', null)
    insertSegment(db, holder, SID_MAIN, 1000)

    const noOwner = describeSessionOwnerConflict(db.db, probe.id, SID_MAIN)
    expect(noOwner?.primary).toMatchObject({ id: holder.id, kind: 'open_segment' })
    expect(noOwner?.detail).toContain('未关闭段')
    expect(openSegmentsFor(db, SID_MAIN)).toHaveLength(1)

    const a1 = addNode(db, root, 'n-a1', 'OwnerA1')
    const a2 = addNode(db, root, 'n-a2', 'OwnerA2')
    clearSegments(db, a1.id)
    clearSegments(db, a2.id)
    setNodeState(db, a1.id, 'stopped', SID_MAIN)
    setNodeState(db, a2.id, 'stopped', SID_MAIN)
    const multiOwner = describeSessionOwnerConflict(db.db, probe.id, SID_MAIN)
    expect(multiOwner?.holders).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: holder.id, kind: 'open_segment' })])
    )
    expect(multiOwner?.detail).toContain('未关闭段')
    expect(openSegmentsFor(db, SID_MAIN)).toHaveLength(1)

    clearSegments(db, a1.id)
    clearSegments(db, a2.id)
    db.db.prepare('DELETE FROM recovery_entries WHERE node_id = ?').run(holder.id)
    setNodeState(db, a1.id, 'stopped', null)
    setNodeState(db, a2.id, 'stopped', null)
    addPendingRecovery(db, project.id, holder, SID_MAIN)
    const recovering = describeSessionOwnerConflict(db.db, probe.id, SID_MAIN)
    expect(recovering?.primary).toMatchObject({ id: holder.id, kind: 'pending_recovery' })
    expect(recovering?.detail).toContain('待恢复')
    expect(openSegmentsFor(db, SID_MAIN)).toHaveLength(1)
  })

  it('keeps pending recovery blocking even when the holder is also bound to the session', () => {
    const { db, project, root } = setupDb()
    const owner = addNode(db, root, 'n-owner', 'Owner')
    clearSegments(db, owner.id)
    setNodeState(db, owner.id, 'stopped', SID_MAIN)
    insertSegment(db, owner, SID_MAIN, 100, 200)
    const holder = addNode(db, root, 'n-holder', 'RecoveryBound')
    clearSegments(db, holder.id)
    setNodeState(db, holder.id, 'stopped', SID_MAIN)
    insertSegment(db, holder, SID_MAIN, 200)
    addPendingRecovery(db, project.id, holder, SID_MAIN)

    const conflict = describeSessionOwnerConflict(db.db, owner.id, SID_MAIN)
    expect(conflict?.primary).toMatchObject({ id: holder.id, has_pending_recovery: true })
    expect(conflict?.detail).toContain('状态：stopped')
    expect(openSegmentsFor(db, SID_MAIN)).toEqual([{ node_id: holder.id, ended_at: null }])
    expect(claimNodeSession(db, owner.id, SID_MAIN)).toMatchObject({
      ok: false,
      reason: 'claimed',
      holder: { id: holder.id },
    })
  })

  it('treats an active binding as a real conflict and keeps pending recovery blocking over earliest self', () => {
    const { db, project, root } = setupDb()
    const owner = addNode(db, root, 'n-owner', 'Owner')
    clearSegments(db, owner.id)
    setNodeState(db, owner.id, 'stopped', SID_MAIN)
    insertSegment(db, owner, SID_MAIN, 100, 200)
    const active = addNode(db, root, 'n-active', 'ActiveHolder')
    clearSegments(db, active.id)
    setNodeState(db, active.id, 'running', SID_MAIN)
    insertSegment(db, active, SID_MAIN, 300)
    const conflict = describeSessionOwnerConflict(db.db, owner.id, SID_MAIN)
    expect(conflict?.primary).toMatchObject({ id: active.id, kind: 'active_binding' })
    expect(conflict?.detail).toBe(
      'Conflict Project / Main Task / ActiveHolder (n-active) · 状态：running · 活跃绑定'
    )
    expect(openSegmentsFor(db, SID_MAIN)).toHaveLength(1)

    clearSegments(db, active.id)
    setNodeState(db, active.id, 'stopped', null)
    const recovering = addNode(db, root, 'n-recover', 'Recovering')
    clearSegments(db, recovering.id)
    setNodeState(db, recovering.id, 'stopped', null)
    addPendingRecovery(db, project.id, recovering, SID_MAIN)
    const pending = describeSessionOwnerConflict(db.db, owner.id, SID_MAIN)
    expect(pending?.primary).toMatchObject({ id: recovering.id, kind: 'pending_recovery' })
    expect(pending?.detail).toContain('状态：stopped · 待恢复')
  })

  it('filters the earliest owner fingerprint to legal owners only', () => {
    const { db, root } = setupDb()
    const owner = addNode(db, root, 'n-owner', 'Owner')
    clearSegments(db, owner.id)
    setNodeState(db, owner.id, 'stopped', SID_MAIN)
    insertSegment(db, owner, SID_MAIN, 500, 600)
    const rebound = addNode(db, root, 'n-rebound', 'Rebound')
    clearSegments(db, rebound.id)
    setNodeState(db, rebound.id, 'stopped', SID_OTHER)
    insertSegment(db, rebound, SID_MAIN, 1, 2)
    const peer = addNode(db, root, 'n-peer', 'Peer')
    clearSegments(db, peer.id)
    setNodeState(db, peer.id, 'stopped', SID_MAIN)
    insertSegment(db, peer, SID_MAIN, 1000)

    expect(describeSessionOwnerConflict(db.db, owner.id, SID_MAIN)).toBeNull()
    expect(listSessionSegments(db.db, peer.id)[0]?.ended_at).toBeNull()
    expect(claimNodeSession(db, owner.id, SID_MAIN)).toEqual({ ok: true, changed: false })
    expect(listSessionSegments(db.db, peer.id)[0]?.ended_at).not.toBeNull()
  })

  it('uses MAX(started_at, now) for reaped segments without refreshing closed ones', () => {
    const { db, root } = setupDb()
    const owner = addNode(db, root, 'n-owner', 'Owner')
    clearSegments(db, owner.id)
    setNodeState(db, owner.id, 'stopped', SID_MAIN)
    const holder = addNode(db, root, 'n-holder', 'Holder')
    clearSegments(db, holder.id)
    setNodeState(db, holder.id, 'stopped', null)
    insertSegment(db, holder, SID_MAIN, 9000)

    expect(reapZombieOpenSegments(db.db, SID_MAIN, 5000)).toBe(1)
    expect(listSessionSegments(db.db, holder.id)[0]?.ended_at).toBe(9000)
    expect(reapZombieOpenSegments(db.db, SID_MAIN, 6000)).toBe(0)
    expect(listSessionSegments(db.db, holder.id)[0]?.ended_at).toBe(9000)
  })

  it('does not close bound open segments during clear, handoff, or fresh-start transients', () => {
    const { db, root } = setupDb()
    const node = addNode(db, root, 'n-bound', 'Bound')
    clearSegments(db, node.id)
    setNodeState(db, node.id, 'idle', SID_MAIN)
    ensureNodeSessionSegment(db.db, { ...node, session_id: SID_MAIN, status: 'idle' }, 1000)
    expect(openSegmentsFor(db, SID_MAIN)).toHaveLength(1)
    expect(closeForeignOpenSegments(db.db, node.id, 2000)).toBe(0)
    expect(openSegmentsFor(db, SID_MAIN)).toHaveLength(1)
    expect(describeSessionOwnerConflict(db.db, node.id, SID_MAIN)).toBeNull()
    expect(openSegmentsFor(db, SID_MAIN)).toHaveLength(1)
  })
})
