import { isAbnormalExitStatus } from '../../shared/node-status.ts'
import type {
  AgentNode,
  NodeInteractionState,
  NodeStatus,
  Project,
  Task,
} from '../../shared/types.ts'

export type AggregateDotStatus = NodeStatus | 'escalated'

export interface TaskAttentionSummary {
  escalated: number
  interaction: number
  exited: number
  unread: number
  running: number
  idle: number
  offline: number
}

export interface ProjectAttentionSummary {
  status: AggregateDotStatus | null
  unreadCount: number
  escalatedTasks: number
  exitedTasks: number
}

const EMPTY_TASK_SUMMARY: TaskAttentionSummary = {
  escalated: 0,
  interaction: 0,
  exited: 0,
  unread: 0,
  running: 0,
  idle: 0,
  offline: 0,
}

export type NodeExitState = Pick<AgentNode, 'status'> &
  Partial<Pick<AgentNode, 'session_issue' | 'user_stopped'>> & { exit_code?: number | null }

export type NodePresenceInput = NodeExitState

export type NodePresence = 'starting' | 'running' | 'online' | 'fault' | 'offline'

export const isAbnormalNodeExit = (node: NodeExitState): boolean =>
  isAbnormalExitStatus(node.status, node.exit_code)

const isPtyResident = (status: AgentNode['status']): boolean =>
  status === 'starting' || status === 'running' || status === 'idle'

// Logical presence: a node stays online (green) unless the user explicitly stopped it
// (user_stopped === 1) or it has a fault. Dormant PTYs never downgrade to gray.
export const resolveNodePresence = (node: NodePresenceInput): NodePresence => {
  if (node.session_issue || isAbnormalNodeExit(node)) return 'fault'
  if (node.user_stopped === 1) return 'offline'
  if (node.status === 'starting') return 'starting'
  if (node.status === 'running') return 'running'
  return 'online'
}

export const isNodeDormant = (node: NodePresenceInput): boolean =>
  !isPtyResident(node.status) && resolveNodePresence(node) === 'online'

export const isNodeWakeable = (node: NodePresenceInput): boolean =>
  !node.session_issue && node.status !== 'starting'

export const resolveNodeDotStatus = (node: NodePresenceInput): NodeStatus => {
  switch (resolveNodePresence(node)) {
    case 'fault':
      return 'exited'
    case 'offline':
      return 'stopped'
    case 'starting':
      return 'starting'
    case 'running':
      return 'running'
    case 'online':
      return 'idle'
  }
}

export const formatNodeStatusLabel = (node: NodePresenceInput): string => {
  if (node.session_issue === 'spawn_fault') return '启动失败'
  if (node.session_issue === 'owner_conflict') return '会话归属冲突'
  if (node.session_issue === 'missing_transcript') return '会话转录缺失'
  if (node.session_issue) return '启动异常'
  if (isAbnormalNodeExit(node)) return `异常退出（退出码 ${node.exit_code}）`
  switch (resolveNodePresence(node)) {
    case 'offline':
      return '已停止'
    case 'starting':
      return '启动中'
    case 'running':
      return '运行中'
    default:
      return isPtyResident(node.status) ? '空闲' : '空闲（休眠，发消息即唤醒）'
  }
}

export const formatBadgeCount = (count: number): string => (count > 99 ? '99+' : String(count))

export const resolveAggregateStatus = (
  summary: Omit<TaskAttentionSummary, 'unread'>
): AggregateDotStatus | null => {
  if (summary.exited > 0) return 'exited'
  if (summary.escalated > 0) return 'escalated'
  if (summary.running > 0 || summary.interaction > 0) return 'running'
  if (summary.idle > 0) return 'idle'
  if (summary.offline > 0) return 'stopped'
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
    const presence = resolveNodePresence(node)
    if (presence === 'fault') summary.exited += 1
    else if (presence === 'running' || presence === 'starting') summary.running += 1
    else if (presence === 'online') summary.idle += 1
    else summary.offline += 1
  }
  return summary
}

export const summarizeProjectAttention = (
  taskSummaries: readonly TaskAttentionSummary[]
): ProjectAttentionSummary => {
  const totals = { ...EMPTY_TASK_SUMMARY }
  let escalatedTasks = 0
  let exitedTasks = 0
  for (const summary of taskSummaries) {
    totals.escalated += summary.escalated
    totals.interaction += summary.interaction
    totals.exited += summary.exited
    totals.running += summary.running
    totals.idle += summary.idle
    totals.offline += summary.offline
    totals.unread += summary.unread
    if (summary.escalated > 0) escalatedTasks += 1
    if (summary.exited > 0) exitedTasks += 1
  }
  return {
    status: resolveAggregateStatus(totals),
    unreadCount: totals.unread,
    escalatedTasks,
    exitedTasks,
  }
}

export const formatProjectAttentionTooltip = (
  projectName: string,
  summary: ProjectAttentionSummary | undefined
): string => {
  if (!summary) return projectName
  const parts: string[] = []
  if (summary.escalatedTasks > 0) parts.push(`${summary.escalatedTasks} 个任务需决策`)
  if (summary.exitedTasks > 0) parts.push(`${summary.exitedTasks} 个任务有节点出错`)
  if (summary.status === 'running') parts.push('有 Agent 工作中')
  else if (summary.status === 'idle') parts.push('全部空闲')
  else if (summary.status === 'stopped') parts.push('全部离线')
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
): Map<string | null, ProjectAttentionSummary> => {
  const summariesByProject = new Map<string | null, TaskAttentionSummary[]>()
  for (const task of tasks) {
    const summary = taskAttention.get(task.id)
    if (!summary) continue
    const list = summariesByProject.get(task.project_id)
    if (list) list.push(summary)
    else summariesByProject.set(task.project_id, [summary])
  }
  const result = new Map<string | null, ProjectAttentionSummary>()
  result.set(null, summarizeProjectAttention(summariesByProject.get(null) ?? []))
  for (const project of projects) {
    result.set(project.id, summarizeProjectAttention(summariesByProject.get(project.id) ?? []))
  }
  return result
}
