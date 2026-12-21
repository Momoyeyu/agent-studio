import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { sortAgentNodes } from '../shared/node-sort.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../shared/presets.ts'
import type {
  AgentNode,
  CommandPreset,
  CommandPresetInput,
  MessageDelivery,
  MessageKind,
  NodeRole,
  NodeStatus,
  Project,
  RecoveryEntry,
  RecoveryItemState,
  RecoverySettings,
  StudioMessage,
  Task,
  UserReport,
} from '../shared/types.ts'
import { migrateNodeDrafts } from './db-drafts.ts'
import {
  NODE_COLUMNS,
  type NodeRow,
  parseJson,
  RECOVERY_COLUMNS,
  type Row,
  toMessage,
  toNode,
  toPreset,
  toProject,
  toRecoveryEntry,
  toTask,
  toUserReport,
} from './db-rows.ts'
import {
  clearConflictingSessionOnActivation,
  migrateSessionIssue,
  migrateUniqueNodeSession,
  sanitizeInsertNodeSession,
} from './db-session-guard.ts'
import { ensureNodeSessionSegment, migrateSessionSegments } from './db-session-segments.ts'
import { migrateWorktreeColumns } from './db-worktree.ts'
import { migrateZombieSessionSegments } from './session-conflict.ts'
import { normalizeTopologyRoles, reparentNodeInForest } from './topology-roles.ts'

export const shortNodeId = () => `n-${randomBytes(4).toString('hex')}`

export const DEFAULT_RECOVERY_SETTINGS: RecoverySettings = {
  auto_restore_on_startup: true,
  auto_continue_interrupted: true,
  auto_sleep_idle_minutes: 10,
}

const validSleepMinutes = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback

export const recoveryPriority = (node: Pick<AgentNode, 'role'>, needsContinue: boolean): number =>
  (needsContinue ? 100 : 0) + (node.role === 'leader' ? 10 : 0)

export const hasResumableSession = (
  node: Pick<AgentNode, 'session_id' | 'startup_command'>
): boolean => {
  if (node.session_id?.trim()) return true
  const cmd = node.startup_command?.trim()
  if (!cmd) return false
  return (
    /(?:^|\s)--(?:resume|conversation|session|continue)(?:[=:\s]|$)/i.test(cmd) ||
    /(?:^|\s)-[rSc](?:\s|=|$)/.test(cmd) ||
    /(?:^|\s)(?:resume|continue)(?:\s|$)/i.test(cmd)
  )
}

const SCHEMA = `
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

// Applied after table migrations so legacy table rebuilds (e.g. DROP TABLE nodes) never lose indexes.
const SCHEMA_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id);
CREATE INDEX IF NOT EXISTS idx_nodes_task_order ON nodes(task_id, sort_order, created_at);
CREATE INDEX IF NOT EXISTS idx_nodes_order ON nodes(sort_order, created_at);
CREATE INDEX IF NOT EXISTS idx_nodes_task_name ON nodes(task_id, name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(parent_id);
CREATE INDEX IF NOT EXISTS idx_nodes_auth_token ON nodes(auth_token);
CREATE INDEX IF NOT EXISTS idx_messages_to ON messages(task_id, to_node_id, created_at);
CREATE INDEX IF NOT EXISTS idx_recovery_entries_state ON recovery_entries(state, priority);
CREATE INDEX IF NOT EXISTS idx_recovery_entries_order ON recovery_entries(priority DESC, captured_at ASC);
CREATE INDEX IF NOT EXISTS idx_reports_task ON reports(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_command_presets_order ON command_presets(is_builtin DESC, created_at ASC);
`

export class StudioDb {
  readonly db: DatabaseSync
  private readonly isMemory: boolean
  private readonly statements = new Map<string, StatementSync>()
  private readonly arrayStatements = new WeakSet<StatementSync>()

