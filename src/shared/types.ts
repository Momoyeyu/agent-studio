import type { DaemonStatus, QuitBehavior } from './daemon.ts'
import type { NodeWorktreeFields } from './worktree.ts'

export * from './daemon.ts'
export * from './worktree.ts'

export type NodeRole = 'leader' | 'worker'
export type NodeMovePosition = 'inside' | 'before' | 'after'
export type NodeStatus = 'starting' | 'running' | 'idle' | 'stopped' | 'exited'
export type DetectedModelSource = 'config' | 'session'

export type PermissionMode =
  | 'default'
  | 'auto'
  | 'full-access'
  | 'plan'
  | 'accept-edits'
  | (string & Record<never, never>)

export interface PermissionModeOption {
  id: string
  label: string
  args: string[]
}

export type SessionCaptureSpec =
  | { kind: 'glob-newest'; pattern: string }
  | { kind: 'stdout-regex'; pattern: string }

export interface PresetCapabilities {
  brand: string
  display_name: string
  command: string
  permission_modes: PermissionModeOption[]
  model_args?: (model: string) => string[]
  mode_args?: { auto?: string[]; full_access?: string[] }
  resume_args?: (sessionId: string) => string[]
  session_capture?: SessionCaptureSpec
  prompt_ready?: RegExp
  paste_style?: 'bracketed' | 'plain'
}

export interface CommandPreset {
  id: string
  base_preset_id: string | null
  display_name: string
  command: string
  args: string[]
  env: Record<string, string>
  is_builtin: boolean
  created_at: number
  updated_at: number
}

export interface CommandPresetInput {
  id: string
  base_preset_id?: string | null
  display_name: string
  command: string
  args?: string[]
  env?: Record<string, string>
}

export interface Project {
  id: string
  name: string
  root_dir: string
  emoji: string | null
  created_at: number
  updated_at: number
}

export interface Task {
  id: string
  project_id: string
  name: string
  root_node_id: string
  created_at: number
  updated_at: number
}

export interface AgentNode extends NodeWorktreeFields {
  id: string
  task_id: string
  parent_id: string | null
  name: string
  role: NodeRole
  emoji: string | null
  preset_id: string
  model: string | null
  detected_model?: string | null
  detected_model_source?: DetectedModelSource | null
  mode: PermissionMode
  startup_command: string | null
  cwd: string
  status: NodeStatus
  session_id: string | null
  sort_order: number
  unread_count: number
  last_active_at: number | null
  exit_code: number | null
  created_at: number
  updated_at: number
}

export type MessageKind = 'user' | 'send' | 'report' | 'system'
export type MessageDelivery = 'pending' | 'delivered' | 'failed'
export interface StudioMessage {
  id: string
  task_id: string
  from_node_id: string | null
  to_node_id: string
  kind: MessageKind
  body: string
  delivery: MessageDelivery
  created_at: number
  delivered_at: number | null
}

export type NodeHandoffStatus = 'starting' | 'waiting_user' | 'sending' | 'delivered' | 'failed'

export interface NodeHandoffState {
  id: string
  task_id: string
  node_id: string
  status: NodeHandoffStatus
  from_label: string
  to_label: string
  previous_session_id: string | null
  handoff_file: string | null
  transcript_paths: string[]
  prompt: string
  reason: string | null
  updated_at: number
}

export type NodeInteractionKind =
  | 'trust'
  | 'migration'
  | 'question'
  | 'permission'
  | 'login'
  | 'modal'

export interface NodeInteractionState {
  id: string
  task_id: string
  node_id: string
  kind: NodeInteractionKind
  label: string
  excerpt: string
  detected_at: number
  updated_at: number
  notified_parent_at: number | null
  escalated_to_user: boolean
  escalation_note: string | null
}

export interface NodeKeyInput {
  task_id: string
  target: string
  keys?: string[]
  text?: string
  submit?: boolean
  delay_ms?: number
  note?: string | null
}

export interface NodeKeyResult {
  node_id: string
  sent_steps: number
  screen_after: string
  interaction_after: NodeInteractionState | null
}

export interface StudioSnapshot {
  projects: Project[]
  tasks: Task[]
  nodes: AgentNode[]
  presets: CommandPreset[]
  handoffs?: NodeHandoffState[]
  interactions?: NodeInteractionState[]
  daemon?: DaemonStatus
  kernel_boot_id?: string
}

export interface TerminalKittyState {
  main_flags: number
  main_stack: number[]
  alt_flags: number
  alt_stack: number[]
  alt_active: boolean
}

export interface TerminalSnapshot {
  data: string
  total_chars: number
  cols?: number
  rows?: number
  serialized?: boolean
  /** A live PTY has not written its first frame. Replace this disk preview when it does. */
  startup_preview?: boolean
  kitty_flags?: number
  kitty_state?: TerminalKittyState
  boot_id?: string
}

