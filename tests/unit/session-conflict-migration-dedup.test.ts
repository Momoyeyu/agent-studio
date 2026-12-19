import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const SID_DUP = '12121212-1212-4212-8212-121212121212'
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

const snapshot = (path: string) => {
  const raw = new DatabaseSync(path, { readOnly: true })
  try {
    return {
      nodes: raw.prepare('SELECT * FROM nodes ORDER BY id').all() as Array<Record<string, unknown>>,
      segments: raw.prepare('SELECT * FROM node_session_segments ORDER BY id').all() as Array<
        Record<string, unknown>
      >,
    }
  } finally {
    raw.close()
  }
}

const changedFields = (
  before: Array<Record<string, unknown>>,
  after: Array<Record<string, unknown>>
) => {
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
  return changed
}

describe('K2 legacy duplicate open segment ordering', () => {
  it('keeps the legally bound owner open segment when legacy dedup sees an earlier zombie open row', () => {
    const dir = mkdtempSync(join(tmpdir(), 'studio-conflict-dup-'))
    dirs.push(dir)
    const path = join(dir, 'studio.db')
    const taskId = 'task-dup'
    const db = new StudioDb(path)
    try {
      const project = db.createProject({ name: 'Dup Project', root_dir: dir })
      const root = baseNode('n-root-dup', taskId, null, dir)
      db.insertTaskWithRoot(
        {
          id: taskId,
          project_id: project.id,
          name: 'Dup Task',
          root_node_id: root.id,
          created_at: 1000,
          updated_at: 1000,
        },
        root,
        'token-dup'
      )
      for (const id of ['n-owner-dup', 'n-zombie-dup']) {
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
      raw.exec('DROP INDEX IF EXISTS idx_node_session_segments_open_session_unique')
      raw
        .prepare("UPDATE nodes SET status = 'stopped', session_id = ? WHERE id = 'n-owner-dup'")
        .run(SID_DUP)
      raw
        .prepare("UPDATE nodes SET status = 'idle', session_id = NULL WHERE id = 'n-zombie-dup'")
        .run()
      const insert = raw.prepare(
        `INSERT INTO node_session_segments (id, node_id, task_id, seq, kind, preset_id, session_id, cwd, started_at, ended_at)
         VALUES (?, ?, ?, ?, 'resume', 'claude', ?, ?, ?, NULL)`
      )
      insert.run('seg-dup-zombie', 'n-zombie-dup', taskId, 1, SID_DUP, dir, 100)
      insert.run('seg-dup-owner', 'n-owner-dup', taskId, 2, SID_DUP, dir, 200)
    } finally {
      raw.close()
    }

    const migrated = new StudioDb(path)
    let first: ReturnType<typeof snapshot>
    try {
      first = snapshot(path)
    } finally {
      migrated.close()
    }
    const openOwner = first.segments
      .filter((row) => row.session_id === SID_DUP && row.ended_at === null)
      .map((row) => String(row.node_id))
    expect(openOwner).toEqual(['n-owner-dup'])
    const zombie = first.segments.find((row) => row.id === 'seg-dup-zombie')
    expect(zombie?.ended_at).not.toBeNull()

    const reopened = new StudioDb(path)
    try {
      const second = snapshot(path)
      expect(changedFields(first.nodes, second.nodes).size).toBe(0)
      expect(changedFields(first.segments, second.segments).size).toBe(0)
    } finally {
      reopened.close()
    }
  })
})