  constructor(path: string, options: { resetActiveStatuses?: boolean } = {}) {
    this.isMemory = path === ':memory:'
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL;')
    // WAL + NORMAL stays crash-consistent and survives process kill; only OS power loss may roll back the last few ms of workspace metadata.
    this.db.exec('PRAGMA synchronous = NORMAL;')
    this.db.exec('PRAGMA foreign_keys = ON;')
    this.db.exec(SCHEMA)
    this.migrateParentCascade()
    this.migrateStartupCommand()
    this.migrateDetectedModel()
    this.migrateSortOrder()
    this.migrateReportsNodeRole()
    migrateSessionIssue(this.db)
    migrateSessionSegments(this.db)
    migrateUniqueNodeSession(this)
    migrateZombieSessionSegments(this.db)
    migrateWorktreeColumns(this.db)
    this.db.exec(SCHEMA_INDEXES)
    migrateNodeDrafts(this.db)
    normalizeTopologyRoles(this)
    this.seedBuiltinPresets()
    if (options.resetActiveStatuses) {
      this.captureCrashRecoverySnapshot()
      this.resetActiveStatuses()
    }
  }

  private captureCrashRecoverySnapshot() {
    const nodeCols = NODE_COLUMNS.split(',')
      .map((c) => `n.${c.trim()}`)
      .join(', ')
    const rows = this.rows(
      `SELECT t.project_id AS project_id, ${nodeCols}
         FROM nodes n JOIN tasks t ON t.id = n.task_id
         WHERE n.status IN ('starting', 'running', 'idle')
         ORDER BY n.created_at ASC`,
      ([project_id, ...nodeRow]: [project_id: string, ...nodeRow: NodeRow]) => ({
        project_id,
        node: toNode(nodeRow),
      })
    )
    if (rows.length === 0) {
      this.markRecoveryPendingWhere(['starting'], 'pending')
      return
    }

    const now = Date.now()
    const continueGuardMs = 5 * 60 * 1000
    const previous = new Map(this.listRecoveryEntries().map((entry) => [entry.node_id, entry]))
    const entries = new Map<string, RecoveryEntry>()
    for (const entry of previous.values()) {
      if (entry.state === 'pending' || entry.state === 'starting') {
        entries.set(entry.node_id, { ...entry, state: 'pending' })
      }
    }
    for (const { node, project_id } of rows) {
      // A graceful snapshot already recorded whether the PTY was busy before teardown.
      if (entries.get(node.id)?.source === 'shutdown') continue
      const prevContinuedAt = previous.get(node.id)?.continued_at ?? null
      const continuedRecently =
        prevContinuedAt !== null &&
        now - prevContinuedAt >= 0 &&
        now - prevContinuedAt < continueGuardMs
      const needsContinue =
        node.status === 'running' && hasResumableSession(node) && !continuedRecently
      entries.set(node.id, {
        node_id: node.id,
        task_id: node.task_id,
        project_id,
        node_name: node.name,
        source: 'crash',
        was_status: node.status,
        needs_continue: needsContinue,
        had_interaction: false,
        session_id: node.session_id,
        priority: recoveryPriority(node, needsContinue),
        state: 'pending',
        error: null,
        captured_at: now,
        continued_at: continuedRecently ? prevContinuedAt : null,
        updated_at: now,
      })
    }
    this.replaceRecoveryEntries([...entries.values()], { preserveUnresolvedFailed: true })
  }

  resetActiveStatuses() {
    this.db.exec(
      "UPDATE nodes SET status = 'stopped' WHERE status IN ('starting', 'running', 'idle')"
    )
  }

  private migrateParentCascade() {
    const fks = this.prepare('PRAGMA foreign_key_list(nodes)').all() as Array<{
      from: string
      on_delete: string
    }>
    const parentFk = fks.find((fk) => fk.from === 'parent_id')
    if (!parentFk || parentFk.on_delete === 'CASCADE') return
    this.db.exec('PRAGMA foreign_keys = OFF;')
    try {
      this.transaction(() => {
        this.db.exec(`
          CREATE TABLE nodes_cascade (
            id TEXT PRIMARY KEY,
            task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
            parent_id TEXT REFERENCES nodes_cascade(id) ON DELETE CASCADE,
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
          INSERT INTO nodes_cascade SELECT * FROM nodes;
          DROP TABLE nodes;
          ALTER TABLE nodes_cascade RENAME TO nodes;
        `)
      })
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON;')
    }
  }

  private migrateStartupCommand() {
    const cols = this.prepare('PRAGMA table_info(nodes)').all() as Array<{ name: string }>
    if (!cols.some((col) => col.name === 'startup_command')) {
      this.db.exec('ALTER TABLE nodes ADD COLUMN startup_command TEXT')
    }
  }

