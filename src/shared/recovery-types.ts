import type { NodeStatus } from './types.ts'

export interface RecoverySettings {
  auto_restore_on_startup: boolean
  auto_continue_interrupted: boolean
  auto_sleep_idle_minutes?: number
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
  | 'dormant'

export type RecoverySource = 'shutdown' | 'crash'
export type RecoveryPhase = 'idle' | 'running' | 'completed' | 'cancelled'

export interface RecoveryEntry {
  node_id: string
  task_id: string
  project_id: string | null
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
  dormant: number
  continue_targets: number
  continued: number
  failed: number
  skipped: number
  started_at: number | null
  finished_at: number | null
  items: RecoveryEntry[]
}

export type RecoveryStatusCounts = Pick<
  RecoveryStatus,
  'restored' | 'dormant' | 'continue_targets' | 'continued' | 'failed' | 'skipped'
>

export const countRecoveryStatus = (items: readonly RecoveryEntry[]): RecoveryStatusCounts => {
  const counts: RecoveryStatusCounts = {
    restored: 0,
    dormant: 0,
    continue_targets: 0,
    continued: 0,
    failed: 0,
    skipped: 0,
  }
  for (const item of items) {
    if (item.state === 'restored' || item.state === 'continuing' || item.state === 'continued') {
      counts.restored += 1
    }
    if (item.state === 'dormant') counts.dormant += 1
    if (item.needs_continue && item.state !== 'skipped' && item.state !== 'dormant') {
      counts.continue_targets += 1
    }
    if (item.state === 'continued') counts.continued += 1
    if (item.state === 'failed') counts.failed += 1
    if (item.state === 'skipped') counts.skipped += 1
  }
  return counts
}

export type RecoveryBannerKind = 'hidden' | 'running' | 'success' | 'failed'

type RecoveryBannerStatus = Pick<RecoveryStatus, 'phase' | 'failed' | 'restored' | 'started_at'>

export const isRecoverySuccessStatus = (status: RecoveryBannerStatus | null | undefined): boolean =>
  Boolean(status && status.phase === 'completed' && status.failed === 0 && status.restored > 0)

export const shouldAutoDismissRecovery = (
  status: RecoveryBannerStatus | null | undefined
): boolean => Boolean(status && isRecoverySuccessStatus(status) && status.started_at !== null)

export const resolveRecoveryBannerKind = (
  status: RecoveryStatus | null | undefined,
  autoDismissedRun: number | null = null
): RecoveryBannerKind => {
  if (!status || status.phase === 'idle' || status.total === 0) return 'hidden'
  if (status.phase === 'running') return 'running'
  if (status.phase === 'completed' && status.failed === 0) {
    if (status.restored <= 0) return 'hidden'
    if (status.started_at !== null && autoDismissedRun === status.started_at) return 'hidden'
    return 'success'
  }
  return 'failed'
}

export const formatRecoverySuccessSummary = (
  status: Pick<RecoveryStatus, 'restored' | 'continued' | 'continue_targets' | 'dormant'>
): string => {
  const base = `已恢复 ${status.restored} 个 Agent`
  const continued =
    status.continue_targets > 0 ? `，其中 ${status.continued} 个已自动发送 continue 续跑` : ''
  const dormant = status.dormant > 0 ? `，${status.dormant} 个休眠中` : ''
  return `${base}${continued}${dormant}`
}

export const getRecoveryProgress = (
  status: Pick<RecoveryStatus, 'total' | 'restored' | 'continued' | 'continue_targets' | 'dormant'>
): { totalSteps: number; doneSteps: number; progressPct: number } => {
  const totalSteps = Math.max(1, status.total + status.continue_targets)
  const doneSteps = Math.min(totalSteps, status.restored + status.continued + status.dormant)
  return { totalSteps, doneSteps, progressPct: Math.round((doneSteps / totalSteps) * 100) }
}

export const selectRecoveryDetailEntries = (items: readonly RecoveryEntry[]): RecoveryEntry[] => {
  const failed = items.filter((entry) => entry.state === 'failed')
  if (failed.length > 0) return failed
  return items.filter((entry) => entry.state === 'cancelled' || entry.state === 'skipped')
}

export const formatRecoveryStatusSummary = (status: RecoveryStatus | null | undefined): string => {
  if (!status || status.total === 0) return '本次启动没有需要恢复的 Agent 会话。'
  const parts = [
    `共 ${status.total} 个会话`,
    `已启动 ${status.restored}`,
    `已续跑 ${status.continued}`,
  ]
  if (status.failed > 0) parts.push(`失败 ${status.failed}`)
  if (status.skipped > 0) parts.push(`已跳过 ${status.skipped}`)
  if (status.dormant > 0) parts.push(`休眠 ${status.dormant}`)
  return parts.join(' · ')
}
