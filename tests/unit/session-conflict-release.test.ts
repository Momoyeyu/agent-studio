import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dispatchRpc } from '../../src/kernel/control-rpc.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { syncBoundSessionSegment } from '../../src/kernel/db-session-segments.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'
import type { AgentNode, Project } from '../../src/shared/types.ts'

const SID = '11111111-1111-4111-8111-111111111111'
const SID_OTHER = '22222222-2222-4222-8222-222222222222'
const dirs: string[] = []
const dbs: StudioDb[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const db of dbs.splice(0)) {
    try {
      db.close()
    } catch {
      // Already closed.
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const nodeBase = (id: string, taskId: string, parentId: string | null, cwd: string): AgentNode => ({
  id,
  task_id: taskId,
  parent_id: parentId,
  name: id,
  role: parentId ? 'worker' : 'leader',
  emoji: null,
  preset_id: 'claude',
  model: null,
  mode: 'default',
  startup_command: null,
  cwd,
  status: 'stopped',
  session_id: null,
  sort_order: 0,
  unread_count: 0,
  last_active_at: null,
  exit_code: null,
  created_at: 1000,
  updated_at: 1000,
})

const addTask = (db: StudioDb, project: Project, taskId: string, rootId: string, name: string) => {
  const root = { ...nodeBase(rootId, taskId, null, project.root_dir), name }
  db.insertTaskWithRoot(
    {
      id: taskId,
      project_id: project.id,
      name: `${name} Task`,
      root_node_id: root.id,
      created_at: 1000,
      updated_at: 1000,
    },
    root,
    `token-${rootId}`
  )
  return root
}

const addNode = (db: StudioDb, root: AgentNode, id: string, name: string): AgentNode =>
  db.createNode({
    ...nodeBase(id, root.task_id, root.id, root.cwd),
    name,
    last_active_at: null,
    exit_code: null,
  }).node

let segmentSeq = 0
const addSegment = (db: StudioDb, node: AgentNode, sessionId: string | null, startedAt: number) => {
  segmentSeq += 1
  db.db.prepare('DELETE FROM node_session_segments WHERE node_id = ?').run(node.id)
  db.db
    .prepare(
      `INSERT INTO node_session_segments (id, node_id, task_id, seq, kind, preset_id, session_id, cwd, started_at, ended_at)
       VALUES (?, ?, ?, ?, 'resume', 'claude', ?, ?, ?, NULL)`
    )
    .run(`seg-rel-${segmentSeq}`, node.id, node.task_id, segmentSeq, sessionId, node.cwd, startedAt)
}

const addRecovery = (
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

const setNode = (
  db: StudioDb,
  node: AgentNode,
  patch: {
    status: string
    session_id: string | null
    issue?: string | null
    detail?: string | null
  }
) => {
  db.db
    .prepare(
      'UPDATE nodes SET status = ?, session_id = ?, session_issue = ?, session_issue_detail = ? WHERE id = ?'
    )
    .run(patch.status, patch.session_id, patch.issue ?? null, patch.detail ?? null, node.id)
}

const setup = () => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-conflict-release-'))
  dirs.push(dir)
  const db = new StudioDb(':memory:')
  dbs.push(db)
  const project = db.createProject({ name: 'Release Project', root_dir: dir })
  const root = addTask(db, project, 'task-release', 'n-root', 'Release')
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  const live = new Set<string>()
  const started: string[] = []
  const stopped: string[] = []
  pty.start = vi.fn(async (id: string) => {
    started.push(id)
    live.add(id)
  })
  pty.stop = vi.fn(async (id: string) => {
    stopped.push(id)
    live.delete(id)
    db.updateNode(id, { status: 'stopped' })
  })
  pty.isLive = (id: string) => live.has(id)
  pty.isStopping = vi.fn(() => false)
  const emitted: string[] = []
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: (taskId) => emitted.push(taskId),
    presets: () => {},
  })
  const rpc = (body: Record<string, unknown>, isMaster = true) =>
    dispatchRpc(
      'node.releaseSessionConflict',
      body,
      isMaster ? { isMaster: true, node: null } : { isMaster: false, node: root },
      { service, broadcast: () => {} }
    )
  return { db, project, root, pty, live, service, started, stopped, emitted, rpc }
}