  private migrateDetectedModel() {
    const cols = this.prepare('PRAGMA table_info(nodes)').all() as Array<{ name: string }>
    if (!cols.some((col) => col.name === 'detected_model')) {
      this.db.exec('ALTER TABLE nodes ADD COLUMN detected_model TEXT')
    }
    if (!cols.some((col) => col.name === 'detected_model_source')) {
      this.db.exec('ALTER TABLE nodes ADD COLUMN detected_model_source TEXT')
    }
  }

  private migrateSortOrder() {
    const cols = this.prepare('PRAGMA table_info(nodes)').all() as Array<{ name: string }>
    if (cols.some((col) => col.name === 'sort_order')) return
    this.transaction(() => {
      this.db.exec('ALTER TABLE nodes ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0')
      const rows = this.prepare(
        'SELECT id, task_id, parent_id FROM nodes ORDER BY task_id ASC, created_at ASC, rowid ASC'
      ).all() as Array<{ id: string; task_id: string; parent_id: string | null }>
      const counters = new Map<string, number>()
      const stmt = this.prepare('UPDATE nodes SET sort_order = ? WHERE id = ?')
      for (const row of rows) {
        const key = `${row.task_id}::${row.parent_id ?? ''}`
        const order = counters.get(key) ?? 0
        stmt.run(order, row.id)
        counters.set(key, order + 1)
      }
    })
  }

  private migrateReportsNodeRole() {
    const cols = this.prepare('PRAGMA table_info(reports)').all() as Array<{ name: string }>
    if (cols.some((col) => col.name === 'node_role')) return
    this.transaction(() => {
      this.db.exec("ALTER TABLE reports ADD COLUMN node_role TEXT NOT NULL DEFAULT 'worker'")
      this.db.exec(
        `UPDATE reports
         SET node_role = COALESCE(
           (SELECT n.role FROM nodes n WHERE n.id = reports.node_id),
           'worker'
         )`
      )
    })
  }

  // Statements are cached per StudioDb instance after constructor migrations complete.
  prepare(sql: string): StatementSync {
    let stmt = this.statements.get(sql)
    if (!stmt) {
      stmt = this.db.prepare(sql)
      this.statements.set(sql, stmt)
    }
    return stmt
  }

  // node:sqlite returns null-prototype dictionary rows by default; array rows avoid per-cell hash lookups.
  private prepareArray(sql: string): StatementSync {
    const stmt = this.prepare(sql)
    if (!this.arrayStatements.has(stmt)) {
      stmt.setReturnArrays(true)
      this.arrayStatements.add(stmt)
    }
    return stmt
  }

  private row<T, A extends unknown[]>(
    sql: string,
    map: (row: A) => T,
    ...params: (string | number | null)[]
  ): T | undefined {
    const r = this.prepareArray(sql).get(...params) as unknown as A | undefined
    return r ? map(r) : undefined
  }

  private rows<T, A extends unknown[]>(
    sql: string,
    map: (row: A) => T,
    ...params: (string | number | null)[]
  ): T[] {
    return (this.prepareArray(sql).all(...params) as unknown as A[]).map(map)
  }

  close() {
    if (!this.isMemory) {
      try {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
      } catch {
        // Best-effort WAL checkpoint; never block shutdown.
      }
    }
    this.statements.clear()
    this.db.close()
  }

  transaction<T>(fn: () => T): T {
    this.prepare('BEGIN IMMEDIATE').run()
    try {
      const result = fn()
      this.prepare('COMMIT').run()
      return result
    } catch (error) {
      this.prepare('ROLLBACK').run()
      throw error
    }
  }

  private seedBuiltinPresets() {
    const now = Date.now()
    const stmt = this.prepare(
      `INSERT OR IGNORE INTO command_presets
       (id, base_preset_id, display_name, command, args, env, is_builtin, created_at, updated_at)
       VALUES (?, NULL, ?, ?, '[]', '{}', 1, ?, ?)`
    )
    for (const caps of Object.values(PUBLIC_CLI_CAPABILITIES)) {
      stmt.run(caps.brand, caps.display_name, caps.command, now, now)
    }
  }

  listProjects(): Project[] {
    return (this.prepare('SELECT * FROM projects ORDER BY created_at ASC').all() as Row[]).map(
      toProject
    )
  }

  getProject(id: string): Project | undefined {
    const row = this.prepare('SELECT * FROM projects WHERE id = ?').get(id) as Row | undefined
    return row ? toProject(row) : undefined
  }