export interface RecoverySettings {
  auto_restore_on_startup: boolean
  auto_continue_interrupted: boolean
  quit_behavior: QuitBehavior
}

export type RecoveryItemState =
  | 'pending'
  | 'starting'
  | 'restored'
  | 'continuing'
  | 'continued'
  | 'skipped'
  | 'failed'
  | 'cancelled'

export type RecoverySource = 'shutdown' | 'crash'
export type RecoveryPhase = 'idle' | 'running' | 'completed' | 'cancelled'

export interface RecoveryEntry {
  node_id: string
  task_id: string
  project_id: string
  node_name: string
  source: RecoverySource
  was_status: NodeStatus
  needs_continue: boolean
  had_interaction: boolean
  session_id: string | null
  priority: number
  state: RecoveryItemState
  error: string | null
  captured_at: number
  continued_at: number | null
  updated_at: number
}

export interface RecoveryStatus {
  phase: RecoveryPhase
  source: RecoverySource | null
  total: number
  restored: number
  continue_targets: number
  continued: number
  failed: number
  skipped: number
  started_at: number | null
  finished_at: number | null
  items: RecoveryEntry[]
}

export type StudioEvent =
  | { type: 'nodes'; task_id: string; nodes: AgentNode[] }
  | { type: 'projects'; projects: Project[] }
  | { type: 'tasks'; project_id: string; tasks: Task[] }
  | { type: 'presets'; presets: CommandPreset[] }
  | { type: 'terminal'; node_id: string; data: string; end_offset: number; boot_id?: string }
  | { type: 'handoff'; handoff: NodeHandoffState }
  | { type: 'handoff_cleared'; node_id: string }
  | { type: 'interaction'; interaction: NodeInteractionState }
  | { type: 'interaction_cleared'; node_id: string; task_id?: string }
  | { type: 'recovery'; status: RecoveryStatus }
  | { type: 'daemon'; status: DaemonStatus }
  | { type: 'reports'; task_id: string }

export interface RecruitInput {
  task_id: string
  parent_id?: string | null
  name: string
  role?: NodeRole
  preset_id?: string
  model?: string | null
  mode?: PermissionMode
  startup_command?: string | null
  session_id?: string | null
  cwd?: string | null
  worktree?: boolean
  worktree_base?: string | null
  brief?: string | null
  start?: boolean
}

export interface CreateProjectInput {
  name: string
  root_dir: string
  emoji?: string | null
}

export interface CreateTaskInput {
  project_id: string
  name: string
  root_name?: string
  preset_id?: string
  model?: string | null
  mode?: PermissionMode
  startup_command?: string | null
  session_id?: string | null
}

export interface SendMessageInput {
  task_id: string
  from_node_id: string | null
  targets: string[]
  body: string
  kind?: MessageKind
  interrupt?: boolean
}

export interface HandoffNodeInput {
  task_id: string
  target: string
  preset_id?: string
  model?: string | null
  mode?: PermissionMode
  startup_command?: string | null
  session_id?: string | null
  handoff?: boolean
  handoff_note?: string | null
  restart?: boolean
}

export interface HandoffNodeResult {
  node: AgentNode
  handoff_queued: boolean
  previous_session_id: string | null
  transcript_paths: string[]
  handoff_file?: string | null
  handoff_state?: NodeHandoffState | null
}

export interface ResolvedLaunch {
  command: string
  args: string[]
  env: Record<string, string>
  brand: string
  capabilities: PresetCapabilities | null
  freshSessionId?: string | null
}

export interface DiscoveredModel {
  id: string
  label?: string
  description?: string
  source: 'config' | 'recent' | 'builtin'
}

export interface PresetModelsResult {
  models: DiscoveredModel[]
  default_model: string | null
}

export interface RuntimeSyncFailure {
  path: string
  error: string
}

export interface CliShimStatus {
  bin_dir: string
  up_to_date: boolean
  installed_paths: string[]
  targets: string[]
  failures: RuntimeSyncFailure[]
}

export interface SkillStatus {
  installed: boolean
  up_to_date: boolean
  installed_paths: string[]
  missing_paths: string[]
  targets: string[]
  skill_hash: string
  auto_updated: boolean
  last_sync_at: string | null
  sync_errors: RuntimeSyncFailure[]
  cli_shim: CliShimStatus
}

export interface ClipboardImageResult {
  hasImage: boolean
  filePath?: string
  relativePath?: string
}

export interface UserReport {
  id: string
  task_id: string
  node_id: string
  node_name: string
  preset_id: string | null
  emoji: string | null
  title: string | null
  body: string
  created_at: number
  node_role: NodeRole
}
