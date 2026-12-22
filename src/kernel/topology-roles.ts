import type { StatementSync } from 'node:sqlite'
import type { AgentNode, NodeRole, Task } from '../shared/types.ts'

export const allocateUniqueNodeName = (
  db: { hasNodeByName(taskId: string, name: string): boolean },
  taskId: string,
  desired: string
): string => {
  const base = desired.trim().replace(/\s+/g, '-') || 'worker'
  if (!db.hasNodeByName(taskId, base)) return base
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}-${i}`
    if (!db.hasNodeByName(taskId, candidate)) return candidate
  }
  throw new Error(`Cannot allocate unique node name for ${base}`)
}

export interface TopologyDb {
  prepare(sql: string): StatementSync
  transaction<T>(fn: () => T): T
  getTask(id: string): Task | undefined
  getNode(id: string): AgentNode | undefined
}

const ROLE_FROM_TOPOLOGY = `CASE WHEN EXISTS (
  SELECT 1 FROM nodes child WHERE child.parent_id = nodes.id
) THEN 'leader' ELSE 'worker' END`

export const normalizeTopologyRoles = (db: Pick<TopologyDb, 'prepare'>): void => {
  db.prepare(
    `UPDATE nodes SET role = ${ROLE_FROM_TOPOLOGY} WHERE role != ${ROLE_FROM_TOPOLOGY}`
  ).run()
}

const hasChildren = (db: TopologyDb, taskId: string, parentId: string): boolean =>
  Boolean(
    db
      .prepare('SELECT 1 FROM nodes WHERE task_id = ? AND parent_id = ? LIMIT 1')
      .get(taskId, parentId)
  )

const setRoleIfChanged = (db: TopologyDb, id: string, role: NodeRole, now: number): void => {
  db.prepare('UPDATE nodes SET role = ?, updated_at = ? WHERE id = ? AND role != ?').run(
    role,
    now,
    id,
    role
  )
}

const refreshParent = (
  db: TopologyDb,
  taskId: string,
  parentId: string | null,
  now: number
): void => {
  if (!parentId) return
  setRoleIfChanged(db, parentId, hasChildren(db, taskId, parentId) ? 'leader' : 'worker', now)
}

const assertNotMovingUnderDescendant = (
  db: TopologyDb,
  node: AgentNode,
  destParentId: string | null,
  targetName: string
): void => {
  const stmt = db.prepare('SELECT parent_id FROM nodes WHERE id = ?')
  const seen = new Set<string>()
  let cursor: string | null = destParentId
  while (cursor && !seen.has(cursor)) {
    if (cursor === node.id) {
      throw new Error(`Cannot move "${node.name}" under its own descendant "${targetName}"`)
    }
    seen.add(cursor)
    const row = stmt.get(cursor) as { parent_id?: string | null } | undefined
    cursor = row?.parent_id ? String(row.parent_id) : null
  }
}

const keepAnchorTopLevel = (db: TopologyDb, task: Task, anchorId: string, now: number): void => {
  if (task.root_node_id !== anchorId) return
  const next = db
    .prepare(
      'SELECT id FROM nodes WHERE task_id = ? AND parent_id IS NULL ORDER BY created_at ASC, rowid ASC LIMIT 1'
    )
    .get(task.id) as { id?: string } | undefined
  if (next?.id && next.id !== anchorId) {
    db.prepare(
      'UPDATE tasks SET root_node_id = ?, updated_at = MAX(?, updated_at + 1) WHERE id = ?'
    ).run(next.id, now, task.id)
  }
}

interface ForestMoveResult {
  task: Task
  node: AgentNode
  promotedRoot: boolean
  anchorChanged: boolean
}

export const reparentNodeInForest = (
  db: TopologyDb,
  taskId: string,
  nodeId: string,
  targetId: string | null
): ForestMoveResult =>
  db.transaction(() => {
    const task = db.getTask(taskId)
    if (!task) throw new Error(`Task not found: ${taskId}`)
    const node = db.getNode(nodeId)
    if (!node || node.task_id !== taskId) throw new Error(`Node not found in task: ${nodeId}`)
    if (targetId === node.id) {
      throw new Error(`Cannot move "${node.name}" relative to itself`)
    }

    if (targetId !== null) {
      const target = db.getNode(targetId)
      if (!target || target.task_id !== taskId) {
        throw new Error(`Target node not found in task: ${targetId}`)
      }
      if (node.parent_id === target.id) {
        return { task, node, promotedRoot: false, anchorChanged: false }
      }
      assertNotMovingUnderDescendant(db, node, target.id, target.name)
    } else if (node.parent_id === null) {
      return { task, node, promotedRoot: false, anchorChanged: false }
    }

    const now = Date.now()
    const oldParentId = node.parent_id
    db.prepare('UPDATE nodes SET parent_id = ?, updated_at = ? WHERE id = ?').run(
      targetId,
      now,
      node.id
    )
    if (targetId) setRoleIfChanged(db, targetId, 'leader', now)
    refreshParent(db, taskId, oldParentId, now)
    keepAnchorTopLevel(db, task, node.id, now)
    db.prepare('UPDATE tasks SET updated_at = MAX(?, updated_at + 1) WHERE id = ?').run(now, taskId)

    const updatedTask = db.getTask(taskId)
    const updatedNode = db.getNode(node.id)
    if (!updatedTask || !updatedNode) throw new Error('Failed to reload reparented node')
    return {
      task: updatedTask,
      node: updatedNode,
      promotedRoot: oldParentId !== null && targetId === null,
      anchorChanged: updatedTask.root_node_id !== task.root_node_id,
    }
  })

export interface NodeDeletionPlan {
  toDelete: AgentNode[]
  orderedIds: string[]
  formerParentId: string | null
  anchorRemoved: boolean
}

export const planNodeDeletion = (
  task: Task,
  node: AgentNode,
  all: AgentNode[],
  recursive = false
): NodeDeletionPlan => {
  const childrenByParent = new Map<string, AgentNode[]>()
  for (const item of all) {
    if (!item.parent_id) continue
    const siblings = childrenByParent.get(item.parent_id)
    if (siblings) siblings.push(item)
    else childrenByParent.set(item.parent_id, [item])
  }
  const toDelete: AgentNode[] = []
  const collect = (current: AgentNode) => {
    toDelete.push(current)
    for (const child of childrenByParent.get(current.id) ?? []) collect(child)
  }
  collect(node)

  const directChildren = childrenByParent.get(node.id) ?? []
  if (directChildren.length > 0 && !recursive) {
    const names = directChildren.map((child) => child.name).join(', ')
    throw new Error(
      `Node "${node.name}" has child nodes (${names}); pass --recursive to delete the subtree`
    )
  }
  if (toDelete.length >= all.length) {
    throw new Error('Cannot delete the last remaining node in a task; delete the task instead')
  }
  return {
    toDelete,
    orderedIds: toDelete.map((item) => item.id).reverse(),
    formerParentId: node.parent_id,
    anchorRemoved: toDelete.some((item) => item.id === task.root_node_id),
  }
}

export const finalizeNodeDeletion = (db: TopologyDb, task: Task, plan: NodeDeletionPlan): void => {
  db.transaction(() => {
    const now = Date.now()
    const delMessages = db.prepare(
      'DELETE FROM messages WHERE task_id = ? AND (to_node_id = ? OR from_node_id = ?)'
    )
    const delNode = db.prepare('DELETE FROM nodes WHERE id = ?')
    for (const id of plan.orderedIds) {
      delMessages.run(task.id, id, id)
      delNode.run(id)
    }
    if (plan.formerParentId) {
      refreshParent(db, task.id, plan.formerParentId, now)
    }
    if (plan.anchorRemoved) {
      keepAnchorTopLevel(db, task, task.root_node_id, now)
    }
  })
}
