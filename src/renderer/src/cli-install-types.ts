// Local mirror of the frozen 0.8.1 one-click CLI install contract. Kernel writes the identical
// definitions into `src/shared/types.ts`; integration switches renderer imports to shared.
export type CliInstallAction = 'install' | 'update'

export type CliInstallJobStatus = 'running' | 'succeeded' | 'failed'

export interface CliInstallJob {
  preset_id: string
  action: CliInstallAction
  status: CliInstallJobStatus
  command: string
  started_at: number
  finished_at?: number
  error?: string
  output?: string
}

export interface CliInstallStudioEvent {
  type: 'cli_install'
  job: CliInstallJob
}
