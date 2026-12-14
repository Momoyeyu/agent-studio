import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { resolveTaskDir } from '../../src/kernel/paths.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'

const V063_SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  root_dir TEXT NOT NULL,
  emoji TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  root_node_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  parent_id TEXT REFERENCES nodes(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('leader', 'worker')),
  emoji TEXT,
  preset_id TEXT NOT NULL,
  model TEXT,
  detected_model TEXT,
  detected_model_source TEXT,
  mode TEXT NOT NULL DEFAULT 'default',
  startup_command TEXT,
  cwd TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'stopped',
  session_id TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  unread_count INTEGER NOT NULL DEFAULT 0,
  last_active_at INTEGER,
  exit_code INTEGER,
  auth_token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(task_id, name)
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  from_node_id TEXT,
  to_node_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  delivery TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  delivered_at INTEGER
);
CREATE TABLE IF NOT EXISTS recovery_entries (
  node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  node_name TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'shutdown',
  was_status TEXT NOT NULL,
  needs_continue INTEGER NOT NULL DEFAULT 0,
  had_interaction INTEGER NOT NULL DEFAULT 0,
  session_id TEXT,
  priority INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'pending',
  error TEXT,
  captured_at INTEGER NOT NULL,
  continued_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  node_name TEXT NOT NULL,
  preset_id TEXT,
  emoji TEXT,
  title TEXT,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  node_role TEXT NOT NULL DEFAULT 'worker'
);
CREATE TABLE IF NOT EXISTS report_read_states (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  last_read_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS pending_handoffs (
  node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  prompt TEXT NOT NULL,
  previous_session_id TEXT,
  created_at INTEGER NOT NULL
);
`

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const makeDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

type SeedTable =
  | 'projects'
  | 'tasks'
  | 'nodes'
  | 'messages'
  | 'reports'
  | 'report_read_states'
  | 'recovery_entries'

const seedV063Database = (dbPath: string, rootDir: string, workerCwd: string) => {
  const raw = new DatabaseSync(dbPath)
  raw.exec('PRAGMA foreign_keys = ON;')
  raw.exec(V063_SCHEMA)
  const insert = (table: SeedTable, row: Record<string, string | number | null>) => {
    const cols = Object.keys(row)
    const placeholders = cols.map(() => '?').join(', ')
    raw
      .prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`)
      .run(...Object.values(row))
  }
  insert('projects', {
    id: 'p1',
    name: 'legacy-project',
    root_dir: rootDir,
    emoji: '🚀',
    created_at: 1700000000000,
    updated_at: 1700000000000,
  })
  insert('tasks', {
    id: 't1',
    project_id: 'p1',
    name: 'legacy-task',
    root_node_id: 'n-root',
    created_at: 1700000001000,
    updated_at: 1700000001000,
  })
  insert('nodes', {
    id: 'n-root',
    task_id: 't1',
    parent_id: null,
    name: 'boss',
    role: 'leader',
    emoji: '🧭',
    preset_id: 'claude',
    model: 'claude-sonnet-4-5',
    detected_model: 'claude-sonnet-4-5',
    detected_model_source: 'session',
    mode: 'default',
    cwd: rootDir,
    status: 'idle',
    session_id: 'sess-root-v063',
    sort_order: 0,
    unread_count: 2,
    last_active_at: 1700000002000,
    auth_token: 'tok-root',
    created_at: 1700000001000,
    updated_at: 1700000002000,
  })
  insert('nodes', {
    id: 'n-worker',
    task_id: 't1',
    parent_id: 'n-root',
    name: 'api-worker',
    role: 'worker',
    emoji: '🛠️',
    preset_id: 'codex',
    model: 'gpt-5.1-codex',
    detected_model: 'gpt-5.1-codex',
    detected_model_source: 'config',
    mode: 'bypassPermissions',
    cwd: workerCwd,
    status: 'running',
    session_id: 'sess-worker-v063',
    sort_order: 1,
    unread_count: 7,
    last_active_at: 1700000003000,
    auth_token: 'tok-worker',
    created_at: 1700000001500,
    updated_at: 1700000003000,
  })
  insert('messages', {
    id: 'm1',
    task_id: 't1',
    from_node_id: 'n-root',
    to_node_id: 'n-worker',
    kind: 'send',
    body: 'Build the endpoint',
    delivery: 'delivered',
    created_at: 1700000002000,
    delivered_at: 1700000002100,
  })
  insert('messages', {
    id: 'm2',
    task_id: 't1',
    from_node_id: 'n-worker',
    to_node_id: 'n-root',
    kind: 'report',
    body: 'Endpoint drafted',
    delivery: 'pending',
    created_at: 1700000003000,
  })
  insert('reports', {
    id: 'r1',
    task_id: 't1',
    node_id: 'n-root',
    node_name: 'boss',
    preset_id: 'claude',
    emoji: '🧭',
    title: 'Kickoff',
    body: 'Starting migration',
    created_at: 1700000002000,
    node_role: 'leader',
  })
  insert('reports', {
    id: 'r2',
    task_id: 't1',
    node_id: 'n-worker',
    node_name: 'api-worker',
    preset_id: 'codex',
    emoji: '🛠️',
    title: 'API ready',
    body: '## Done\n- Endpoint passes tests',
    created_at: 1700000003000,
    node_role: 'worker',
  })
  insert('report_read_states', { task_id: 't1', last_read_at: 1700000002500 })
  insert('recovery_entries', {
    node_id: 'n-worker',
    task_id: 't1',
    project_id: 'p1',
    node_name: 'api-worker',
    source: 'shutdown',
    was_status: 'running',
    needs_continue: 1,
    had_interaction: 1,
    session_id: 'sess-worker-v063',
    priority: 10,
    state: 'pending',
    captured_at: 1700000004000,
    updated_at: 1700000004000,
  })
  raw.close()
}

