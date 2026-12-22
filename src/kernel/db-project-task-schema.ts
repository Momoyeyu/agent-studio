import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { resolveTaskStorageDir } from './paths.ts'

type Transaction = <T>(run: () => T) => T
type ScopeTable = 'projects' | 'tasks' | 'recovery_entries'

const projectTable = (name: string) => `
CREATE TABLE ${name} (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  root_dir TEXT NOT NULL DEFAULT '',
  directories TEXT NOT NULL DEFAULT '[]',
  emoji TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`

const taskTable = (name: string) => `
CREATE TABLE ${name} (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  storage_dir TEXT,
  name TEXT NOT NULL,
  root_node_id TEXT NOT NULL,
  pinned_at INTEGER,
  archived_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`

const recoveryTable = (name: string) => `
CREATE TABLE ${name} (
  node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  project_id TEXT,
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
`

export const PROJECT_TASK_SCHEMA =
  projectTable('IF NOT EXISTS projects') + taskTable('IF NOT EXISTS tasks')
export const RECOVERY_SCHEMA = recoveryTable('IF NOT EXISTS recovery_entries')

const columns = (db: DatabaseSync, table: string) =>
  db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; notnull: number }>

const rebuildTable = (
  db: DatabaseSync,
  table: ScopeTable,
  createTable: (name: string) => string
): void => {
  const temporary = `${table}_v084`
  const previous = columns(db, table).map((column) => column.name)
  db.exec(createTable(temporary))
  const next = new Set(columns(db, temporary).map((column) => column.name))
  if (previous.some((column) => !next.has(column))) {
    throw new Error(`Cannot rebuild ${table} with unrecognized columns`)
  }
  const shared = ['rowid', ...previous].join(', ')
  db.exec(`
    INSERT INTO ${temporary} (${shared}) SELECT ${shared} FROM ${table};
    DROP TABLE ${table};
    ALTER TABLE ${temporary} RENAME TO ${table};
  `)
}

const freezeLegacyStorage = (db: DatabaseSync): void => {
  const tasks = db
    .prepare(`
    SELECT t.id, p.root_dir FROM tasks t LEFT JOIN projects p ON p.id = t.project_id
    WHERE t.storage_dir IS NULL
  `)
    .all() as Array<{ id: string; root_dir: string | null }>
  const save = db.prepare('UPDATE tasks SET storage_dir = ? WHERE id = ?')
  for (const task of tasks) {
    const dir = task.root_dir
      ? join(task.root_dir, '.agent-studio', 'tasks', task.id)
      : resolveTaskStorageDir(task)
    save.run(dir, task.id)
  }
  db.exec(`
    UPDATE nodes SET worktree_repo_root = (
      SELECT p.root_dir FROM tasks t JOIN projects p ON p.id = t.project_id
      WHERE t.id = nodes.task_id AND p.root_dir != ''
    )
    WHERE worktree_managed = 1 AND worktree_repo_root IS NULL;
  `)
}

export const migrateProjectTaskScope = (
  db: DatabaseSync,
  transaction: Transaction,
  hadWorktreeRepoRoot: boolean
): void => {
  const projectColumns = columns(db, 'projects')
  const taskColumns = columns(db, 'tasks')
  const taskForeignKeys = db.prepare('PRAGMA foreign_key_list(tasks)').all() as Array<{
    from: string
    on_delete: string
  }>
  const rebuildProjects = !projectColumns.some((column) => column.name === 'directories')
  const rebuildTasks =
    !taskColumns.some((column) => column.name === 'storage_dir') ||
    taskColumns.some((column) => column.name === 'project_id' && column.notnull === 1) ||
    taskForeignKeys.find((fk) => fk.from === 'project_id')?.on_delete !== 'SET NULL'
  const rebuildRecovery = columns(db, 'recovery_entries').some(
    (column) => column.name === 'project_id' && column.notnull === 1
  )
  if (!rebuildProjects && !rebuildTasks && !rebuildRecovery && hadWorktreeRepoRoot) return

  // Rebuilding a referenced table with foreign keys enabled would cascade-delete its children.
  db.exec('PRAGMA foreign_keys = OFF;')
  try {
    transaction(() => {
      if (rebuildProjects) rebuildTable(db, 'projects', projectTable)
      if (rebuildTasks) rebuildTable(db, 'tasks', taskTable)
      if (rebuildRecovery) rebuildTable(db, 'recovery_entries', recoveryTable)
      if (!columns(db, 'nodes').some((column) => column.name === 'worktree_repo_root')) {
        db.exec('ALTER TABLE nodes ADD COLUMN worktree_repo_root TEXT')
      }
      db.exec(`
        UPDATE projects SET directories = json_array(root_dir)
        WHERE directories = '[]' AND root_dir != '';
      `)
      freezeLegacyStorage(db)
      if (db.prepare('PRAGMA foreign_key_check').get()) {
        throw new Error('Project/task migration would violate a foreign key')
      }
    })
  } finally {
    db.exec('PRAGMA foreign_keys = ON;')
  }
}
