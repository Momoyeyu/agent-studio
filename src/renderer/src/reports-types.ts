import type { NodeRole, UserReport } from '../../shared/types.ts'

export type { UserReport }

export const resolveReportNodeName = (
  report: Pick<UserReport, 'node_name'>,
  currentName?: string
) => currentName?.trim() || report.node_name.trim() || 'Agent'

export const resolveReportNodeRole = (
  userReport: { node_role?: NodeRole | null },
  fallbackRole?: NodeRole | null
): NodeRole | null => userReport.node_role ?? fallbackRole ?? null

export const SIDEBAR_MIN_WIDTH = 220
export const SIDEBAR_MAX_WIDTH = 440
export const SIDEBAR_OPEN_STORAGE_KEY = 'agent-studio-sidebar-open'
export const REPORTS_PANEL_OPEN_STORAGE_KEY = 'agent-studio-reports-panel-open'
export const REPORTS_PANEL_WIDTH_STORAGE_KEY = 'agent-studio-reports-panel-width'
export const REPORTS_PANEL_OVERLAY_WIDTH_STORAGE_KEY = 'agent-studio-reports-overlay-width'
export const REPORTS_PANEL_DEFAULT_WIDTH = 360
export const REPORTS_PANEL_MIN_WIDTH = 280
export const REPORTS_PANEL_MAX_WIDTH = 480

export type ReportsScope = 'task' | 'project'

export const reportsScopeStorageKey = (projectId: string | null) =>
  projectId === null
    ? 'agent-studio-reports-scope-independent'
    : `agent-studio-reports-scope:${projectId}`

export const parseReportsScope = (raw: string | null): ReportsScope =>
  raw === 'project' ? 'project' : 'task'

export const clampReportsPanelWidth = (value: number): number => {
  if (!Number.isFinite(value)) return REPORTS_PANEL_DEFAULT_WIDTH
  return Math.min(REPORTS_PANEL_MAX_WIDTH, Math.max(REPORTS_PANEL_MIN_WIDTH, Math.round(value)))
}

export const parseReportsPanelWidth = (raw: string | null): number => {
  if (!raw) return REPORTS_PANEL_DEFAULT_WIDTH
  const parsed = Number(raw)
  return Number.isFinite(parsed) ? clampReportsPanelWidth(parsed) : REPORTS_PANEL_DEFAULT_WIDTH
}

export const parseReportsPanelOpen = (raw: string | null): boolean => raw !== '0'

export const sortReportsChronologically = (userReports: readonly UserReport[]): UserReport[] =>
  [...userReports].sort((a, b) => a.created_at - b.created_at)

export const mergeProjectReports = (
  reportsByTask: Readonly<Record<string, UserReport[]>>,
  taskIds: readonly string[]
): UserReport[] => {
  const merged: UserReport[] = []
  for (const taskId of taskIds) {
    const items = reportsByTask[taskId]
    if (items) merged.push(...items)
  }
  return sortReportsChronologically(merged)
}

const isSameReport = (a: UserReport, b: UserReport): boolean => {
  if (a === b) return true
  const keys = Object.keys(a) as (keyof UserReport)[]
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key])
}

// Keep existing report references stable across refreshes so memoized Markdown cards
// don't re-parse or re-render when an unrelated report arrives.
export const reuseUnchangedReports = (
  previous: UserReport[],
  incoming: readonly UserReport[]
): UserReport[] => {
  const prevById = new Map(previous.map((item) => [item.id, item]))
  let unchanged = previous.length === incoming.length
  const next = incoming.map((item, index) => {
    const prev = prevById.get(item.id)
    if (!prev || !isSameReport(prev, item)) {
      unchanged = false
      return item
    }
    if (previous[index] !== prev) unchanged = false
    return prev
  })
  return unchanged ? previous : next
}

export const countUnreadReports = (
  userReports: readonly UserReport[],
  lastReadAt: number | null | undefined
): number => {
  if (userReports.length === 0) return 0
  const threshold = lastReadAt ?? 0
  let count = 0
  for (const userReport of userReports) {
    if (userReport.created_at > threshold) count += 1
  }
  return count
}

export const mergeReportsLastReadAt = (
  remoteLastReadAt: number | null | undefined,
  localReadFloor = 0
): number | null => {
  const latest = Math.max(remoteLastReadAt ?? 0, localReadFloor)
  return latest > 0 ? latest : null
}

export const isReportUnread = (
  report: UserReport,
  lastReadByTask: Readonly<Record<string, number | null>>
): boolean =>
  Object.hasOwn(lastReadByTask, report.task_id) &&
  report.created_at > (lastReadByTask[report.task_id] ?? 0)

export const findFirstUnreadReportId = (
  reports: readonly UserReport[],
  lastReadByTask: Readonly<Record<string, number | null>>
): string | null => reports.find((report) => isReportUnread(report, lastReadByTask))?.id ?? null

export interface WorkspaceScopeKey {
  projectId: string | null
  taskId: string | null
}

export const hasWorkspaceScopeChanged = (
  prev: WorkspaceScopeKey,
  next: WorkspaceScopeKey
): boolean => prev.projectId !== next.projectId || prev.taskId !== next.taskId

export const formatReportMarkdown = (userReport: Pick<UserReport, 'title' | 'body'>): string => {
  const title = userReport.title?.trim()
  return title ? `# ${title}\n\n${userReport.body}` : userReport.body
}

const pad2 = (value: number): string => String(value).padStart(2, '0')

const isSameCalendarDay = (a: Date, b: Date): boolean =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate()

export const formatReportTimestamp = (
  timestamp: number,
  now = Date.now()
): { relative: string; absolute: string } => {
  const date = new Date(timestamp)
  const current = new Date(now)
  if (Number.isNaN(date.getTime())) return { relative: '', absolute: '' }

  const timeText = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
  const absolute = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${timeText}:${pad2(date.getSeconds())}`

  const diffSeconds = Math.floor((now - timestamp) / 1000)
  if (diffSeconds >= -60 && diffSeconds < 45) {
    return { relative: '刚刚', absolute }
  }
  if (diffSeconds >= 0 && diffSeconds < 3600) {
    return { relative: `${Math.max(1, Math.floor(diffSeconds / 60))} 分钟前`, absolute }
  }
  if (isSameCalendarDay(date, current)) {
    return { relative: timeText, absolute }
  }
  const yesterday = new Date(current.getFullYear(), current.getMonth(), current.getDate() - 1)
  if (isSameCalendarDay(date, yesterday)) {
    return { relative: `昨天 ${timeText}`, absolute }
  }
  if (date.getFullYear() === current.getFullYear()) {
    return {
      relative: `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${timeText}`,
      absolute,
    }
  }
  return {
    relative: `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${timeText}`,
    absolute,
  }
}
