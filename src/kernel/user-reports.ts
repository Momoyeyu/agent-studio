import type { UserReport } from '../shared/types.ts'
import type { StudioDb } from './db.ts'

export const MAX_USER_REPORT_BODY_BYTES = 64 * 1024
export const MAX_USER_REPORT_TITLE_LENGTH = 200

const requireReportNode = (db: StudioDb, nodeId: string) => {
  const node = db.getNode(nodeId)
  if (!node) throw new Error(`Node not found: ${nodeId}`)
  return node
}

const requireReportTask = (db: StudioDb, taskId: string) => {
  if (!db.getTask(taskId)) throw new Error(`Task not found: ${taskId}`)
}

export const createUserReport = (
  db: StudioDb,
  input: { node_id: string; title?: string | null; body: string }
): UserReport => {
  const node = requireReportNode(db, input.node_id)
  const body = input.body.trim()
  if (!body) throw new Error('Report body is required')
  const bodyBytes = Buffer.byteLength(body, 'utf8')
  if (bodyBytes > MAX_USER_REPORT_BODY_BYTES) {
    throw new Error(
      `Report body is too large (${bodyBytes} bytes; max ${MAX_USER_REPORT_BODY_BYTES} bytes). Summarize the key result instead of pasting raw logs.`
    )
  }
  const normalizedTitle =
    typeof input.title === 'string' ? input.title.replace(/\s+/g, ' ').trim() : ''
  const title = normalizedTitle
    ? Array.from(normalizedTitle).slice(0, MAX_USER_REPORT_TITLE_LENGTH).join('')
    : null
  return db.insertUserReport({
    task_id: node.task_id,
    node_id: node.id,
    node_name: node.name,
    preset_id: node.preset_id,
    emoji: node.emoji,
    title,
    body,
    node_role: node.role,
  })
}

export const listUserReports = (
  db: StudioDb,
  taskId: string
): { items: UserReport[]; lastReadAt: number | null } => {
  requireReportTask(db, taskId)
  return { items: db.listUserReports(taskId), lastReadAt: db.getReportsLastReadAt(taskId) }
}

export const deleteUserReport = (db: StudioDb, reportId: string): UserReport | null => {
  const existing = db.getUserReport(reportId)
  if (!existing) return null
  db.deleteUserReport(reportId)
  return existing
}

export const markReportsRead = (db: StudioDb, taskId: string, readAt?: number): void => {
  requireReportTask(db, taskId)
  db.markReportsRead(taskId, readAt)
}
