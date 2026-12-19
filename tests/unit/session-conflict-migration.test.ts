import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const SID1 = '11111111-1111-4111-8111-111111111111'
const SID2 = '22222222-2222-4222-8222-222222222222'
const SID3 = '33333333-3333-4333-8333-333333333333'
const SID4 = '44444444-4444-4444-8444-444444444444'
const SID5 = '55555555-5555-4555-8555-555555555555'
const SID6 = '66666666-6666-4666-8666-666666666666'
const SID7 = '77777777-7777-4777-8777-777777777777'
const SID8 = '88888888-8888-4888-8888-888888888888'
const SID9 = '99999999-9999-4999-8999-999999999999'
const SID10 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SID_OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const SID4B = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const SID11 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const SID13 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const SID14 = 'ffffffff-ffff-4fff-8fff-ffffffffffff'

const dirs: string[] = []
const dbs: StudioDb[] = []

afterEach(() => {
  for (const db of dbs.splice(0)) {
    try {
      db.close()
    } catch {
      // Already closed.
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const baseNode = (id: string, taskId: string, parentId: string | null, cwd: string): AgentNode => ({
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

interface SnapshotRow {
  [key: string]: unknown
}

const snapshot = (path: string) => {
  const raw = new DatabaseSync(path, { readOnly: true })
  try {
    const nodes = raw.prepare('SELECT * FROM nodes ORDER BY id').all() as unknown as SnapshotRow[]
    const segments = raw
      .prepare('SELECT * FROM node_session_segments ORDER BY id')
      .all() as unknown as SnapshotRow[]
    return { nodes, segments }
  } finally {
    raw.close()
  }
}

const changedFields = (before: SnapshotRow[], after: SnapshotRow[]) => {
  const beforeById = new Map(before.map((row) => [String(row.id), row]))
  const changed = new Map<string, string[]>()
  for (const row of after) {
    const id = String(row.id)
    const previous = beforeById.get(id)
    if (!previous) {
      changed.set(id, ['<added>'])
      continue
    }
    const fields = Object.keys(row).filter((key) => previous[key] !== row[key])
    if (fields.length > 0) changed.set(id, fields)
  }
  for (const id of beforeById.keys()) {
    if (!after.some((row) => String(row.id) === id)) changed.set(id, ['<deleted>'])
  }
  return changed
}

const seedPollutedDb = () => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-conflict-mig-'))
  dirs.push(dir)
  const path = join(dir, 'studio.db')
  const taskId = 'task-mig'
  const projectId = 'project-mig'
  const nodeIds = [
    'n-owner1',
    'n-holder1',
    'n-owner2',
    'n-holder2',
    'n-owner3',
    'n-holder3',
    'n-owner4',
    'n-holder4',
    'n-owner4b',
    'n-holder4b',
    'n-holder5',
    'n-owner6a',
    'n-owner6b',
    'n-holder6',
    'n-bound7',
    'n-nullseg8',
    'n-owner8',
    'n-active8',
    'n-owner9',
    'n-otherissue',
    'n-owner11',
    'n-other11',
    'n-owner12',
    'n-owner13',
    'n-holder13',
    'n-owner14',
    'n-holder14',
  ]
  const db = new StudioDb(path)
  try {
    const project = db.createProject({ name: 'Migration Project', root_dir: dir })
    const root = baseNode('n-root', taskId, null, dir)
    db.insertTaskWithRoot(
      {
        id: taskId,
        project_id: project.id,
        name: 'Migration Task',
        root_node_id: root.id,
        created_at: 1000,
        updated_at: 1000,
      },
      root,
      'token-mig'
    )
    for (const id of nodeIds) {
      db.createNode({
        ...baseNode(id, taskId, root.id, dir),
        last_active_at: null,
        exit_code: null,
      })
    }
  } finally {
    db.close()
  }

  const raw = new DatabaseSync(path)
  try {
    raw.exec('DELETE FROM node_session_segments')
    const setNode = (
      id: string,
      status: string,
      sessionId: string | null,
      issue: string | null = null,
      detail: string | null = null
    ) => {
      raw
        .prepare(
          'UPDATE nodes SET status = ?, session_id = ?, session_issue = ?, session_issue_detail = ? WHERE id = ?'
        )
        .run(status, sessionId, issue, detail, id)
    }
    let seq = 0
    const addSegment = (
      id: string,
      nodeId: string,
      sessionId: string | null,
      startedAt: number,
      endedAt: number | null = null
    ) => {
      seq += 1
      raw
        .prepare(
          `INSERT INTO node_session_segments (id, node_id, task_id, seq, kind, preset_id, session_id, cwd, started_at, ended_at)
           VALUES (?, ?, ?, ?, 'resume', 'claude', ?, ?, ?, ?)`
        )
        .run(id, nodeId, taskId, seq, sessionId, dir, startedAt, endedAt)
    }
    const addRecovery = (nodeId: string, name: string, sid: string, state: string) => {
      raw
        .prepare(
          `INSERT INTO recovery_entries (node_id, task_id, project_id, node_name, source, was_status,
            needs_continue, had_interaction, session_id, priority, state, error, captured_at, continued_at, updated_at)
           VALUES (?, ?, ?, ?, 'shutdown', 'idle', 0, 0, ?, 0, ?, NULL, 1000, NULL, 1000)`
        )
        .run(nodeId, taskId, projectId, name, sid, state)
    }

    setNode('n-owner1', 'stopped', SID1, 'owner_conflict', null)
    setNode('n-holder1', 'idle', null)
    addSegment('seg-owner1-closed', 'n-owner1', SID1, 500, 600)
    addSegment('seg-zombie1', 'n-holder1', SID1, 1000)

    setNode('n-owner2', 'stopped', SID2, 'owner_conflict', 'legacy detail')
    setNode('n-holder2', 'stopped', null)
    addSegment('seg-zombie2', 'n-holder2', SID2, 2000)

    setNode('n-owner3', 'stopped', SID3, 'owner_conflict', null)
    setNode('n-holder3', 'idle', SID_OTHER)
    addSegment('seg-holder3-other', 'n-holder3', SID_OTHER, 2500)
    addSegment('seg-zombie3', 'n-holder3', SID3, 3000)

    setNode('n-owner4', 'stopped', SID4, 'owner_conflict', 'keep pending detail')
    setNode('n-holder4', 'stopped', null)
    addSegment('seg-protected4', 'n-holder4', SID4, 4000)
    addRecovery('n-holder4', 'n-holder4', SID4, 'pending')

    setNode('n-owner4b', 'stopped', SID4B, 'owner_conflict', 'keep starting detail')
    setNode('n-holder4b', 'stopped', null)
    addSegment('seg-protected4b', 'n-holder4b', SID4B, 4200)
    addRecovery('n-holder4b', 'n-holder4b', SID4B, 'starting')

    setNode('n-holder5', 'stopped', null)
    addSegment('seg-no-owner5', 'n-holder5', SID5, 5000)

    setNode('n-owner6a', 'stopped', SID6)
    setNode('n-owner6b', 'stopped', SID6)
    setNode('n-holder6', 'stopped', null)
    addSegment('seg-multi6', 'n-holder6', SID6, 6000)

    setNode('n-bound7', 'stopped', SID7)
    addSegment('seg-bound7', 'n-bound7', SID7, 7000)

    setNode('n-nullseg8', 'stopped', null)
    addSegment('seg-null8', 'n-nullseg8', null, 8000)

    setNode('n-owner8', 'stopped', SID8, 'owner_conflict', 'still held detail')
    setNode('n-active8', 'running', SID8)
    addSegment('seg-active8', 'n-active8', SID8, 9000)

    setNode('n-owner9', 'idle', SID9, 'owner_conflict', 'not stopped detail')

    setNode('n-otherissue', 'stopped', SID10, 'missing_transcript', null)

    setNode('n-owner11', 'stopped', SID11, 'owner_conflict', 'stopped peer held')
    setNode('n-other11', 'stopped', SID11)

    setNode('n-owner12', 'stopped', null, 'owner_conflict', 'no session conflict')

    setNode('n-owner13', 'stopped', SID13, 'owner_conflict', 'failed recovery')
    setNode('n-holder13', 'stopped', null)
    addSegment('seg-zombie13', 'n-holder13', SID13, 1300)
    addRecovery('n-holder13', 'n-holder13', SID13, 'failed')

    setNode('n-owner14', 'stopped', SID14, 'owner_conflict', 'other sid recovery')
    setNode('n-holder14', 'stopped', null)
    addSegment('seg-zombie14', 'n-holder14', SID14, 1400)
    addRecovery('n-holder14', 'n-holder14', SID_OTHER, 'pending')
  } finally {
    raw.close()
  }
  return { path }
}

describe('K2 zombie open segment migration', () => {
  it('reaps only conservative zombie segments, clears resolved stopped owner_conflict rows, and is idempotent', () => {
    const { path } = seedPollutedDb()
    const before = snapshot(path)

    const db1 = new StudioDb(path)
    dbs.push(db1)
    db1.close()
    dbs.pop()
    const after1 = snapshot(path)

    const nodeChanges = changedFields(before.nodes, after1.nodes)
    expect([...nodeChanges.keys()].sort()).toEqual([
      'n-owner1',
      'n-owner12',
      'n-owner13',
      'n-owner14',
      'n-owner2',
      'n-owner3',
    ])
    for (const [, fields] of nodeChanges) {
      for (const field of fields) {
        expect(['session_issue', 'session_issue_detail']).toContain(field)
      }
    }
    expect(nodeChanges.get('n-owner2')?.sort()).toEqual(['session_issue', 'session_issue_detail'])
    const segChanges = changedFields(before.segments, after1.segments)
    expect([...segChanges.keys()].sort()).toEqual([
      'seg-zombie1',
      'seg-zombie13',
      'seg-zombie14',
      'seg-zombie2',
      'seg-zombie3',
    ])
    for (const [, fields] of segChanges) expect(fields).toEqual(['ended_at'])
    expect(after1.nodes).toHaveLength(before.nodes.length)
    expect(after1.segments).toHaveLength(before.segments.length)

    const nodeById = new Map(after1.nodes.map((row) => [String(row.id), row]))
    const segById = new Map(after1.segments.map((row) => [String(row.id), row]))
    expect(nodeById.get('n-owner1')).toMatchObject({
      session_issue: null,
      session_issue_detail: null,
    })
    expect(nodeById.get('n-owner2')).toMatchObject({
      session_issue: null,
      session_issue_detail: null,
    })
    expect(nodeById.get('n-owner3')).toMatchObject({
      session_issue: null,
      session_issue_detail: null,
    })
    expect(nodeById.get('n-owner11')).toMatchObject({
      session_issue: 'owner_conflict',
      session_issue_detail: 'stopped peer held',
    })
    expect(nodeById.get('n-owner12')).toMatchObject({
      session_issue: null,
      session_issue_detail: null,
    })
    expect(nodeById.get('n-owner13')).toMatchObject({
      session_issue: null,
      session_issue_detail: null,
    })
    expect(nodeById.get('n-owner14')).toMatchObject({
      session_issue: null,
      session_issue_detail: null,
    })
    expect(nodeById.get('n-owner4')).toMatchObject({
      session_issue: 'owner_conflict',
      session_issue_detail: 'keep pending detail',
    })
    expect(nodeById.get('n-owner4b')).toMatchObject({
      session_issue: 'owner_conflict',
      session_issue_detail: 'keep starting detail',
    })
    expect(nodeById.get('n-owner8')).toMatchObject({
      session_issue: 'owner_conflict',
      session_issue_detail: 'still held detail',
    })
    expect(nodeById.get('n-owner9')).toMatchObject({
      session_issue: 'owner_conflict',
      session_issue_detail: 'not stopped detail',
    })
    expect(nodeById.get('n-otherissue')).toMatchObject({ session_issue: 'missing_transcript' })
    expect(segById.get('seg-owner1-closed')?.ended_at).toBe(600)
    for (const id of [
      'seg-zombie1',
      'seg-zombie13',
      'seg-zombie14',
      'seg-zombie2',
      'seg-zombie3',
    ]) {
      expect(segById.get(id)?.ended_at).not.toBeNull()
    }
    for (const id of [
      'seg-holder3-other',
      'seg-protected4',
      'seg-protected4b',
      'seg-no-owner5',
      'seg-multi6',
      'seg-bound7',
      'seg-null8',
      'seg-active8',
    ]) {
      expect(segById.get(id)?.ended_at, id).toBeNull()
    }

    const db2 = new StudioDb(path)
    dbs.push(db2)
    db2.close()
    dbs.pop()
    const after2 = snapshot(path)
    expect(changedFields(after1.nodes, after2.nodes).size).toBe(0)
    expect(changedFields(after1.segments, after2.segments).size).toBe(0)

    const db3 = new StudioDb(path)
    dbs.push(db3)
    db3.close()
    dbs.pop()
    const after3 = snapshot(path)
    expect(changedFields(after2.nodes, after3.nodes).size).toBe(0)
    expect(changedFields(after2.segments, after3.segments).size).toBe(0)
  })
})
