import type { QuitBehavior } from './daemon.ts'
import type { NodeStatus } from './types.ts'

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
