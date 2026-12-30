import type { DatabaseSync } from 'node:sqlite'
import { PUBLIC_CLI_CAPABILITIES } from '../shared/presets.ts'
import { migrateNodeDrafts } from './db-drafts.ts'
import { migrateHandoffLinks } from './db-handoff-links.ts'
import {
  migrateProjectTaskScope,
  PROJECT_TASK_SCHEMA,
  RECOVERY_SCHEMA,
} from './db-project-task-schema.ts'
import { migrateSessionSegments } from './db-session-segments.ts'
import { migrateZombieSessionSegments } from './session-conflict.ts'
import { normalizeTopologyRoles } from './topology-roles.ts'

type Transaction = <T>(run: () => T) => T

const createNodeTable = (name: 'nodes' | 'nodes_cascade') => `
CREATE TABLE ${name === 'nodes' ? 'IF NOT EXISTS ' : ''}${name} (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  parent_id TEXT REFERENCES ${name}(id) ON DELETE CASCADE,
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
  session_issue TEXT,
  session_issue_detail TEXT,
  user_stopped INTEGER NOT NULL DEFAULT 0,
  keep_awake INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  unread_count INTEGER NOT NULL DEFAULT 0,
  last_active_at INTEGER,
  exit_code INTEGER,
  worktree_managed INTEGER,
  worktree_branch TEXT,
  worktree_base TEXT,
  worktree_repo_root TEXT,
  effort TEXT,
  swarm INTEGER,
  auth_token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(task_id, name)
);
`

const SCHEMA = `
${PROJECT_TASK_SCHEMA}
${createNodeTable('nodes')}
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  from_node_id TEXT,
  to_node_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  delivery TEXT NOT NULL DEFAULT 'pending',
  delivery_reason TEXT,
  dismissed_at INTEGER,
  resent_at INTEGER,
  created_at INTEGER NOT NULL,
  delivered_at INTEGER
);
CREATE TABLE IF NOT EXISTS command_presets (
  id TEXT PRIMARY KEY,
  base_preset_id TEXT,
  display_name TEXT NOT NULL,
  command TEXT NOT NULL,
  args TEXT NOT NULL DEFAULT '[]',
  env TEXT NOT NULL DEFAULT '{}',
  is_builtin INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
${RECOVERY_SCHEMA}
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

// Applied after table migrations so legacy table rebuilds (e.g. DROP TABLE nodes) never lose indexes.
const SCHEMA_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id);
CREATE INDEX IF NOT EXISTS idx_nodes_task_order ON nodes(task_id, sort_order, created_at);
CREATE INDEX IF NOT EXISTS idx_nodes_order ON nodes(sort_order, created_at);
CREATE INDEX IF NOT EXISTS idx_nodes_task_name ON nodes(task_id, name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(parent_id);
CREATE INDEX IF NOT EXISTS idx_nodes_auth_token ON nodes(auth_token);
CREATE INDEX IF NOT EXISTS idx_messages_to ON messages(task_id, to_node_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_direct_attempt ON messages(COALESCE(resent_at, created_at))
  WHERE kind = 'user' AND from_node_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_recovery_entries_state ON recovery_entries(state, priority);
CREATE INDEX IF NOT EXISTS idx_recovery_entries_order ON recovery_entries(priority DESC, captured_at ASC);
CREATE INDEX IF NOT EXISTS idx_reports_task ON reports(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_command_presets_order ON command_presets(is_builtin DESC, created_at ASC);
`

type TableName = 'nodes' | 'nodes_cascade' | 'reports' | 'tasks' | 'messages'

const tableColumns = (db: DatabaseSync, table: TableName): Set<string> =>
  new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
      (column) => column.name
    )
  )

const addNodeColumns = (
  db: DatabaseSync,
  existing: ReadonlySet<string>,
  columns: ReadonlyArray<readonly [string, string]>
): void => {
  for (const [name, type] of columns) {
    if (!existing.has(name)) db.exec(`ALTER TABLE nodes ADD COLUMN ${name} ${type}`)
  }
}

const migrateParentCascade = (
  db: DatabaseSync,
  transaction: Transaction,
  previousColumns: Set<string>
): Set<string> => {
  const fks = db.prepare('PRAGMA foreign_key_list(nodes)').all() as Array<{
    from: string
    on_delete: string
  }>
  const parent = fks.find((fk) => fk.from === 'parent_id')
  if (!parent || parent.on_delete === 'CASCADE') return previousColumns
  db.exec('PRAGMA foreign_keys = OFF;')
  try {
    return transaction(() => {
      db.exec(createNodeTable('nodes_cascade'))
      const nextColumns = tableColumns(db, 'nodes_cascade')
      // The destination schema supplies defaults for columns absent in a particular legacy DB.
      const common = [...nextColumns].filter((column) => previousColumns.has(column))
      if (common.length !== previousColumns.size) {
        throw new Error('Cannot rebuild a legacy nodes table with unrecognized columns')
      }
      const shared = common.join(', ')
      db.exec(`
        INSERT INTO nodes_cascade (${shared}) SELECT ${shared} FROM nodes;
        DROP TABLE nodes;
        ALTER TABLE nodes_cascade RENAME TO nodes;
      `)
      return nextColumns
    })
  } finally {
    db.exec('PRAGMA foreign_keys = ON;')
  }
}

