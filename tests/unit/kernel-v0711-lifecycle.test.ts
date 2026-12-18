import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const insertLegacyNode = (db: StudioDb, dir: string, sessionId: string): void => {
  const project = db.createProject({ name: 'legacy', root_dir: dir })
  db.db
    .prepare(
      "INSERT INTO tasks (id, project_id, name, root_node_id, created_at, updated_at) VALUES ('t-legacy', ?, 'legacy', 'n-legacy', 1, 1)"
    )
    .run(project.id)
  db.db
    .prepare(
      `INSERT INTO nodes (id, task_id, parent_id, name, role, preset_id, mode, cwd, status, session_id, user_stopped, auth_token, created_at, updated_at)
       VALUES ('n-legacy', 't-legacy', NULL, 'legacy', 'worker', 'claude', 'default', ?, 'stopped', ?, 1, 'tok-legacy', 1, 1)`
    )
    .run(dir, sessionId)
}

describe('v0.7.11 kernel manual-stop retirement', () => {
  it('idempotently zeroes legacy user_stopped=1 rows on open while keeping session_id', () => {
    const dir = mkdtempSync(join(tmpdir(), 'studio-v0711-legacy-'))
    tempDirs.push(dir)
    const path = join(dir, 'studio.db')
    const sessionId = '11111111-2222-4333-8444-555555555555'

    let db = new StudioDb(path)
    insertLegacyNode(db, dir, sessionId)
    expect(db.getNode('n-legacy')).toMatchObject({ user_stopped: 1, session_id: sessionId })
    db.close()

    db = new StudioDb(path)
    expect(db.getNode('n-legacy')).toMatchObject({
      user_stopped: 0,
      session_id: sessionId,
      status: 'stopped',
    })
    db.db.prepare("UPDATE nodes SET user_stopped = 1 WHERE id = 'n-legacy'").run()
    db.close()

    db = new StudioDb(path)
    expect(db.getNode('n-legacy')?.user_stopped).toBe(0)
    db.close()

    db = new StudioDb(path)
    expect(db.getNode('n-legacy')).toMatchObject({
      user_stopped: 0,
      session_id: sessionId,
    })
    db.close()
  })
})
