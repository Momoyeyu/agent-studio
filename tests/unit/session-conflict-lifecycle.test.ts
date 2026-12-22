import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { recordHandoffSegment } from '../../src/kernel/db-handoff-segments.ts'
import { claimNodeSession } from '../../src/kernel/db-session-guard.ts'
import { listSessionSegments } from '../../src/kernel/db-session-segments.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'
import { closeForeignOpenSegments } from '../../src/kernel/session-conflict.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const SID_MAIN = '11111111-1111-4111-8111-111111111111'
const SID_OTHER = '22222222-2222-4222-8222-222222222222'
const SID_EXTRA = '33333333-3333-4333-8333-333333333333'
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

let segmentSeq = 0

const setupDb = (path = ':memory:', cwd = '/tmp/session-conflict-lifecycle') => {
  const db = new StudioDb(path)
  dbs.push(db)
  const project = db.createProject({ name: 'Lifecycle Project', root_dir: cwd })
  const root: AgentNode = {
    id: 'n-root',
    task_id: 'task-life',
    parent_id: null,
    name: 'Lead',
    role: 'leader',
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
  }
  db.insertTaskWithRoot(
    {
      id: root.task_id,
      project_id: project.id,
      name: 'Lifecycle Task',
      root_node_id: root.id,
      created_at: 1000,
      updated_at: 1000,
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

const insertSegment = (
  db: StudioDb,
  node: Pick<AgentNode, 'id' | 'task_id' | 'cwd'>,
  sessionId: string | null,
  startedAt: number
) => {
  segmentSeq += 1
  db.db
    .prepare(
      `INSERT INTO node_session_segments (id, node_id, task_id, seq, kind, preset_id, session_id, cwd, started_at, ended_at)
       VALUES (?, ?, ?, ?, 'resume', 'claude', ?, ?, ?, NULL)`
    )
    .run(
      `seg-life-${segmentSeq}`,
      node.id,
      node.task_id,
      segmentSeq,
      sessionId,
      node.cwd,
      startedAt
    )
}

const addPendingRecovery = (db: StudioDb, projectId: string, node: AgentNode, sid: string) => {
  db.db
    .prepare(
      `INSERT INTO recovery_entries (node_id, task_id, project_id, node_name, source, was_status,
        needs_continue, had_interaction, session_id, priority, state, error, captured_at, continued_at, updated_at)
       VALUES (?, ?, ?, ?, 'shutdown', 'running', 0, 0, ?, 0, 'pending', NULL, 1000, NULL, 1000)`
    )
    .run(node.id, node.task_id, projectId, node.name, sid)
}

describe('K3 open segment lifecycle hygiene', () => {
  it('closeForeignOpenSegments keeps the current binding and protects pending recovery', () => {
    const { db, project, root } = setupDb()
    const node = addNode(db, root, 'n-node', 'Node')
    clearSegments(db, node.id)
    setNodeState(db, node.id, 'stopped', SID_MAIN)
    insertSegment(db, node, SID_MAIN, 100)
    insertSegment(db, node, SID_OTHER, 200)
    expect(closeForeignOpenSegments(db.db, node.id, 5000)).toBe(1)
    expect(listSessionSegments(db.db, node.id)).toEqual([
      expect.objectContaining({ session_id: SID_MAIN, ended_at: null }),
      expect.objectContaining({ session_id: SID_OTHER, ended_at: 5000 }),
    ])

    clearSegments(db, node.id)
    setNodeState(db, node.id, 'stopped', null)
    insertSegment(db, node, SID_EXTRA, 100)
    addPendingRecovery(db, project.id, node, SID_EXTRA)
    expect(closeForeignOpenSegments(db.db, node.id, 5000)).toBe(0)
    expect(listSessionSegments(db.db, node.id)[0]?.ended_at).toBeNull()

    setNodeState(db, node.id, 'stopped', SID_OTHER)
    expect(closeForeignOpenSegments(db.db, node.id, 6000)).toBe(1)
    expect(listSessionSegments(db.db, node.id)[0]?.ended_at).toBe(6000)
  })

  it('claimNodeSession(/clear-like rebind) closes the previous open segment within the unique index', () => {
    const { db, root } = setupDb()
    const node = addNode(db, root, 'n-clear', 'ClearNode')
    clearSegments(db, node.id)
    setNodeState(db, node.id, 'stopped', SID_MAIN)
    insertSegment(db, node, SID_MAIN, 100)
    expect(claimNodeSession(db, node.id, SID_OTHER)).toEqual({ ok: true, changed: true })
    expect(db.getNode(node.id)?.session_id).toBe(SID_OTHER)
    const segments = listSessionSegments(db.db, node.id)
    expect(segments.find((segment) => segment.session_id === SID_MAIN)?.ended_at).not.toBeNull()
    const open = segments.filter((segment) => segment.ended_at === null)
    expect(open).toHaveLength(1)
    expect(open[0]?.session_id).toBe(SID_OTHER)
  })

  it('closes all prior open segments when recording a handoff segment', () => {
    const { db, root } = setupDb()
    const node = addNode(db, root, 'n-handoff', 'Handoff')
    clearSegments(db, node.id)
    insertSegment(db, node, SID_MAIN, 100)
    insertSegment(db, node, SID_OTHER, 200)
    insertSegment(db, node, null, 300)
    setNodeState(db, node.id, 'stopped', null)
    const next = recordHandoffSegment(
      db.db,
      node.id,
      { handoff: false, fromPresetId: 'claude', previousSessionId: SID_MAIN, note: null },
      5000
    )
    expect(next).toMatchObject({ session_id: null, ended_at: null })
    const segments = listSessionSegments(db.db, node.id)
    expect(segments.filter((segment) => segment.ended_at === null)).toHaveLength(1)
    expect(
      segments.filter((segment) => segment.id !== next?.id).every((s) => s.ended_at !== null)
    ).toBe(true)

    const bound = addNode(db, root, 'n-bound-handoff', 'BoundHandoff')
    clearSegments(db, bound.id)
    setNodeState(db, bound.id, 'stopped', SID_MAIN)
    insertSegment(db, bound, SID_MAIN, 100)
    recordHandoffSegment(
      db.db,
      bound.id,
      { handoff: true, fromPresetId: 'claude', previousSessionId: SID_MAIN, note: 'handoff' },
      6000
    )
    const boundSegments = listSessionSegments(db.db, bound.id)
    const boundOpen = boundSegments.filter((segment) => segment.ended_at === null)
    expect(boundOpen).toHaveLength(1)
    expect(boundOpen[0]?.session_id).toBe(SID_MAIN)
  })

  it('real start and stop paths close foreign open segments while preserving bound ones', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'studio-conflict-pty-'))
    dirs.push(dir)
    const { db, project, root } = setupDb(join(dir, 'studio.db'), dir)
    const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
    const proc = {
      pid: 424200 + segmentSeq,
      cols: 80,
      rows: 24,
      process: 'fake-cli',
      handleFlowControl: false,
      onData: () => ({ dispose: () => {} }),
      onExit: () => ({ dispose: () => {} }),
      resize: () => {},
      clear: () => {},
      write: () => {},
      kill: () => {},
      pause: () => {},
      resume: () => {},
    } as unknown as IPty
    ;(
      pty as unknown as {
        processes: { spawn: () => Promise<IPty>; killOrphan: () => void; stop: () => Promise<void> }
      }
    ).processes = {
      spawn: vi.fn(async () => proc),
      killOrphan: vi.fn(),
      stop: vi.fn(async () => undefined),
    }
    const service = new StudioService(db, pty, {
      projects: () => {},
      tasks: () => {},
      nodes: () => {},
      presets: () => {},
    })

    const fresh = addNode(db, root, 'n-fresh', 'Fresh')
    clearSegments(db, fresh.id)
    setNodeState(db, fresh.id, 'stopped', null)
    insertSegment(db, fresh, SID_MAIN, 100)
    await pty.start(fresh.id)
    expect(listSessionSegments(db.db, fresh.id)[0]?.ended_at).not.toBeNull()
    await pty.stop(fresh.id)

    const bound = addNode(db, root, 'n-bound', 'Bound')
    clearSegments(db, bound.id)
    setNodeState(db, bound.id, 'stopped', SID_OTHER)
    insertSegment(db, bound, SID_OTHER, 100)
    await pty.start(bound.id)
    await pty.stop(bound.id)
    expect(listSessionSegments(db.db, bound.id)[0]?.ended_at).toBeNull()
    expect(db.getNode(bound.id)?.session_id).toBe(SID_OTHER)

    const noLive = addNode(db, root, 'n-no-live', 'NoLive')
    clearSegments(db, noLive.id)
    setNodeState(db, noLive.id, 'stopped', null)
    insertSegment(db, noLive, SID_MAIN, 100)
    await pty.stop(noLive.id)
    expect(listSessionSegments(db.db, noLive.id)[0]?.ended_at).not.toBeNull()

    const selected = addNode(db, root, 'n-selected', 'Selected')
    clearSegments(db, selected.id)
    setNodeState(db, selected.id, 'stopped', SID_MAIN)
    insertSegment(db, selected, SID_MAIN, 100)
    db.db
      .prepare(
        `INSERT INTO recovery_entries (node_id, task_id, project_id, node_name, source, was_status,
          needs_continue, had_interaction, session_id, priority, state, error, captured_at, continued_at, updated_at)
         VALUES (?, ?, ?, ?, 'shutdown', 'running', 0, 0, ?, 0, 'pending', NULL, 1000, NULL, 1000)`
      )
      .run(selected.id, selected.task_id, project.id, selected.name, SID_MAIN)
    await service.setNodeSession(root.task_id, selected.id, null, false)
    expect(db.getNode(selected.id)?.session_id).toBeNull()
    const selectedSegments = listSessionSegments(db.db, selected.id)
    expect(
      selectedSegments.some(
        (segment) => segment.session_id === SID_MAIN && segment.ended_at === null
      )
    ).toBe(false)
    expect(
      selectedSegments.some((segment) => segment.session_id === null && segment.ended_at === null)
    ).toBe(true)
    const selectedRecovery = db.db
      .prepare('SELECT session_id FROM recovery_entries WHERE node_id = ?')
      .get(selected.id) as { session_id: string | null }
    expect(selectedRecovery.session_id).toBeNull()
    await pty.stopAll({ permanent: true })
  })
})
