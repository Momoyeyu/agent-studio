export const KERNEL_PROTOCOL_VERSION = 1

export type QuitBehavior = 'ask' | 'keep_running' | 'stop_all'

export const isQuitBehavior = (value: unknown): value is QuitBehavior =>
  value === 'ask' || value === 'keep_running' || value === 'stop_all'

export interface DaemonStatus {
  running: boolean
  attached: boolean
  pid: number
  app_version: string
  protocol_version: number
  started_at: number
  active_agents: number
}

export interface KernelHealth {
  ok: boolean
  protocol_version: number
  app_version: string
  pid: number
  attached: boolean
}

export interface KernelDaemonRegistration {
  pid: number
  url: string
  token: string
  protocol_version: number
  app_version: string
  db_path: string
  started_at: number
  heartbeat_at: number
}
