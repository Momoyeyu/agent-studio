export type QuitBehavior = 'ask' | 'keep_running' | 'stop_all'

export interface DaemonStatus {
  running: boolean
  attached: boolean
  pid: number
  app_version: string
  protocol_version: number
  started_at: number
  active_agents: number
}

export interface StudioDaemonEvent {
  type: 'daemon'
  status: DaemonStatus
}

export interface SnapshotWithDaemon {
  daemon?: DaemonStatus
}

export const isQuitBehavior = (value: unknown): value is QuitBehavior =>
  value === 'ask' || value === 'keep_running' || value === 'stop_all'

export const readQuitBehavior = (settings: unknown): QuitBehavior => {
  const value = (settings as { quit_behavior?: unknown } | null | undefined)?.quit_behavior
  return isQuitBehavior(value) ? value : 'ask'
}
