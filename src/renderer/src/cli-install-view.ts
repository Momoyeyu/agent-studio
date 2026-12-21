import type { CliInstallAction, CliInstallJob } from './cli-install-types.ts'
import { getInstallHint, type PresetAvailability } from './preset-availability.ts'

export interface CliInstallButtonState {
  action: CliInstallAction
  label: string
  loading: boolean
}

const pendingLabel = (action: CliInstallAction) => (action === 'install' ? '安装中…' : '更新中…')

/** Button state for a builtin row: uninstalled → 安装 (secondary), installed/unprobed → 更新 (ghost). */
export const resolveCliInstallButtonState = (
  installed: boolean | undefined,
  job: CliInstallJob | undefined,
  pending = false
): CliInstallButtonState => {
  if (job?.status === 'running') {
    return { action: job.action, label: pendingLabel(job.action), loading: true }
  }
  const action: CliInstallAction = installed === false ? 'install' : 'update'
  if (pending) return { action, label: pendingLabel(action), loading: true }
  return { action, label: action === 'install' ? '安装' : '更新', loading: false }
}

/** Exact platform command that failed, falling back to the official docs hint. */
export const resolveManualInstallCommand = (
  job: Pick<CliInstallJob, 'command'>,
  preset: PresetAvailability
): string => job.command.trim() || getInstallHint(preset)

// biome-ignore lint/suspicious/noControlCharactersInRegex: strip terminal ANSI escapes from installer output
const ANSI_ESCAPE_PATTERN = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g

/** Last lines / chars of installer output (ANSI-stripped, CR progress lines split) for the failure panel. */
export const tailCliInstallOutput = (
  output: string | undefined,
  maxLines = 12,
  maxChars = 2000
) => {
  const cleaned = (output ?? '').replace(ANSI_ESCAPE_PATTERN, '').replace(/\r\n?/g, '\n').trimEnd()
  if (!cleaned.trim()) return ''
  const tail = cleaned.split('\n').slice(-maxLines).join('\n')
  return tail.length > maxChars ? tail.slice(-maxChars) : tail
}

export const describeCliInstallOutcome = (
  job: CliInstallJob,
  label: string
): { kind: 'success' | 'error'; message: string } => {
  const verb = job.action === 'install' ? '安装' : '更新'
  if (job.status === 'succeeded') return { kind: 'success', message: `${label} 已${verb}` }
  const reason = job.error?.trim()
  return {
    kind: 'error',
    message: reason ? `${label} ${verb}失败：${reason}` : `${label} ${verb}失败`,
  }
}