  createProject(input: { name: string; root_dir: string; emoji?: string | null }): Project {
    const now = Date.now()
    const project: Project = {
      id: randomUUID(),
      name: input.name.trim(),
      root_dir: input.root_dir,
      emoji: input.emoji ?? null,
      created_at: now,
      updated_at: now,
    }
    this.prepare(
      'INSERT INTO projects (id, name, root_dir, emoji, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(project.id, project.name, project.root_dir, project.emoji, now, now)
    return project
  }

  renameProject(id: string, name: string) {
    this.prepare('UPDATE projects SET name = ?, updated_at = ? WHERE id = ?').run(
      name.trim(),
      Date.now(),
      id
    )
  }

  deleteProject(id: string) {
    this.prepare('DELETE FROM projects WHERE id = ?').run(id)
  }

  listTasks(projectId?: string): Task[] {
    const rows = (
      projectId
        ? this.prepare('SELECT * FROM tasks WHERE project_id = ? ORDER BY created_at ASC').all(
            projectId
          )
        : this.prepare('SELECT * FROM tasks ORDER BY created_at ASC').all()
    ) as Row[]
    return rows.map(toTask)
  }

  getTask(id: string): Task | undefined {
    const row = this.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Row | undefined
    return row ? toTask(row) : undefined
  }

  getTaskRootDir(taskId: string): string | undefined {
    const row = this.prepare(
      'SELECT p.root_dir FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.id = ?'
    ).get(taskId) as Row | undefined
    return row ? String(row.root_dir) : undefined
  }

  renameTask(id: string, name: string) {
    this.prepare('UPDATE tasks SET name = ?, updated_at = ? WHERE id = ?').run(
      name.trim(),
      Date.now(),
      id
    )
  }

  deleteTask(id: string) {
    this.prepare('DELETE FROM tasks WHERE id = ?').run(id)
  }

  insertTaskWithRoot(task: Task, node: AgentNode, authToken: string) {
    this.transaction(() => {
      this.prepare(
        'INSERT INTO tasks (id, project_id, name, root_node_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(
        task.id,
        task.project_id,
        task.name,
        task.root_node_id,
        task.created_at,
        task.updated_at
      )
      this.insertNodeRow(node, authToken)
    })
  }

  private insertNodeRow(node: AgentNode, authToken: string) {
    const safe = sanitizeInsertNodeSession(this, node)
    this.prepare(
      `INSERT INTO nodes (
          id, task_id, parent_id, name, role, emoji, preset_id, model, detected_model, detected_model_source,
          mode, startup_command, cwd, status, session_id, session_issue, session_issue_detail, user_stopped, keep_awake, sort_order, unread_count, last_active_at, exit_code,
          worktree_managed, worktree_branch, worktree_base, auth_token, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      node.id,
      node.task_id,
      node.parent_id,
      node.name,
      node.role,
      node.emoji,
      node.preset_id,
      node.model,
      safe.detected_model ?? null,
      safe.detected_model_source ?? null,
      node.mode,
      node.startup_command ?? null,
      node.cwd,
      node.status,
      safe.session_id,
      node.session_issue ?? null,
      node.session_issue_detail ?? null,
      node.user_stopped ?? 0,
      node.keep_awake ?? 0,
      node.sort_order,
      node.unread_count,
      node.last_active_at,
      node.exit_code,
      node.worktree_managed ? 1 : null,
      node.worktree_branch ?? null,
      node.worktree_base ?? null,
      authToken,
      node.created_at,
      node.updated_at
    )
    ensureNodeSessionSegment(this.db, { ...node, session_id: safe.session_id }, node.created_at)
  }

  createNode(
    input: Omit<AgentNode, 'id' | 'created_at' | 'updated_at' | 'unread_count' | 'sort_order'> & {
      id?: string
      sort_order?: number
    }
  ): { node: AgentNode; authToken: string } {
    return this.transaction(() => {
      const now = Date.now()
      const authToken = randomBytes(24).toString('hex')
      const node: AgentNode = {
        ...input,
        id: input.id ?? shortNodeId(),
        sort_order: input.sort_order ?? 0,
        unread_count: 0,
        created_at: now,
        updated_at: now,
      }
      this.insertNodeRow(node, authToken)
      if (node.parent_id) {
        this.prepare(
          "UPDATE nodes SET role = 'leader', updated_at = ? WHERE id = ? AND role != 'leader'"
        ).run(now, node.parent_id)
      }
      return { node, authToken }
    })
  }

  listNodes(taskId?: string): AgentNode[] {
    return sortAgentNodes(
      taskId
        ? this.rows(`SELECT ${NODE_COLUMNS} FROM nodes WHERE task_id = ?`, toNode, taskId)
        : this.rows(`SELECT ${NODE_COLUMNS} FROM nodes`, toNode)
    )
  }

  listChildren(parentId: string): AgentNode[] {
    return sortAgentNodes(
      this.rows(`SELECT ${NODE_COLUMNS} FROM nodes WHERE parent_id = ?`, toNode, parentId)
    )
  }

  getNode(id: string): AgentNode | undefined {
    return this.row(`SELECT ${NODE_COLUMNS} FROM nodes WHERE id = ?`, toNode, id)
  }

  getNodeStatus(
    id: string
  ): { status: NodeStatus; task_id: string; exit_code: number | null } | undefined {
    return this.prepare('SELECT status, task_id, exit_code FROM nodes WHERE id = ?').get(id) as
      | { status: NodeStatus; task_id: string; exit_code: number | null }
      | undefined
  }

  getNodeTaskId(id: string): string | undefined {
    const row = this.prepare('SELECT task_id FROM nodes WHERE id = ?').get(id) as Row | undefined
    return row ? String(row.task_id) : undefined
  }

  getNodeByAuthToken(token: string): AgentNode | undefined {
    return this.row(`SELECT ${NODE_COLUMNS} FROM nodes WHERE auth_token = ?`, toNode, token)
  }

  countChildren(nodeId: string): number {
    const row = this.prepare('SELECT COUNT(*) AS count FROM nodes WHERE parent_id = ?').get(
      nodeId
    ) as { count: number } | undefined
    return Number(row?.count ?? 0)
  }

  getNodeByName(taskId: string, name: string): AgentNode | undefined {
    return this.row(
      `SELECT ${NODE_COLUMNS} FROM nodes WHERE task_id = ? AND name = ? COLLATE NOCASE`,
      toNode,
      taskId,
      name
    )
  }

  hasNodeByName(taskId: string, name: string, excludeId?: string): boolean {
    const row = excludeId
      ? this.prepare(
          'SELECT 1 FROM nodes WHERE task_id = ? AND name = ? COLLATE NOCASE AND id != ? LIMIT 1'
        ).get(taskId, name, excludeId)
      : this.prepare(
          'SELECT 1 FROM nodes WHERE task_id = ? AND name = ? COLLATE NOCASE LIMIT 1'
        ).get(taskId, name)
    return row !== undefined
  }

  hasPendingRecoveryEntries(): boolean {
    return Boolean(
      this.prepare("SELECT 1 FROM recovery_entries WHERE state = 'pending' LIMIT 1").get()
    )
  }

  getNodeAuthToken(id: string): string | undefined {
    const row = this.prepare('SELECT auth_token FROM nodes WHERE id = ?').get(id) as Row | undefined
    return row ? String(row.auth_token) : undefined
  }

  updateNode(
    id: string,
    patch: Partial<
      Pick<
        AgentNode,
        | 'name'
        | 'role'
        | 'emoji'
        | 'preset_id'
        | 'status'
        | 'session_id'
        | 'session_issue'
        | 'session_issue_detail'
        | 'user_stopped'
        | 'keep_awake'
        | 'last_active_at'
        | 'exit_code'
        | 'cwd'
        | 'model'
        | 'detected_model'
        | 'detected_model_source'
        | 'mode'
        | 'startup_command'
      >
    >
  ) {
    this.transaction(() => {
      const blocked = clearConflictingSessionOnActivation(this, id, patch.status)
      const effective = blocked
        ? { ...patch, status: 'stopped' as const, session_issue: 'owner_conflict' as const }
        : patch
      const sets: string[] = []
      const values: (string | number | null)[] = []
      for (const [k, v] of Object.entries(effective)) {
        if (v === undefined) continue
        sets.push(`${k} = ?`)
        values.push(v)
      }
      if (sets.length === 0) return
      this.prepare(`UPDATE nodes SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(
        ...values,
        Date.now(),
        id
      )
    })
  }

