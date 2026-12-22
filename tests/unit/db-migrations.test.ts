import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import type { Task } from '../../src/shared/types.ts'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const seedLegacyDb = (dbPath: string) => {
  const raw = new DatabaseSync(dbPath)
  raw.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, root_dir TEXT NOT NULL, emoji TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, name TEXT NOT NULL, root_node_id TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE nodes (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      parent_id TEXT REFERENCES nodes(id),
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('leader', 'worker')),
      emoji TEXT,
      preset_id TEXT NOT NULL,
      model TEXT,
      mode TEXT NOT NULL DEFAULT 'default',
      cwd TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'stopped',
      session_id TEXT,
      unread_count INTEGER NOT NULL DEFAULT 0,
      last_active_at INTEGER,
      exit_code INTEGER,
      auth_token TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(task_id, name)
    );
    CREATE TABLE reports (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      node_id TEXT NOT NULL,
      node_name TEXT NOT NULL,
      preset_id TEXT,
      emoji TEXT,
      title TEXT,
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    INSERT INTO projects VALUES ('p1', 'legacy', '/tmp/legacy', NULL, 1, 1);
    INSERT INTO tasks VALUES ('t1', 'p1', 'legacy-task', 'root', 1, 1);
    INSERT INTO nodes (id, task_id, parent_id, name, role, preset_id, cwd, auth_token, created_at, updated_at) VALUES
      ('root',  't1', NULL,   'boss',   'leader', 'claude', '/tmp/legacy', 'tok', 100, 100),
      ('child-b', 't1', 'root', 'beta', 'worker', 'claude', '/tmp/legacy', 'tok', 300, 300),
      ('child-a', 't1', 'root', 'alpha', 'worker', 'codex', '/tmp/legacy', 'tok', 200, 200),
      ('grand', 't1', 'child-a', 'leaf', 'worker', 'codex', '/tmp/legacy', 'tok', 400, 400);
    INSERT INTO reports (id, task_id, node_id, node_name, body, created_at) VALUES
      ('r1', 't1', 'root', 'boss', 'leader report', 1),
      ('r2', 't1', 'gone', 'deleted-worker', 'orphan report', 2);
  `)
  raw.close()
}

describe('StudioDb legacy schema migrations', () => {
  it.each([
    { version: '0.8.8', pinnedAt: null },
    { version: '0.8.9', pinnedAt: 25 },
  ])('upgrades the $version task schema and preserves task data on reopen', ({
    version,
    pinnedAt,
  }) => {
    const dir = mkdtempSync(join(tmpdir(), 'studio-task-state-migration-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'legacy.db')
    const seed = new StudioDb(dbPath)
    const cwd = join(dir, 'project')
    const storage = join(dir, 'original-task-storage')
    const root = { id: 'root', task_id: 't1', cwd, session_id: 'existing-session' }
    let task: Task
    try {
      const project = seed.createProject({ name: `${version} project`, directories: [cwd] })
      task = {
        id: root.task_id,
        project_id: project.id,
        storage_dir: storage,
        root_node_id: root.id,
        name: 'Existing task',
        pinned_at: pinnedAt,
        archived_at: null,
        created_at: 10,
        updated_at: 20,
      }
      seed.db
        .prepare(
          `INSERT INTO tasks (id, project_id, storage_dir, root_node_id, name, pinned_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 10, 20)`
        )
        .run(task.id, task.project_id, storage, root.id, task.name, pinnedAt)
      seed.db
        .prepare(
          `INSERT INTO nodes (id, task_id, name, role, preset_id, cwd, session_id, auth_token, created_at, updated_at)
           VALUES (?, ?, 'root', 'worker', 'claude', ?, ?, 'tok', 10, 20)`
        )
        .run(root.id, root.task_id, cwd, root.session_id)
      // Recreate each release's tasks table layout while retaining its related tables.
      seed.db.exec('ALTER TABLE tasks DROP COLUMN archived_at')
      if (version === '0.8.8') seed.db.exec('ALTER TABLE tasks DROP COLUMN pinned_at')
    } finally {
      seed.close()
    }

    const upgraded = new StudioDb(dbPath)
    let archived: Task
    try {
      expect(
        upgraded.db
          .prepare(
            `SELECT name, type, "notnull" FROM pragma_table_info('tasks')
             WHERE name IN ('archived_at', 'pinned_at') ORDER BY name`
          )
          .all()
      ).toEqual([
        { name: 'archived_at', type: 'INTEGER', notnull: 0 },
        { name: 'pinned_at', type: 'INTEGER', notnull: 0 },
      ])
      expect(upgraded.getTask(task.id)).toEqual(task)
      expect(upgraded.getNode(root.id)).toMatchObject(root)
      const pinned = upgraded.setTaskPinned(task.id, true)
      expect(pinned).toEqual({
        ...task,
        pinned_at: pinnedAt ?? expect.any(Number),
        updated_at: expect.any(Number),
      })
      archived = upgraded.setTaskArchived(task.id, true)
      expect(archived).toEqual({
        ...pinned,
        archived_at: expect.any(Number),
        updated_at: expect.any(Number),
      })
    } finally {
      upgraded.close()
    }

    const reopened = new StudioDb(dbPath)
    try {
      expect(reopened.listTasks()).toEqual([archived])
      expect(reopened.listNodes(task.id)).toMatchObject([root])
      expect(reopened.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      reopened.close()
    }
  })

  it('freezes legacy task paths and managed repositories before project scope can change', () => {
    const dir = mkdtempSync(join(tmpdir(), 'studio-project-task-migration-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'legacy.db')
    seedLegacyDb(dbPath)
    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      ALTER TABLE nodes ADD COLUMN worktree_managed INTEGER;
      ALTER TABLE nodes ADD COLUMN worktree_branch TEXT;
      UPDATE nodes SET worktree_managed = 1, worktree_branch = 'studio/legacy/child',
        session_id = 'legacy-session', status = 'idle'
        WHERE id = 'child-a';
      CREATE TABLE recovery_entries (
        node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL, project_id TEXT NOT NULL, node_name TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'shutdown', was_status TEXT NOT NULL,
        needs_continue INTEGER NOT NULL DEFAULT 0, had_interaction INTEGER NOT NULL DEFAULT 0,
        session_id TEXT, priority INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'pending',
        error TEXT, captured_at INTEGER NOT NULL, continued_at INTEGER, updated_at INTEGER NOT NULL
      );
      INSERT INTO recovery_entries (node_id, task_id, project_id, node_name, was_status, session_id, captured_at, updated_at)
      VALUES ('child-a', 't1', 'p1', 'alpha', 'idle', 'legacy-session', 1, 1);
      CREATE TABLE node_drafts (
        node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL, content TEXT NOT NULL, updated_at INTEGER NOT NULL
      );
    `)
    raw
      .prepare('INSERT INTO node_drafts VALUES (?, ?, ?, ?)')
      .run('child-a', 't1', 'keep this draft', Date.now())
    raw.close()
    const legacyStorage = join('/tmp/legacy', '.agent-studio', 'tasks', 't1')

    const upgraded = new StudioDb(dbPath)
    try {
      expect(upgraded.getProject('p1')).toMatchObject({
        directories: ['/tmp/legacy'],
        root_dir: '/tmp/legacy',
      })
      expect(upgraded.getTask('t1')?.storage_dir).toBe(legacyStorage)
      expect(upgraded.getNode('child-a')).toMatchObject({
        worktree_managed: true,
        worktree_repo_root: '/tmp/legacy',
        session_id: 'legacy-session',
      })
      expect(upgraded.listUserReports('t1')).toHaveLength(2)
      expect(upgraded.getRecoveryEntry('child-a')?.project_id).toBe('p1')
      const destination = upgraded.createProject({ name: 'Destination', directories: [] })
      upgraded.moveTask('t1', destination.id)
      upgraded.deleteProject('p1')
      upgraded.deleteProject(destination.id)
      expect(upgraded.listTasks(null).map((task) => task.id)).toEqual(['t1'])
      expect(upgraded.db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
      expect(upgraded.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      upgraded.close()
    }

    const reopened = new StudioDb(dbPath, { resetActiveStatuses: true })
    try {
      expect(reopened.getTask('t1')).toMatchObject({ project_id: null, storage_dir: legacyStorage })
      expect(reopened.listNodes('t1')).toHaveLength(4)
      expect(reopened.getRecoveryEntry('child-a')).toMatchObject({
        project_id: null,
        session_id: 'legacy-session',
      })
      expect(reopened.getNode('child-a')).toMatchObject({
        worktree_repo_root: '/tmp/legacy',
        session_id: 'legacy-session',
      })
      expect(
        reopened.db.prepare("SELECT content FROM node_drafts WHERE node_id = 'child-a'").get()
      ).toEqual({ content: 'keep this draft' })
      expect(reopened.listUserReports('t1')).toHaveLength(2)
      expect(reopened.db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
      expect(reopened.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      reopened.close()
    }
  })

  it('preserves columns already present on a legacy node table when rebuilding its foreign key', () => {
    const dir = mkdtempSync(join(tmpdir(), 'studio-migrate-partial-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'legacy.db')
    seedLegacyDb(dbPath)
    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      ALTER TABLE nodes ADD COLUMN startup_command TEXT;
      ALTER TABLE nodes ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE nodes ADD COLUMN worktree_branch TEXT;
      UPDATE nodes SET startup_command = 'claude', sort_order = 42, worktree_branch = 'work'
      WHERE id = 'child-a';
    `)
    raw.close()

    for (let pass = 0; pass < 2; pass += 1) {
      const db = new StudioDb(dbPath)
      try {
        expect(db.getNode('child-a')).toMatchObject({
          startup_command: 'claude',
          sort_order: 42,
          worktree_branch: 'work',
        })
        expect(db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      } finally {
        db.close()
      }
    }
  })

  it('upgrades pre-cascade databases, backfills sort_order and report roles, cascades parent deletes, and is idempotent on reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'studio-migrate-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'legacy.db')
    seedLegacyDb(dbPath)

    for (const pass of [1, 2]) {
      const db = new StudioDb(dbPath)
      try {
        expect(db.db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
        expect(db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

        const fks = db.db.prepare('PRAGMA foreign_key_list(nodes)').all() as Array<{
          from: string
          on_delete: string
        }>
        expect(fks.find((fk) => fk.from === 'parent_id')?.on_delete).toBe('CASCADE')

        const cols = (
          db.db.prepare('PRAGMA table_info(nodes)').all() as Array<{ name: string }>
        ).map((c) => c.name)
        expect(cols).toEqual(
          expect.arrayContaining([
            'startup_command',
            'detected_model',
            'detected_model_source',
            'sort_order',
          ])
        )

        const indexes = (
          db.db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'nodes'")
            .all() as Array<{ name: string }>
        ).map((idx) => idx.name)
        expect(indexes).toEqual(
          expect.arrayContaining([
            'idx_nodes_task_order',
            'idx_nodes_order',
            'idx_nodes_task_name',
            'idx_nodes_parent',
            'idx_nodes_auth_token',
          ])
        )

        const byId = new Map(db.listNodes('t1').map((n) => [n.id, n]))
        expect(byId.get('child-a')?.sort_order).toBe(0)
        expect(byId.get('child-b')?.sort_order).toBe(1)
        expect(byId.get('grand')?.sort_order).toBe(0)

        const reports = db.listUserReports('t1')
        expect(reports.find((r) => r.id === 'r1')?.node_role).toBe('leader')
        expect(reports.find((r) => r.id === 'r2')?.node_role).toBe('worker')
      } finally {
        db.close()
      }
      if (pass === 2) break
    }

    const db = new StudioDb(dbPath)
    try {
      db.db.prepare('DELETE FROM nodes WHERE id = ?').run('root')
      expect(db.listNodes('t1')).toEqual([])
    } finally {
      db.close()
    }
  })
})
