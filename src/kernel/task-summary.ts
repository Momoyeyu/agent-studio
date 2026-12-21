import type {
  NodeInteractionState,
  ProjectTaskListResult,
  ProjectTaskSummary,
  ProjectTaskSummaryReport,
} from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { taskWorkspaceDir } from './project-task-workspace.ts'

interface TaskAggregateRow {
  id: string
  name: string
  updated_at: number
  cwd: string | null
  storage_dir: string | null
  node_count: number
  active_count: number
  unread_count: number
  report_id: string | null
  report_title: string | null
  report_body: string | null
  report_node_name: string | null
  report_created_at: number | null
}

const TASK_SUMMARY_SQL = `
SELECT t.id, t.name, t.updated_at, t.storage_dir, root.cwd AS cwd,
  COUNT(n.id) AS node_count,
  COALESCE(SUM(CASE WHEN n.status IN ('running', 'idle', 'starting') THEN 1 ELSE 0 END), 0) AS active_count,
  COALESCE(SUM(n.unread_count), 0) AS unread_count,
  r.id AS report_id, r.title AS report_title, r.body AS report_body,
  r.node_name AS report_node_name, r.created_at AS report_created_at
FROM tasks t
LEFT JOIN nodes root ON root.id = t.root_node_id
LEFT JOIN nodes n ON n.task_id = t.id
LEFT JOIN reports r ON r.id = (
  SELECT r2.id FROM reports r2 WHERE r2.task_id = t.id ORDER BY r2.created_at DESC, r2.rowid DESC LIMIT 1
)
WHERE t.project_id IS ?
GROUP BY t.id
ORDER BY t.created_at ASC`

const toLatestReport = (row: TaskAggregateRow): ProjectTaskSummaryReport | null => {
  if (!row.report_id) return null
  const excerpt = Array.from((row.report_body ?? '').replace(/\s+/g, ' ').trim())
    .slice(0, 160)
    .join('')
  return {
    id: row.report_id,
    title: row.report_title?.trim() || excerpt.slice(0, 60) || 'Report',
    node_name: row.report_node_name ?? '',
    excerpt,
    created_at: Number(row.report_created_at ?? 0),
  }
}

export const listProjectTaskSummaries = (
  db: StudioDb,
  projectId: string | null,
  currentTaskId: string | null,
  interactions: Iterable<NodeInteractionState>
): ProjectTaskListResult => {
  const project = projectId === null ? null : db.getProject(projectId)
  if (projectId !== null && !project) throw new Error(`Project not found: ${projectId}`)
  const interactionCounts = new Map<string, { pending: number; escalated: number }>()
  for (const item of interactions) {
    const counts = interactionCounts.get(item.task_id) ?? { pending: 0, escalated: 0 }
    counts.pending += 1
    if (item.escalated_to_user) counts.escalated += 1
    interactionCounts.set(item.task_id, counts)
  }
  const rows = db.db.prepare(TASK_SUMMARY_SQL).all(projectId) as unknown as TaskAggregateRow[]
  const tasks: ProjectTaskSummary[] = rows.map((row) => {
    const counts = interactionCounts.get(row.id)
    return {
      id: row.id,
      name: row.name,
      is_current: row.id === currentTaskId,
      node_count: Number(row.node_count),
      active_count: Number(row.active_count),
      unread_count: Number(row.unread_count),
      pending_interaction_count: counts?.pending ?? 0,
      escalated_count: counts?.escalated ?? 0,
      cwd: row.cwd ?? (project?.root_dir || taskWorkspaceDir(row)),
      latest_report: toLatestReport(row),
      updated_at: Number(row.updated_at),
    }
  })
  return {
    project: project ? { id: project.id, name: project.name, root_dir: project.root_dir } : null,
    current_task_id: currentTaskId,
    tasks,
  }
}
