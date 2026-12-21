import type {
  AgentNode,
  NodeInteractionKind,
  NodeInteractionState,
  Project,
  StudioEvent,
  StudioSnapshot,
  Task,
} from './types.ts'

export const BLOCKING_INTERACTION_KINDS: ReadonlySet<NodeInteractionKind> = new Set([
  'permission',
  'trust',
  'login',
  'question',
])

export const LIVING_PARENT_GRACE_MS = 15_000
export const ORPHAN_GRACE_MS = 0

const LIVE_PARENT_STATUSES = new Set(['running', 'idle', 'starting'])

export interface DecisionAttentionItem {
  project_id: string | null
  task_id: string
  node_id: string
  task_name: string
  node_name: string
  summary: string
}

export interface AttentionEvaluation {
  count: number
  newlyAttention: DecisionAttentionItem[]
  nextDueAt: number | null
}

type NodeStatusRef = Pick<AgentNode, 'status'>
type NodeParentRef = Pick<AgentNode, 'parent_id'>

export const hasLivingParent = (
  node: NodeParentRef,
  nodesById: ReadonlyMap<string, NodeStatusRef>
): boolean => {
  if (!node.parent_id) return false
  const parent = nodesById.get(node.parent_id)
  return Boolean(parent && LIVE_PARENT_STATUSES.has(parent.status))
}

export const getAttentionGraceMs = (
  node: NodeParentRef,
  nodesById: ReadonlyMap<string, NodeStatusRef>
): number => (hasLivingParent(node, nodesById) ? LIVING_PARENT_GRACE_MS : ORPHAN_GRACE_MS)

export const isBlockingInteraction = (
  interaction: Pick<NodeInteractionState, 'kind'> | null | undefined
): boolean => Boolean(interaction && BLOCKING_INTERACTION_KINDS.has(interaction.kind))

export const collapseSummaryText = (text: string, maxChars = 80): string => {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  return `${collapsed.slice(0, maxChars).trimEnd()}…`
}

export const formatInteractionSummary = (
  interaction: Pick<NodeInteractionState, 'escalation_note' | 'label'>
): string => collapseSummaryText(interaction.escalation_note?.trim() || interaction.label, 80)

export const needsHumanAttention = (
  interaction:
    | Pick<NodeInteractionState, 'kind' | 'escalated_to_user' | 'detected_at'>
    | null
    | undefined,
  node: NodeParentRef | undefined,
  nodesById: ReadonlyMap<string, NodeStatusRef>,
  now: number
): boolean => {
  if (!interaction || !node) return false
  if (interaction.escalated_to_user) return true
  if (!isBlockingInteraction(interaction)) return false
  return now - interaction.detected_at >= getAttentionGraceMs(node, nodesById)
}

const pruneByIds = <T extends { id: string }>(
  map: Map<string, T>,
  keep: (item: T) => boolean
): Set<string> => {
  const removed = new Set<string>()
  for (const [id, item] of map) {
    if (!keep(item)) {
      map.delete(id)
      removed.add(id)
    }
  }
  return removed
}

export class DecisionAttentionTracker {
  private readonly projects = new Map<string, Project>()
  private readonly tasks = new Map<string, Task>()
  private readonly nodes = new Map<string, AgentNode>()
  private readonly interactions = new Map<string, NodeInteractionState>()
  private readonly activeNodes = new Set<string>()
  private hydrated = false

  get isHydrated(): boolean {
    return this.hydrated
  }

  get count(): number {
    return this.activeNodes.size
  }

  isAttentionActive(nodeId: string): boolean {
    return this.activeNodes.has(nodeId)
  }

  getTaskContext(taskId: string): { project_id: string | null; task_name: string } | null {
    const task = this.tasks.get(taskId)
    return task ? { project_id: task.project_id, task_name: task.name } : null
  }