const assertUpgradedState = (db: StudioDb) => {
  expect(
    (db.db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check
  ).toBe('ok')
  expect(db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

  const columns = db.db.prepare('PRAGMA table_info(nodes)').all() as Array<{ name: string }>
  const names = columns.map((c) => c.name)
  for (const col of ['worktree_managed', 'worktree_branch', 'worktree_base']) {
    expect(names).toContain(col)
  }
  const rawRows = db.db
    .prepare(
      'SELECT id, worktree_managed, worktree_branch, worktree_base FROM nodes ORDER BY sort_order'
    )
    .all()
  expect(rawRows).toEqual([
    { id: 'n-root', worktree_managed: null, worktree_branch: null, worktree_base: null },
    { id: 'n-worker', worktree_managed: null, worktree_branch: null, worktree_base: null },
  ])

  const root = db.getNode('n-root')
  expect(root).toMatchObject({
    name: 'boss',
    role: 'leader',
    status: 'idle',
    session_id: 'sess-root-v063',
    unread_count: 2,
    detected_model: 'claude-sonnet-4-5',
    detected_model_source: 'session',
    worktree_managed: null,
    worktree_branch: null,
    worktree_base: null,
  })
  const worker = db.getNode('n-worker')
  expect(worker).toMatchObject({
    name: 'api-worker',
    parent_id: 'n-root',
    role: 'worker',
    status: 'running',
    mode: 'bypassPermissions',
    session_id: 'sess-worker-v063',
    unread_count: 7,
    worktree_managed: null,
    worktree_branch: null,
    worktree_base: null,
  })

  expect(
    db.listMessages('t1', 'n-worker').map((m) => [m.id, m.body, m.delivery, m.delivered_at])
  ).toEqual([['m1', 'Build the endpoint', 'delivered', 1700000002100]])
  expect(
    db.listMessages('t1', 'n-root').map((m) => [m.id, m.body, m.delivery, m.delivered_at])
  ).toEqual([['m2', 'Endpoint drafted', 'pending', null]])
  expect(db.listUserReports('t1').map((r) => [r.id, r.title, r.node_name, r.node_role])).toEqual([
    ['r1', 'Kickoff', 'boss', 'leader'],
    ['r2', 'API ready', 'api-worker', 'worker'],
  ])
  expect(db.getReportsLastReadAt('t1')).toBe(1700000002500)
  expect(db.getRecoveryEntry('n-worker')).toMatchObject({
    node_id: 'n-worker',
    session_id: 'sess-worker-v063',
    was_status: 'running',
    needs_continue: true,
    had_interaction: true,
    state: 'pending',
    priority: 10,
  })
}

describe('v0.6.3 -> v0.7.0 database upgrade contract', () => {
  it('adds nullable worktree columns losslessly and is idempotent across reopens', () => {
    const dir = makeDir('studio-v063-upgrade-')
    const rootDir = join(dir, 'project')
    const workerCwd = join(rootDir, '.agent-studio', 'tasks', 't1', 'worktrees', 'legacy-api')
    mkdirSync(workerCwd, { recursive: true })
    const dbPath = join(dir, 'studio.db')
    seedV063Database(dbPath, rootDir, workerCwd)

    const first = new StudioDb(dbPath)
    try {
      assertUpgradedState(first)
    } finally {
      first.close()
    }

    const second = new StudioDb(dbPath)
    try {
      assertUpgradedState(second)
    } finally {
      second.close()
    }
  })

  it('never removes on-disk directories when deleting upgraded nodes with null worktree fields', async () => {
    const dir = makeDir('studio-v063-delete-')
    const rootDir = join(dir, 'project')
    const taskDir = resolveTaskDir(rootDir, 't1')
    const workerCwd = join(taskDir, 'worktrees', 'legacy-api')
    mkdirSync(join(taskDir, 'logs'), { recursive: true })
    mkdirSync(workerCwd, { recursive: true })
    const workerSentinel = join(workerCwd, 'keep.txt')
    const rootSentinel = join(rootDir, 'notes.md')
    writeFileSync(workerSentinel, 'do not delete\n', 'utf8')
    writeFileSync(rootSentinel, 'project notes\n', 'utf8')
    const dbPath = join(dir, 'studio.db')
    seedV063Database(dbPath, rootDir, workerCwd)

    const db = new StudioDb(dbPath)
    try {
      const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
      const service = new StudioService(db, pty, {
        projects: () => {},
        tasks: () => {},
        nodes: () => {},
        presets: () => {},
      })

      await service.deleteNode('t1', 'api-worker')
      expect(db.getNode('n-worker')).toBeUndefined()
      expect(existsSync(workerSentinel)).toBe(true)

      await service.deleteTask('t1')
      expect(db.getTask('t1')).toBeUndefined()
      expect(existsSync(rootSentinel)).toBe(true)
      expect(existsSync(workerSentinel)).toBe(true)
    } finally {
      db.close()
    }
  })
})
