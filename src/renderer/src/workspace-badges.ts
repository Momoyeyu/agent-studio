import type { AgentNode, NodeInteractionState, Project, Task } from '../../shared/types.ts'

export type TaskStatusSlot = 'escalated' | 'interaction' | 'exited' | 'running' | null
export type ProjectBadgeTone = 'warning' | 'exited' | 'accent' | null

export interface TaskAttentionSummary {
  escalated: number
  interaction: number
  exited: number
  unread: number
  running: number
}

export interface ProjectAttentionSummary {
  escalatedTasks: number
  exitedTasks: number
  unreadTasks: number
  unreadCount: number
  tone: ProjectBadgeTone
}

const EMPTY_TASK_SUMMARY: TaskAttentionSummary = {
  escalated: 0,
  interaction: 0,
  exited: 0,
  unread: 0,
  running: 0,
}

export const isAbnormalNodeExit = (node: Pick<AgentNode, 'status' | 'exit_code'>): boolean =>
  node.status === 'exited' &&
  node.exit_code !== 0 &&
  node.exit_code !== null &&
  node.exit_code !== 143

export const isActiveNodeStatus = (status: AgentNode['status']): boolean =>
  status === 'running' || status === 'idle' || status === 'starting'

export const formatBadgeCount = (count: number): string => (count > 99 ? '99+' : String(count))

export const getTaskStatusSlot = (summary: TaskAttentionSummary): TaskStatusSlot => {
  if (summary.escalated > 0) return 'escalated'
  if (summary.interaction > 0) return 'interaction'
  if (summary.exited > 0) return 'exited'
  if (summary.running > 0) return 'running'
  return null
}

export const summarizeTaskAttention = (
  nodes: readonly AgentNode[],
  interactionsByNode: Readonly<Record<string, NodeInteractionState>>,
  unreadCount: number
): TaskAttentionSummary => {
  const summary = { ...EMPTY_TASK_SUMMARY, unread: unreadCount }
  for (const node of nodes) {
    const interaction = interactionsByNode[node.id]
    if (interaction) {
      if (interaction.escalated_to_user) summary.escalated += 1
      else summary.interaction += 1
    }
    if (isAbnormalNodeExit(node)) summary.exited += 1
    if (isActiveNodeStatus(node.status)) summary.running += 1
  }
  return summary
}

export const summarizeProjectAttention = (
  taskSummaries: readonly TaskAttentionSummary[]
): ProjectAttentionSummary => {
  let escalatedTasks = 0
  let exitedTasks = 0
  let unreadTasks = 0
  let unreadCount = 0
  for (const summary of taskSummaries) {
    if (summary.escalated > 0) escalatedTasks += 1
    if (summary.exited > 0) exitedTasks += 1
    if (summary.unread > 0) unreadTasks += 1
    unreadCount += summary.unread
  }
  let tone: ProjectBadgeTone = null
  if (escalatedTasks > 0) tone = 'warning'
  else if (exitedTasks > 0) tone = 'exited'
  else if (unreadCount > 0) tone = 'accent'
  return { escalatedTasks, exitedTasks, unreadTasks, unreadCount, tone }
}

export const formatProjectAttentionTooltip = (
  projectName: string,
  summary: ProjectAttentionSummary | undefined
): string => {
  if (!summary) return projectName
  const parts: string[] = []
  if (summary.escalatedTasks > 0) parts.push(`${summary.escalatedTasks} 个任务需决策`)
  if (summary.exitedTasks > 0) parts.push(`${summary.exitedTasks} 个任务有节点异常退出`)
  if (summary.unreadCount > 0) parts.push(`${summary.unreadCount} 条未读汇报`)
  return parts.length > 0 ? `${projectName}（${parts.join('，')}）` : projectName
}

export const buildTaskAttentionMap = (
  tasks: readonly Task[],
  nodes: readonly AgentNode[],
  interactionsByNode: Readonly<Record<string, NodeInteractionState>>,
  unreadByTask: Readonly<Record<string, number>>
): Map<string, TaskAttentionSummary> => {
  const nodesByTask = new Map<string, AgentNode[]>()
  for (const node of nodes) {
    const list = nodesByTask.get(node.task_id)
    if (list) list.push(node)
    else nodesByTask.set(node.task_id, [node])
  }
  const result = new Map<string, TaskAttentionSummary>()
  for (const task of tasks) {
    result.set(
      task.id,
      summarizeTaskAttention(
        nodesByTask.get(task.id) ?? [],
        interactionsByNode,
        unreadByTask[task.id] ?? 0
      )
    )
  }
  return result
}

export const buildProjectAttentionMap = (
  projects: readonly Project[],
  tasks: readonly Task[],
  taskAttention: ReadonlyMap<string, TaskAttentionSummary>
): Map<string, ProjectAttentionSummary> => {
  const summariesByProject = new Map<string, TaskAttentionSummary[]>()
  for (const task of tasks) {
    const summary = taskAttention.get(task.id)
    if (!summary) continue
    const list = summariesByProject.get(task.project_id)
    if (list) list.push(summary)
    else summariesByProject.set(task.project_id, [summary])
  }
  const result = new Map<string, ProjectAttentionSummary>()
  for (const project of projects) {
    result.set(project.id, summarizeProjectAttention(summariesByProject.get(project.id) ?? []))
  }
  return result
}
