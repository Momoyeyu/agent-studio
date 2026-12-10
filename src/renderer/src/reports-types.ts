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
}

export interface ReportsBridge {
  listReports: (taskId: string) => Promise<{ items: UserReport[]; lastReadAt: number | null }>
  deleteReport: (reportId: string) => Promise<void>
  markReportsRead: (taskId: string) => Promise<void>
}

export const REPORTS_PANEL_OPEN_STORAGE_KEY = 'agent-studio-reports-panel-open'
export const REPORTS_PANEL_WIDTH_STORAGE_KEY = 'agent-studio-reports-panel-width'
export const REPORTS_PANEL_DEFAULT_WIDTH = 360
export const REPORTS_PANEL_MIN_WIDTH = 280
export const REPORTS_PANEL_MAX_WIDTH = 640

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

export const sortReportsChronologically = (items: readonly UserReport[]): UserReport[] =>
  [...items].sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))

export const countUnreadReports = (
  items: readonly UserReport[],
  lastReadAt: number | null | undefined
): number => {
  if (items.length === 0) return 0
  const threshold = lastReadAt ?? 0
  let count = 0
  for (const item of items) {
    if (item.created_at > threshold) count += 1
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

export const computeMarkReportsReadTimestamp = (
  items: readonly UserReport[],
  now = Date.now()
): number => {
  let latest = now
  for (const item of items) {
    if (item.created_at > latest) latest = item.created_at
  }
  return latest
}

export const formatReportMarkdown = (report: Pick<UserReport, 'title' | 'body'>): string => {
  const title = report.title?.trim()
  return title ? `# ${title}\n\n${report.body}` : report.body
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
  if (diffSeconds >= 0 && diffSeconds < 45 && isSameCalendarDay(date, current)) {
    return { relative: '刚刚', absolute }
  }
  if (diffSeconds >= 0 && diffSeconds < 3600 && isSameCalendarDay(date, current)) {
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