  incrementUnread(id: string, delta: number) {
    this.prepare(
      'UPDATE nodes SET unread_count = MAX(0, unread_count + ?), updated_at = ? WHERE id = ?'
    ).run(delta, Date.now(), id)
  }

  markNodeRead(id: string) {
    this.prepare('UPDATE nodes SET unread_count = 0 WHERE id = ?').run(id)
  }

  deleteNode(id: string) {
    this.transaction(() => {
      this.prepare('DELETE FROM messages WHERE to_node_id = ? OR from_node_id = ?').run(id, id)
      this.prepare('DELETE FROM nodes WHERE id = ?').run(id)
    })
  }

  deleteNodes(taskId: string, ids: readonly string[]) {
    if (ids.length === 0) return
    this.transaction(() => {
      const delMessages = this.prepare(
        'DELETE FROM messages WHERE task_id = ? AND (to_node_id = ? OR from_node_id = ?)'
      )
      const delNode = this.prepare('DELETE FROM nodes WHERE id = ?')
      for (const id of ids) {
        delMessages.run(taskId, id, id)
        delNode.run(id)
      }
    })
  }

  reparentNode(
    taskId: string,
    nodeId: string,
    targetId: string | null
  ): {
    task: Task
    node: AgentNode
    promotedRoot: boolean
    anchorChanged: boolean
  } {
    return reparentNodeInForest(this, taskId, nodeId, targetId)
  }

