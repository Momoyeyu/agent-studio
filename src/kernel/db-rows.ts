import type {
  AgentNode,
  CommandPreset,
  MessageDelivery,
  MessageKind,
  NodeRole,
  NodeStatus,
  PermissionMode,
  Project,
  RecoveryEntry,
  RecoveryItemState,
  RecoverySource,
  SessionIssue,
  StudioMessage,
  Task,
  UserReport,
} from '../shared/types.ts'

export type Row = Record<string, unknown>

export const parseJson = <T>(raw: unknown, fallback: T): T => {
  if (typeof raw !== 'string') return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export const toProject = (r: Row): Project => {
  const stored = parseJson<unknown>(r.directories, [])
  const directories = Array.isArray(stored)
    ? stored.filter((dir): dir is string => typeof dir === 'string' && dir.length > 0)
    : []
  if (directories.length === 0 && typeof r.root_dir === 'string' && r.root_dir) {
    directories.push(r.root_dir)
  }
  return {
    id: String(r.id),
    name: String(r.name),
    directories,
    root_dir: directories[0] ?? '',
    emoji: r.emoji === null || r.emoji === undefined ? null : String(r.emoji),
    created_at: Number(r.created_at),
    updated_at: Number(r.updated_at),
  }
}

export const toTask = (r: Row): Task => ({
  id: String(r.id),
  project_id: r.project_id === null || r.project_id === undefined ? null : String(r.project_id),
  storage_dir: r.storage_dir === null || r.storage_dir === undefined ? null : String(r.storage_dir),
  name: String(r.name),
  root_node_id: String(r.root_node_id),
  pinned_at: typeof r.pinned_at === 'number' ? r.pinned_at : null,
  archived_at: typeof r.archived_at === 'number' ? r.archived_at : null,
  created_at: Number(r.created_at),
  updated_at: Number(r.updated_at),
})

export const NODE_COLUMNS = `id, task_id, parent_id, name, role, emoji, preset_id, model, detected_model, detected_model_source,
  mode, startup_command, cwd, status, session_id, session_issue, sort_order, unread_count, last_active_at, exit_code, created_at, updated_at,
  worktree_managed, worktree_branch, worktree_base, user_stopped, session_issue_detail, keep_awake, worktree_repo_root,
  effort, swarm`

export type NodeRow = [
  id: string,
  task_id: string,
  parent_id: string | null,
  name: string,
  role: NodeRole,
  emoji: string | null,
  preset_id: string,
  model: string | null,
  detected_model: string | null,
  detected_model_source: string | null,
  mode: PermissionMode,
  startup_command: string | null,
  cwd: string,
  status: NodeStatus,
  session_id: string | null,
  session_issue: SessionIssue | null,
  sort_order: number,
  unread_count: number,
  last_active_at: number | null,
  exit_code: number | null,
  created_at: number,
  updated_at: number,
  worktree_managed: number | null,
  worktree_branch: string | null,
  worktree_base: string | null,
  user_stopped: number | null,
  session_issue_detail: string | null,
  keep_awake: number | null,
  worktree_repo_root: string | null,
  effort: string | null,
  swarm: number | null,
]

export const toNode = ([
  id,
  task_id,
  parent_id,
  name,
  role,
  emoji,
  preset_id,
  model,
  detected_model,
  detected_model_source,
  mode,
  startup_command,
  cwd,
  status,
  session_id,
  session_issue,
  sort_order,
  unread_count,
  last_active_at,
  exit_code,
  created_at,
  updated_at,
  worktree_managed,
  worktree_branch,
  worktree_base,
  user_stopped,
  session_issue_detail,
  keep_awake,
  worktree_repo_root,
  effort,
  swarm,
]: NodeRow): AgentNode => ({
  id,
  task_id,
  parent_id: parent_id ?? null,
  name,
  role,
  emoji: emoji ?? null,
  preset_id,
  model: model ?? null,
  detected_model: detected_model ?? null,
  detected_model_source:
    detected_model_source === 'config' || detected_model_source === 'session'
      ? detected_model_source
      : null,
  mode,
  startup_command: startup_command ?? null,
  cwd,
  status,
  session_id: session_id ?? null,
  session_issue:
    session_issue === 'missing_transcript' ||
    session_issue === 'owner_conflict' ||
    session_issue === 'spawn_fault'
      ? session_issue
      : null,
  session_issue_detail: session_issue_detail ?? null,
  user_stopped: Number(user_stopped ?? 0),
  keep_awake: Number(keep_awake ?? 0),
  sort_order: sort_order ?? 0,
  unread_count: unread_count ?? 0,
  last_active_at: last_active_at ?? null,
  exit_code: exit_code ?? null,
  created_at,
  updated_at,
  worktree_managed:
    worktree_managed === null || worktree_managed === undefined
      ? null
      : Number(worktree_managed) === 1,
  worktree_branch: worktree_branch ?? null,
  worktree_base: worktree_base ?? null,
  worktree_repo_root: worktree_repo_root ?? null,
  effort: effort ?? null,
  swarm: swarm === null || swarm === undefined ? null : swarm === 1,
})

export const toPreset = (r: Row): CommandPreset => ({
  id: String(r.id),
  base_preset_id:
    r.base_preset_id === null || r.base_preset_id === undefined ? null : String(r.base_preset_id),
  display_name: String(r.display_name),
  command: String(r.command),
  args: parseJson<string[]>(r.args, []),
  env: parseJson<Record<string, string>>(r.env, {}),
  is_builtin: Number(r.is_builtin) === 1,
  created_at: Number(r.created_at),
  updated_at: Number(r.updated_at),
})

export const toMessage = (r: Row): StudioMessage => ({
  id: String(r.id),
  task_id: String(r.task_id),
  from_node_id:
    r.from_node_id === null || r.from_node_id === undefined ? null : String(r.from_node_id),
  to_node_id: String(r.to_node_id),
  kind: String(r.kind) as MessageKind,
  body: String(r.body),
  delivery: String(r.delivery) as MessageDelivery,
  delivery_reason:
    r.delivery_reason === null || r.delivery_reason === undefined
      ? null
      : String(r.delivery_reason),
  created_at: Number(r.created_at),
  delivered_at:
    r.delivered_at === null || r.delivered_at === undefined ? null : Number(r.delivered_at),
})

export const RECOVERY_COLUMNS = `node_id, task_id, (SELECT project_id FROM tasks WHERE tasks.id = recovery_entries.task_id) AS project_id, node_name, source, was_status, needs_continue, had_interaction,
  session_id, priority, state, error, captured_at, continued_at, updated_at`

export type RecoveryRow = [
  node_id: string,
  task_id: string,
  project_id: string | null,
  node_name: string,
  source: RecoverySource,
  was_status: NodeStatus,
  needs_continue: number,
  had_interaction: number,
  session_id: string | null,
  priority: number,
  state: RecoveryItemState,
  error: string | null,
  captured_at: number,
  continued_at: number | null,
  updated_at: number,
]

export const toRecoveryEntry = ([
  node_id,
  task_id,
  project_id,
  node_name,
  source,
  was_status,
  needs_continue,
  had_interaction,
  session_id,
  priority,
  state,
  error,
  captured_at,
  continued_at,
  updated_at,
]: RecoveryRow): RecoveryEntry => ({
  node_id,
  task_id,
  project_id,
  node_name,
  source: source === 'crash' ? 'crash' : 'shutdown',
  was_status,
  needs_continue: needs_continue === 1,
  had_interaction: had_interaction === 1,
  session_id: session_id ?? null,
  priority: priority ?? 0,
  state,
  error: error ?? null,
  captured_at,
  continued_at: continued_at ?? null,
  updated_at,
})

export const toUserReport = (r: Row): UserReport => ({
  id: String(r.id),
  task_id: String(r.task_id),
  node_id: String(r.node_id),
  node_name: String(r.node_name),
  preset_id: r.preset_id === null || r.preset_id === undefined ? null : String(r.preset_id),
  emoji: r.emoji === null || r.emoji === undefined ? null : String(r.emoji),
  title: r.title === null || r.title === undefined ? null : String(r.title),
  body: String(r.body),
  created_at: Number(r.created_at),
  node_role: r.node_role === 'leader' ? 'leader' : 'worker',
})