const backfillNodeOrder = (
  db: DatabaseSync,
  transaction: Transaction,
  columns: Set<string>
): void =>
  transaction(() => {
    addNodeColumns(db, columns, [['sort_order', 'INTEGER NOT NULL DEFAULT 0']])
    db.exec(`
      WITH ranked AS (
        SELECT id, ROW_NUMBER() OVER (
          PARTITION BY task_id, parent_id ORDER BY created_at, rowid
        ) - 1 AS sort_order FROM nodes
      )
      UPDATE nodes SET sort_order = ranked.sort_order FROM ranked WHERE nodes.id = ranked.id
    `)
  })

const migrateReportsNodeRole = (db: DatabaseSync, transaction: Transaction): void => {
  if (tableColumns(db, 'reports').has('node_role')) return
  transaction(() => {
    db.exec("ALTER TABLE reports ADD COLUMN node_role TEXT NOT NULL DEFAULT 'worker'")
    db.exec(`UPDATE reports SET node_role = COALESCE(
      (SELECT n.role FROM nodes n WHERE n.id = reports.node_id), 'worker'
    )`)
  })
}

const migrateUniqueNodeSession = (db: DatabaseSync, transaction: Transaction): void => {
  try {
    transaction(() => {
      db.prepare("UPDATE nodes SET session_id = NULL WHERE session_id = ''").run()
      const active = db
        .prepare(
          `SELECT n.id AS id, n.session_id AS session_id,
             (SELECT MIN(s.started_at) FROM node_session_segments s WHERE s.session_id = n.session_id) AS first_segment_at
           FROM nodes n
           WHERE n.status != 'stopped' AND n.session_id IS NOT NULL
           ORDER BY (first_segment_at IS NULL) ASC, first_segment_at ASC, n.created_at ASC, n.id ASC`
        )
        .all() as Array<{ id: string; session_id: string }>
      const keepers = new Set<string>()
      const conflictStmt = db.prepare(
        "UPDATE nodes SET status = 'stopped', session_issue = 'owner_conflict', updated_at = ? WHERE id = ?"
      )
      const now = Date.now()
      for (const row of active) {
        if (!row.session_id) continue
        if (keepers.has(row.session_id)) conflictStmt.run(now, row.id)
        else keepers.add(row.session_id)
      }
    })
  } catch {
    // Never block startup on a metadata repair; CREATE UNIQUE INDEX is best-effort below.
  }
  try {
    db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_nodes_active_session_unique ON nodes(session_id) WHERE session_id IS NOT NULL AND status != 'stopped'"
    )
  } catch {
    // If dedup could not complete, the conditional claim path still enforces single ownership.
  }
}

const seedBuiltinPresets = (db: DatabaseSync): void => {
  const now = Date.now()
  const insert = db.prepare(
    `INSERT OR IGNORE INTO command_presets
      (id, base_preset_id, display_name, command, args, env, is_builtin, created_at, updated_at)
     VALUES (?, NULL, ?, ?, '[]', '{}', 1, ?, ?)`
  )
  for (const caps of Object.values(PUBLIC_CLI_CAPABILITIES)) {
    insert.run(caps.brand, caps.display_name, caps.command, now, now)
  }
}

export const initializeDatabase = (db: DatabaseSync, transaction: Transaction): void => {
  db.exec(SCHEMA)
  const legacyColumns = tableColumns(db, 'nodes')
  const columns = migrateParentCascade(db, transaction, legacyColumns)
  addNodeColumns(db, columns, [
    ['startup_command', 'TEXT'],
    ['detected_model', 'TEXT'],
    ['detected_model_source', 'TEXT'],
  ])
  if (!legacyColumns.has('sort_order')) backfillNodeOrder(db, transaction, columns)
  migrateReportsNodeRole(db, transaction)
  addNodeColumns(db, columns, [
    ['session_issue', 'TEXT'],
    ['session_issue_detail', 'TEXT'],
    ['user_stopped', 'INTEGER NOT NULL DEFAULT 0'],
    ['keep_awake', 'INTEGER NOT NULL DEFAULT 0'],
  ])
  db.prepare('UPDATE nodes SET user_stopped = 0 WHERE user_stopped != 0').run()
  migrateSessionSegments(db)
  migrateHandoffLinks(db)
  migrateUniqueNodeSession(db, transaction)
  migrateZombieSessionSegments(db)
  addNodeColumns(db, columns, [
    ['worktree_managed', 'INTEGER'],
    ['worktree_branch', 'TEXT'],
    ['worktree_base', 'TEXT'],
    ['effort', 'TEXT'],
    ['swarm', 'INTEGER'],
  ])
  migrateProjectTaskScope(db, transaction, legacyColumns.has('worktree_repo_root'))
  const taskColumns = tableColumns(db, 'tasks')
  if (!taskColumns.has('pinned_at')) db.exec('ALTER TABLE tasks ADD COLUMN pinned_at INTEGER')
  if (!taskColumns.has('archived_at')) db.exec('ALTER TABLE tasks ADD COLUMN archived_at INTEGER')
  const messageColumns = tableColumns(db, 'messages')
  if (!messageColumns.has('delivery_reason')) {
    db.exec('ALTER TABLE messages ADD COLUMN delivery_reason TEXT')
  }
  if (!messageColumns.has('dismissed_at')) {
    db.exec('ALTER TABLE messages ADD COLUMN dismissed_at INTEGER')
  }
  if (!messageColumns.has('resent_at')) db.exec('ALTER TABLE messages ADD COLUMN resent_at INTEGER')
  db.exec(SCHEMA_INDEXES)
  migrateNodeDrafts(db)
  normalizeTopologyRoles(db)
  seedBuiltinPresets(db)
}