  hydrate(snapshot: StudioSnapshot, now: number): AttentionEvaluation {
    this.projects.clear()
    this.tasks.clear()
    this.nodes.clear()
    this.interactions.clear()
    for (const project of snapshot.projects) this.projects.set(project.id, project)
    for (const task of snapshot.tasks) this.tasks.set(task.id, task)
    for (const node of snapshot.nodes) this.nodes.set(node.id, node)
    for (const interaction of snapshot.interactions ?? []) {
      this.interactions.set(interaction.node_id, interaction)
    }
    // Startup/reconnect hydration restores the badge count without replaying backlog notifications.
    const result = this.evaluate(now, true)
    this.hydrated = true
    return result
  }

  applyEvent(event: StudioEvent, now: number): AttentionEvaluation | null {
    switch (event.type) {
      case 'projects': {
        this.projects.clear()
        for (const project of event.projects) this.projects.set(project.id, project)
        const projectIds = new Set(event.projects.map((p) => p.id))
        const removedTasks = pruneByIds(
          this.tasks,
          (t) => t.project_id === null || projectIds.has(t.project_id)
        )
        const removedNodes = pruneByIds(this.nodes, (n) => !removedTasks.has(n.task_id))
        this.pruneInteractions((i) => removedTasks.has(i.task_id) || removedNodes.has(i.node_id))
        break
      }
      case 'tasks': {
        const remaining = new Set(event.tasks.map((t) => t.id))
        const removedTaskIds = new Set<string>()
        for (const [id, task] of this.tasks) {
          if (task.project_id === event.project_id && !remaining.has(id)) removedTaskIds.add(id)
        }
        for (const id of removedTaskIds) this.tasks.delete(id)
        for (const task of event.tasks) this.tasks.set(task.id, task)
        const removedNodes = pruneByIds(this.nodes, (n) => !removedTaskIds.has(n.task_id))
        this.pruneInteractions((i) => removedTaskIds.has(i.task_id) || removedNodes.has(i.node_id))
        break
      }
      case 'nodes': {
        for (const [id, node] of this.nodes) {
          if (node.task_id === event.task_id) this.nodes.delete(id)
        }
        for (const node of event.nodes) this.nodes.set(node.id, node)
        const nodeIds = new Set(event.nodes.map((n) => n.id))
        this.pruneInteractions((i) => i.task_id === event.task_id && !nodeIds.has(i.node_id))
        break
      }
      case 'interaction':
        this.interactions.set(event.interaction.node_id, event.interaction)
        break
      case 'interaction_cleared':
        this.interactions.delete(event.node_id)
        break
      default:
        return null
    }
    return this.evaluate(now, !this.hydrated)
  }

  tick(now: number): AttentionEvaluation {
    return this.evaluate(now, !this.hydrated)
  }

  private pruneInteractions(shouldRemove: (item: NodeInteractionState) => boolean) {
    for (const [nodeId, item] of this.interactions) {
      if (shouldRemove(item)) this.interactions.delete(nodeId)
    }
  }

  private buildItem(node: AgentNode, interaction: NodeInteractionState): DecisionAttentionItem {
    const task = this.tasks.get(node.task_id)
    return {
      project_id: task?.project_id ?? null,
      task_id: node.task_id,
      node_id: node.id,
      task_name: task?.name ?? '',
      node_name: node.name,
      summary: formatInteractionSummary(interaction),
    }
  }

  private evaluate(now: number, suppressNotifications: boolean): AttentionEvaluation {
    const newlyAttention: DecisionAttentionItem[] = []
    const nextActive = new Set<string>()
    let nextDueAt: number | null = null

    for (const [nodeId, node] of this.nodes) {
      const interaction = this.interactions.get(nodeId)
      const attention = needsHumanAttention(interaction, node, this.nodes, now)
      if (attention && interaction) {
        nextActive.add(nodeId)
        if (!this.activeNodes.has(nodeId) && !suppressNotifications) {
          newlyAttention.push(this.buildItem(node, interaction))
        }
        continue
      }
      if (interaction && isBlockingInteraction(interaction)) {
        const dueAt = interaction.detected_at + getAttentionGraceMs(node, this.nodes)
        if (dueAt > now && (nextDueAt === null || dueAt < nextDueAt)) nextDueAt = dueAt
      }
    }

    this.activeNodes.clear()
    for (const id of nextActive) this.activeNodes.add(id)
    return { count: nextActive.size, newlyAttention, nextDueAt }
  }
}