  listPresets(): CommandPreset[] {
    return (
      this.prepare(
        'SELECT * FROM command_presets ORDER BY is_builtin DESC, created_at ASC'
      ).all() as Row[]
    ).map(toPreset)
  }

  getPreset(id: string): CommandPreset | undefined {
    const row = this.prepare('SELECT * FROM command_presets WHERE id = ?').get(id) as
      | Row
      | undefined
    return row ? toPreset(row) : undefined
  }

  listRecentModels(presetId: string, limit = 20): string[] {
    const rows = this.prepare(
      `SELECT model FROM nodes
         WHERE preset_id = ? AND model IS NOT NULL AND trim(model) != ''
         GROUP BY model ORDER BY MAX(updated_at) DESC LIMIT ?`
    ).all(presetId, limit) as Row[]
    return rows.map((r) => String(r.model).trim()).filter(Boolean)
  }

  upsertPreset(input: CommandPresetInput): CommandPreset {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(input.id)) {
      throw new Error(
        'Preset id must start with a letter or digit and contain only letters, digits, _ or -'
      )
    }
    const existing = this.getPreset(input.id)
    if (existing?.is_builtin) {
      throw new Error(`Builtin preset "${input.id}" is read-only; create an alias instead`)
    }
    if (input.base_preset_id) {
      const base = this.getPreset(input.base_preset_id)
      if (!base || base.id === input.id || base.base_preset_id) {
        throw new Error(`Invalid base preset: ${input.base_preset_id}`)
      }
    }
    const now = Date.now()
    this.prepare(
      `INSERT INTO command_presets (id, base_preset_id, display_name, command, args, env, is_builtin, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           base_preset_id = excluded.base_preset_id,
           display_name = excluded.display_name,
           command = excluded.command,
           args = excluded.args,
           env = excluded.env,
           updated_at = excluded.updated_at`
    ).run(
      input.id,
      input.base_preset_id ?? null,
      input.display_name.trim(),
      input.command.trim(),
      JSON.stringify(input.args ?? []),
      JSON.stringify(input.env ?? {}),
      existing?.created_at ?? now,
      now
    )
    const preset = this.getPreset(input.id)
    if (!preset) throw new Error(`Failed to load preset: ${input.id}`)
    return preset
  }

  deletePreset(id: string) {
    const preset = this.getPreset(id)
    if (!preset) return
    if (preset.is_builtin) throw new Error(`Cannot delete builtin preset: ${id}`)
    const usedByAlias = this.listPresets().some((p) => p.base_preset_id === id)
    if (usedByAlias) throw new Error(`Preset "${id}" is used as a base by an alias`)
    this.prepare('DELETE FROM command_presets WHERE id = ?').run(id)
  }

  insertMessage(input: {
    task_id: string
    from_node_id: string | null
    to_node_id: string
    kind: MessageKind
    body: string
  }): StudioMessage {
    const now = Date.now()
    const id = randomUUID()
    this.prepare(
      `INSERT INTO messages (id, task_id, from_node_id, to_node_id, kind, body, delivery, created_at, delivered_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, NULL)`
    ).run(id, input.task_id, input.from_node_id, input.to_node_id, input.kind, input.body, now)
    return { id, ...input, delivery: 'pending', created_at: now, delivered_at: null }
  }

  setMessageDelivery(id: string, delivery: MessageDelivery) {
    const deliveredAt = delivery === 'delivered' ? Date.now() : null
    this.prepare('UPDATE messages SET delivery = ?, delivered_at = ? WHERE id = ?').run(
      delivery,
      deliveredAt,
      id
    )
  }

  // Called only during locked kernel startup, before the live delivery queues exist.
  failPendingMessagesFromPreviousKernel(): void {
    this.prepare(
      `UPDATE messages SET delivery = 'failed', delivered_at = NULL
       WHERE delivery = 'pending' AND kind <> 'system'
         AND id NOT IN (SELECT message_id FROM pending_handoffs)`
    ).run()
  }

  listMessages(taskId: string, nodeId: string): StudioMessage[] {
    return (
      this.prepare(
        'SELECT * FROM messages WHERE task_id = ? AND to_node_id = ? ORDER BY created_at DESC LIMIT 50'
      ).all(taskId, nodeId) as Row[]
    )
      .map(toMessage)
      .reverse()
  }

  insertUserReport(input: {
    task_id: string
    node_id: string
    node_name: string
    preset_id: string | null
    emoji: string | null
    title: string | null
    body: string
    node_role: NodeRole
  }): UserReport {
    const now = Date.now()
    const report: UserReport = {
      id: randomUUID(),
      task_id: input.task_id,
      node_id: input.node_id,
      node_name: input.node_name,
      preset_id: input.preset_id,
      emoji: input.emoji,
      title: input.title,
      body: input.body,
      created_at: now,
      node_role: input.node_role,
    }
    this.prepare(
      `INSERT INTO reports (id, task_id, node_id, node_name, preset_id, emoji, title, body, created_at, node_role)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      report.id,
      report.task_id,
      report.node_id,
      report.node_name,
      report.preset_id,
      report.emoji,
      report.title,
      report.body,
      now,
      report.node_role
    )
    return report
  }

  listUserReports(taskId: string): UserReport[] {
    return (
      this.prepare(
        'SELECT * FROM reports WHERE task_id = ? ORDER BY created_at ASC, rowid ASC'
      ).all(taskId) as Row[]
    ).map(toUserReport)
  }

  getUserReport(id: string): UserReport | undefined {
    const row = this.prepare('SELECT * FROM reports WHERE id = ?').get(id) as Row | undefined
    return row ? toUserReport(row) : undefined
  }

  deleteUserReport(id: string): boolean {
    const result = this.prepare('DELETE FROM reports WHERE id = ?').run(id)
    return Number(result.changes) > 0
  }

  getReportsLastReadAt(taskId: string): number | null {
    const row = this.prepare('SELECT last_read_at FROM report_read_states WHERE task_id = ?').get(
      taskId
    ) as Row | undefined
    return row?.last_read_at === null || row?.last_read_at === undefined
      ? null
      : Number(row.last_read_at)
  }

  markReportsRead(taskId: string, readAt = Date.now()): void {
    this.prepare(
      `INSERT INTO report_read_states (task_id, last_read_at) VALUES (?, ?)
         ON CONFLICT(task_id) DO UPDATE SET last_read_at = MAX(last_read_at, excluded.last_read_at)`
    ).run(taskId, readAt)
  }

  getRecoverySettings(): RecoverySettings {
    const row = this.prepare('SELECT value FROM app_settings WHERE key = ?').get('recovery') as
      | Row
      | undefined
    const parsed = parseJson<Partial<RecoverySettings>>(row?.value, {})
    return {
      auto_restore_on_startup:
        typeof parsed.auto_restore_on_startup === 'boolean'
          ? parsed.auto_restore_on_startup
          : DEFAULT_RECOVERY_SETTINGS.auto_restore_on_startup,
      auto_continue_interrupted:
        typeof parsed.auto_continue_interrupted === 'boolean'
          ? parsed.auto_continue_interrupted
          : DEFAULT_RECOVERY_SETTINGS.auto_continue_interrupted,
      auto_sleep_idle_minutes: validSleepMinutes(
        parsed.auto_sleep_idle_minutes,
        DEFAULT_RECOVERY_SETTINGS.auto_sleep_idle_minutes ?? 10
      ),
    }
  }

  updateRecoverySettings(patch: Partial<RecoverySettings>): RecoverySettings {
    const current = this.getRecoverySettings()
    const next: RecoverySettings = {
      auto_restore_on_startup:
        typeof patch.auto_restore_on_startup === 'boolean'
          ? patch.auto_restore_on_startup
          : current.auto_restore_on_startup,
      auto_continue_interrupted:
        typeof patch.auto_continue_interrupted === 'boolean'
          ? patch.auto_continue_interrupted
          : current.auto_continue_interrupted,
      auto_sleep_idle_minutes: validSleepMinutes(
        patch.auto_sleep_idle_minutes,
        current.auto_sleep_idle_minutes ?? 10
      ),
    }
    this.prepare(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ('recovery', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).run(JSON.stringify(next), Date.now())
    return next
  }

  replaceRecoveryEntries(
    entries: RecoveryEntry[],
    options: { preserveUnresolvedFailed?: boolean } = {}
  ) {
    this.transaction(() => {
      if (options.preserveUnresolvedFailed) {
        const ids = entries.map((e) => e.node_id)
        const placeholders = ids.map(() => '?').join(', ')
        this.prepare(
          `DELETE FROM recovery_entries
             WHERE NOT (state = 'failed'${
               ids.length > 0 ? ` AND node_id NOT IN (${placeholders})` : ''
             })`
        ).run(...ids)
      } else {
        this.prepare('DELETE FROM recovery_entries').run()
      }
      const stmt = this.prepare(
        `INSERT OR REPLACE INTO recovery_entries (
          node_id, task_id, project_id, node_name, source, was_status, needs_continue,
          had_interaction, session_id, priority, state, error, captured_at, continued_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      for (const entry of entries) {
        stmt.run(
          entry.node_id,
          entry.task_id,
          entry.project_id,
          entry.node_name,
          entry.source,
          entry.was_status,
          entry.needs_continue ? 1 : 0,
          entry.had_interaction ? 1 : 0,
          entry.session_id,
          entry.priority,
          entry.state,
          entry.error,
          entry.captured_at,
          entry.continued_at,
          entry.updated_at
        )
      }
    })
  }

  listRecoveryEntries(): RecoveryEntry[] {
    return this.rows(
      `SELECT ${RECOVERY_COLUMNS} FROM recovery_entries ORDER BY priority DESC, captured_at ASC, rowid ASC`,
      toRecoveryEntry
    )
  }

  getRecoveryEntry(nodeId: string): RecoveryEntry | undefined {
    return this.row(
      `SELECT ${RECOVERY_COLUMNS} FROM recovery_entries WHERE node_id = ?`,
      toRecoveryEntry,
      nodeId
    )
  }

  updateRecoveryEntry(
    nodeId: string,
    patch: Partial<
      Pick<RecoveryEntry, 'state' | 'error' | 'continued_at' | 'needs_continue' | 'session_id'>
    >
  ) {
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined)
    if (entries.length === 0) return
    const sets = entries.map(([k]) => `${k} = ?`).join(', ')
    const values = entries.map(([k, v]) => {
      if (k === 'needs_continue') return v ? 1 : 0
      return v as string | number | null
    })
    this.prepare(`UPDATE recovery_entries SET ${sets}, updated_at = ? WHERE node_id = ?`).run(
      ...values,
      Date.now(),
      nodeId
    )
  }

  markRecoveryPendingWhere(states: RecoveryItemState[], target: RecoveryItemState) {
    if (states.length === 0) return
    const placeholders = states.map(() => '?').join(', ')
    this.prepare(
      `UPDATE recovery_entries SET state = ?, updated_at = ? WHERE state IN (${placeholders})`
    ).run(target, Date.now(), ...states)
  }

  claimRecoveryContinue(nodeId: string, continuedAt = Date.now()): boolean {
    const result = this.prepare(
      `UPDATE recovery_entries
         SET continued_at = ?, state = 'continuing', updated_at = ?
         WHERE node_id = ? AND continued_at IS NULL`
    ).run(continuedAt, continuedAt, nodeId)
    return Number(result.changes) > 0
  }

  clearFinishedRecoveryEntries() {
    const states = "'restored', 'continued', 'skipped', 'failed', 'cancelled', 'dormant'"
    this.prepare(`DELETE FROM recovery_entries WHERE state IN (${states})`).run()
  }
}
