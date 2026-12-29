import type { ChatDeltaEvent, ChatResetEvent } from './chat-types.ts'
import type { CliInstallJob } from './cli-installation.ts'
import type { InterruptCapability } from './interrupt.ts'
import type { NativeCapabilities, NativeLaunchOptions } from './native-controls.ts'
import type { Project, Task } from './project-task-types.ts'
import type { RecoveryStatus } from './recovery-types.ts'
import type { ReleaseChannel } from './release-channel.ts'
import type { NodeWorktreeFields } from './worktree.ts'

export * from './chat-types.ts'
export type { CliInstallAction, CliInstallJob, CliInstallJobStatus } from './cli-installation.ts'
export * from './diff-types.ts'
export * from './file-list-types.ts'
export * from './llm.ts'
export * from './native-controls.ts'
export * from './project-task-types.ts'
export * from './recovery-types.ts'
export * from './session-history.ts'
export * from './ui-settings.ts'
export * from './voice-polish.ts'
export * from './worktree.ts'

export type NodeRole = 'leader' | 'worker'
export type NodeStatus = 'starting' | 'running' | 'idle' | 'stopped' | 'exited'
export type DetectedModelSource = 'config' | 'session'

export interface AppInfo {
  version: string
  display_version: string
  channel: ReleaseChannel
  app_name: string
  platform: string
}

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

export type {
  BusyDeliveryMode,
  InterruptCapability,
  InterruptOutcome,
  MessageDeliveryResult,
  NodeInterruptResult,
} from './interrupt.ts'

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
  interrupt?: InterruptCapability
  native?: NativeCapabilities
  /** Options that always take the next token as their value, e.g. Codex `-c key=value`. */
  value_flags?: string[]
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
  // Computed at runtime by the kernel's local CLI probe; never persisted to SQLite.
  installed?: boolean
  install_hint?: string
}

export interface CommandPresetInput {
  id: string
  base_preset_id?: string | null
  display_name: string
  command: string
  args?: string[]
  env?: Record<string, string>
}

export type SessionIssue = 'missing_transcript' | 'owner_conflict' | 'spawn_fault'

export interface AgentNode extends NodeWorktreeFields, NativeLaunchOptions {
  id: string
  task_id: string
  parent_id: string | null
  name: string
  role: NodeRole
  emoji: string | null
  preset_id: string
  // Derived by the kernel at presentation time when `preset_id` is no longer in `command_presets`;
  // never persisted to SQLite.
  resolved_brand?: string | null
  model: string | null
  detected_model?: string | null
  detected_model_source?: DetectedModelSource | null
  mode: PermissionMode
  startup_command: string | null
  cwd: string
  status: NodeStatus
  session_id: string | null
  session_issue?: SessionIssue | null
  session_issue_detail?: string | null
  user_stopped?: number
  keep_awake?: number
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
  /** Destination segment of this handoff; targets the one-step return. */
  segment_id?: string | null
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

export type StudioEvent =
  | { type: 'nodes'; task_id: string; nodes: AgentNode[] }
  | { type: 'projects'; projects: Project[] }
  | { type: 'tasks'; project_id: string | null; tasks: Task[] }
  | { type: 'presets'; presets: CommandPreset[] }
  | { type: 'cli_install'; job: CliInstallJob }
  | { type: 'terminal'; node_id: string; data: string; end_offset: number; boot_id?: string }
  | { type: 'handoff'; handoff: NodeHandoffState }
  | { type: 'handoff_cleared'; node_id: string }
  | { type: 'interaction'; interaction: NodeInteractionState }
  | { type: 'interaction_cleared'; node_id: string; task_id?: string }
  | { type: 'recovery'; status: RecoveryStatus }
  | { type: 'reports'; task_id: string }
  | { type: 'draft_restored'; node_id: string; task_id: string; chars: number }
  | { type: 'input_rejected'; node_id: string; message: string }
  | ChatDeltaEvent
  | ChatResetEvent

export interface RecruitInput extends NativeLaunchOptions {
  task_id: string
  parent_id?: string | null
  root?: boolean
  name: string
  preset_id?: string
  model?: string | null
  mode?: PermissionMode
  startup_command?: string | null
  session_id?: string | null
  cwd?: string | null
  worktree?: boolean
  worktree_base?: string | null
  worktree_repo_root?: string | null
  brief?: string | null
  start?: boolean
}

export interface CreateTaskInput extends NativeLaunchOptions {
  project_id?: string | null
  cwd?: string | null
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

export interface UpdateNodeSettingsInput extends NativeLaunchOptions {
  task_id: string
  target: string
  name?: string
  emoji?: string | null
  preset_id?: string
  model?: string | null
  mode?: PermissionMode
  startup_command?: string | null
  keep_awake?: boolean
}

export interface HandoffNodeInput extends NativeLaunchOptions {
  task_id: string
  target: string
  cwd?: string | null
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
