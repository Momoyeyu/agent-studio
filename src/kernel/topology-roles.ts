import type { StatementSync } from 'node:sqlite'
import type { AgentNode, NodeMovePosition, NodeRole, Task } from '../shared/types.ts'

export interface TopologyDb {
  prepare(sql: string): StatementSync
  transaction<T>(fn: () => T): T
  getTask(id: string): Task | undefined
  getNode(id: string): AgentNode | undefined
}

const ROLE_FROM_TOPOLOGY = `CASE WHEN EXISTS (
  SELECT 1 FROM nodes child WHERE child.parent_id = nodes.id
) THEN 'leader' ELSE 'worker' END`

export const normalizeTopologyRoles = (db: TopologyDb): void => {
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

const listChildrenIds = (db: TopologyDb, taskId: string, parentId: string | null): string[] => {
  const rows = (
    parentId === null
      ? db
          .prepare(
            'SELECT id FROM nodes WHERE task_id = ? AND parent_id IS NULL ORDER BY sort_order ASC, created_at ASC'
          )
          .all(taskId)
      : db
          .prepare(
            'SELECT id FROM nodes WHERE task_id = ? AND parent_id = ? ORDER BY sort_order ASC, created_at ASC'
          )
          .all(taskId, parentId)
  ) as Array<{ id: string }>
  return rows.map((row) => String(row.id))
}

const reindexSiblings = (db: TopologyDb, orderedIds: string[], now: number): void => {
  const stmt = db.prepare(
    'UPDATE nodes SET sort_order = ?, updated_at = ? WHERE id = ? AND sort_order != ?'
  )
  orderedIds.forEach((id, index) => {
    stmt.run(index, now, id, index)
  })
}

const refreshParent = (
  db: TopologyDb,
  taskId: string,
  parentId: string | null,
  now: number
): void => {
  if (!parentId) return
  setRoleIfChanged(db, parentId, hasChildren(db, taskId, parentId) ? 'leader' : 'worker', now)
  reindexSiblings(db, listChildrenIds(db, taskId, parentId), now)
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
      'SELECT id FROM nodes WHERE task_id = ? AND parent_id IS NULL ORDER BY sort_order ASC, created_at ASC LIMIT 1'
    )
    .get(task.id) as { id?: string } | undefined
  if (next?.id && next.id !== anchorId) {
    db.prepare('UPDATE tasks SET root_node_id = ?, updated_at = ? WHERE id = ?').run(
      next.id,
      now,
      task.id
    )
  }
}

interface ForestMoveResult {
  task: Task
  node: AgentNode
  promotedRoot: boolean
  reorderedOnly: boolean
  anchorChanged: boolean
}

const reloadMoveResult = (
  db: TopologyDb,
  previousTask: Task,
  nodeId: string,
  reorderedOnly: boolean
): ForestMoveResult => {
  const task = db.getTask(previousTask.id)
  const node = db.getNode(nodeId)
  if (!task || !node) throw new Error('Failed to reload reparented node')
  return {
    task,
    node,
    promotedRoot: false,
    reorderedOnly,
    anchorChanged: task.root_node_id !== previousTask.root_node_id,
  }
}

const moveNodeToRootZone = (
  db: TopologyDb,
  task: Task,
  node: AgentNode,
  position: NodeMovePosition
): ForestMoveResult => {
  if (position === 'inside') {
    throw new Error('Moving to the root zone requires a before or after position')
  }
  const now = Date.now()
  const oldParentId = node.parent_id
  const roots = listChildrenIds(db, task.id, null).filter((id) => id !== node.id)
  roots.splice(position === 'before' ? 0 : roots.length, 0, node.id)
  if (oldParentId !== null) {
    db.prepare('UPDATE nodes SET parent_id = NULL, updated_at = ? WHERE id = ?').run(now, node.id)
    refreshParent(db, task.id, oldParentId, now)
  }
  reindexSiblings(db, roots, now)
  keepAnchorTopLevel(db, task, node.id, now)
  db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(now, task.id)
  return reloadMoveResult(db, task, node.id, oldParentId === null)
}

export const reparentNodeInForest = (
  db: TopologyDb,
  taskId: string,
  nodeId: string,
  targetId: string | null,
  position: NodeMovePosition = 'inside'
): ForestMoveResult =>
  db.transaction(() => {
    const task = db.getTask(taskId)
    if (!task) throw new Error(`Task not found: ${taskId}`)
    const node = db.getNode(nodeId)
    if (!node || node.task_id !== taskId) throw new Error(`Node not found in task: ${nodeId}`)
    if (targetId === null) return moveNodeToRootZone(db, task, node, position)

    const target = db.getNode(targetId)
    if (!target || target.task_id !== taskId) {
      throw new Error(`Target node not found in task: ${targetId}`)
    }
    if (node.id === target.id) {
      throw new Error(`Cannot move "${node.name}" relative to itself`)
    }

    const now = Date.now()
    const oldParentId = node.parent_id
    const destParentId = position === 'inside' ? target.id : target.parent_id
    if (position === 'inside' && oldParentId === target.id) {
      return { task, node, promotedRoot: false, reorderedOnly: false, anchorChanged: false }
    }
    if (destParentId !== oldParentId) {
      assertNotMovingUnderDescendant(db, node, destParentId, target.name)
    }

    if (position === 'before' || position === 'after') {
      const siblings = listChildrenIds(db, taskId, destParentId).filter((id) => id !== node.id)
      const anchorIdx = siblings.indexOf(target.id)
      if (anchorIdx === -1) throw new Error(`Anchor sibling not found: ${target.id}`)
      siblings.splice(position === 'before' ? anchorIdx : anchorIdx + 1, 0, node.id)
      if (destParentId !== oldParentId) {
        db.prepare('UPDATE nodes SET parent_id = ?, updated_at = ? WHERE id = ?').run(
          destParentId,
          now,
          node.id
        )
        if (destParentId) setRoleIfChanged(db, destParentId, 'leader', now)
        refreshParent(db, taskId, oldParentId, now)
      }
      reindexSiblings(db, siblings, now)
    } else {
      const maxOrder = db
        .prepare(
          'SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM nodes WHERE task_id = ? AND parent_id = ?'
        )
        .get(taskId, target.id) as { max_order?: number } | undefined
      db.prepare('UPDATE nodes SET parent_id = ?, sort_order = ?, updated_at = ? WHERE id = ?').run(
        target.id,
        Number(maxOrder?.max_order ?? -1) + 1,
        now,
        node.id
      )
      setRoleIfChanged(db, target.id, 'leader', now)
      if (oldParentId !== target.id) refreshParent(db, taskId, oldParentId, now)
      reindexSiblings(db, listChildrenIds(db, taskId, target.id), now)
    }

    keepAnchorTopLevel(db, task, node.id, now)
    db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(now, taskId)
    return reloadMoveResult(
      db,
      task,
      node.id,
      destParentId === oldParentId && position !== 'inside'
    )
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