describe('K5 releaseSessionConflict RPC and service', () => {
  it('enforces master-only access and validates preconditions without side effects', async () => {
    const { db, root, pty, started, stopped, emitted, rpc } = setup()
    const target = addNode(db, root, 'n-target', 'Target')
    setNode(db, target, { status: 'stopped', session_id: SID, issue: 'owner_conflict' })

    await expect(rpc({ task_id: root.task_id, target: target.id }, false)).rejects.toThrow(
      /master permissions/
    )
    await expect(rpc({ target: target.id })).rejects.toThrow('task_id is required')
    await expect(rpc({ task_id: root.task_id, target: 'missing' })).rejects.toThrow('Unknown node')
    expect(pty.start).not.toHaveBeenCalled()
    expect(pty.stop).not.toHaveBeenCalled()

    const normal = addNode(db, root, 'n-normal', 'Normal')
    setNode(db, normal, { status: 'stopped', session_id: SID })
    await expect(rpc({ task_id: root.task_id, target: normal.id })).rejects.toThrow(
      '不是会话归属冲突'
    )
    const unbound = addNode(db, root, 'n-unbound', 'Unbound')
    setNode(db, unbound, { status: 'stopped', session_id: null, issue: 'owner_conflict' })
    await expect(rpc({ task_id: root.task_id, target: unbound.id })).rejects.toThrow('未绑定会话')
    expect(started).toEqual([])
    expect(stopped).toEqual([])
    expect(emitted).toEqual([])
  })

  it('releases stopped, pending-recovery, and zombie holders across tasks and starts the target', async () => {
    const { db, project, root, pty, service, started, stopped, emitted } = setup()
    const otherRoot = addTask(db, project, 'task-other', 'n-other-root', 'Other')
    const thirdRoot = addTask(db, project, 'task-third', 'n-third-root', 'Third')
    const target = addNode(db, root, 'n-target', 'Target')
    setNode(db, target, {
      status: 'stopped',
      session_id: SID,
      issue: 'owner_conflict',
      detail: 'legacy detail',
    })
    addSegment(db, target, SID, 100)
    db.db
      .prepare('UPDATE node_session_segments SET ended_at = 200 WHERE node_id = ?')
      .run(target.id)
    const stoppedHolder = addNode(db, otherRoot, 'n-stopped-holder', 'Stopped Holder')
    setNode(db, stoppedHolder, {
      status: 'stopped',
      session_id: SID,
      issue: 'owner_conflict',
      detail: 'stale holder issue',
    })
    addSegment(db, stoppedHolder, SID, 1500)
    addRecovery(db, project.id, stoppedHolder, SID)
    const recoveryHolder = addNode(db, thirdRoot, 'n-recovery-holder', 'Recovery Holder')
    setNode(db, recoveryHolder, { status: 'stopped', session_id: null })
    addRecovery(db, project.id, recoveryHolder, SID)
    const unrelated = addNode(db, thirdRoot, 'n-unrelated', 'Unrelated')
    setNode(db, unrelated, { status: 'running', session_id: SID_OTHER })
    addSegment(db, unrelated, SID_OTHER, 1200)
    addRecovery(db, project.id, unrelated, SID_OTHER)

    const result = await service.releaseSessionConflict(root.task_id, target.id)
    expect(result).toMatchObject({ id: target.id, session_issue: null, session_issue_detail: null })
    expect(result.session_id).toBe(SID)
    expect(started).toEqual([target.id])
    expect(stopped).toEqual([])
    expect(pty.isLive(target.id)).toBe(true)

    expect(db.getNode(stoppedHolder.id)).toMatchObject({
      session_id: null,
      status: 'stopped',
      session_issue: null,
      session_issue_detail: null,
    })
    expect(db.getNode(recoveryHolder.id)?.session_id).toBeNull()
    expect(db.getRecoveryEntry(stoppedHolder.id)?.session_id).toBeNull()
    expect(db.getRecoveryEntry(recoveryHolder.id)?.session_id).toBeNull()
    const stoppedSegment = db.db
      .prepare('SELECT ended_at FROM node_session_segments WHERE node_id = ? AND session_id = ?')
      .get(stoppedHolder.id, SID) as { ended_at: number | null }
    expect(stoppedSegment.ended_at).not.toBeNull()
    syncBoundSessionSegment(db.db, target.id, SID, 'starting')
    const openForTarget = db.db
      .prepare(
        'SELECT node_id, ended_at FROM node_session_segments WHERE session_id = ? AND ended_at IS NULL'
      )
      .all(SID) as Array<{ node_id: string; ended_at: number | null }>
    expect(openForTarget).toEqual([{ node_id: target.id, ended_at: null }])

    expect(db.getNode(unrelated.id)?.session_id).toBe(SID_OTHER)
    expect(db.getRecoveryEntry(unrelated.id)?.session_id).toBe(SID_OTHER)
    const unrelatedSegment = db.db
      .prepare('SELECT ended_at FROM node_session_segments WHERE node_id = ? AND session_id = ?')
      .get(unrelated.id, SID_OTHER) as { ended_at: number | null }
    expect(unrelatedSegment.ended_at).toBeNull()
    expect(emitted).toEqual(
      expect.arrayContaining([root.task_id, otherRoot.task_id, thirdRoot.task_id])
    )
  })

  it('stops only the active holder bound to the conflicted session', async () => {
    const { db, project, root, pty, live, started, stopped, emitted } = setup()
    const otherRoot = addTask(db, project, 'task-other', 'n-other-root', 'Other')
    const target = addNode(db, root, 'n-target', 'Target')
    setNode(db, target, {
      status: 'stopped',
      session_id: SID,
      issue: 'owner_conflict',
      detail: 'legacy',
    })
    const activeHolder = addNode(db, otherRoot, 'n-active-holder', 'Active Holder')
    setNode(db, activeHolder, { status: 'running', session_id: SID })
    addSegment(db, activeHolder, SID, 1000)
    const unrelated = addNode(db, otherRoot, 'n-unrelated', 'Unrelated')
    setNode(db, unrelated, { status: 'running', session_id: SID_OTHER })
    addSegment(db, unrelated, SID_OTHER, 900)
    const openOnly = addNode(db, otherRoot, 'n-open-only', 'Open Only')
    setNode(db, openOnly, { status: 'stopped', session_id: null })
    addRecovery(db, project.id, openOnly, SID)
    live.add(unrelated.id)

    const released = await dispatchRpc(
      'node.releaseSessionConflict',
      { task_id: root.task_id, target: target.id },
      { isMaster: true, node: null },
      {
        service: new StudioService(db, pty, {
          projects: () => {},
          tasks: () => {},
          nodes: (taskId) => emitted.push(taskId),
          presets: () => {},
        }),
        broadcast: () => {},
      }
    )
    expect(released).toMatchObject({ id: target.id, session_issue: null })
    expect(stopped).toEqual([activeHolder.id])
    expect(started).toEqual([target.id])
    expect(db.getNode(activeHolder.id)).toMatchObject({ session_id: null, status: 'stopped' })
    const activeSegment = db.db
      .prepare('SELECT ended_at FROM node_session_segments WHERE node_id = ? AND session_id = ?')
      .get(activeHolder.id, SID) as { ended_at: number | null }
    expect(activeSegment.ended_at).not.toBeNull()
    expect(db.getNode(unrelated.id)).toMatchObject({ session_id: SID_OTHER, status: 'running' })
    expect(stopped).not.toContain(unrelated.id)
    expect(stopped).not.toContain(openOnly.id)
    expect(db.getNode(openOnly.id)?.session_id).toBeNull()
    expect(db.getRecoveryEntry(openOnly.id)?.session_id).toBeNull()
  })
})
