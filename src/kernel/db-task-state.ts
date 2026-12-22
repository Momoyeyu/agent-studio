import type { StatementSync } from 'node:sqlite'
import { TASK_ARCHIVE_CHANGED_CODE } from '../shared/project-task-types.ts'
import type { Task } from '../shared/types.ts'
import { type Row, toTask } from './db-rows.ts'
import { StudioRpcError } from './rpc-error.ts'

interface TaskStateDb {
  prepare(sql: string): StatementSync
  getTask(id: string): Task | undefined
}

const readTask = (db: TaskStateDb, id: string, row: Row | undefined): Task => {
  const task = row ? toTask(row) : db.getTask(id)
  if (!task) throw new Error(`Task not found: ${id}`)
  return task
}

export const setTaskPinned = (db: TaskStateDb, id: string, pinned: boolean): Task => {
  const now = Date.now()
  // Allocate the next pin in the same statement so rapid or concurrent pins sort reliably.
  const row = db
    .prepare(
      `UPDATE tasks
     SET pinned_at = CASE WHEN ? = 1
       THEN MAX(?, COALESCE((SELECT MAX(pinned_at) + 1 FROM tasks), 0))
       ELSE NULL END,
       updated_at = MAX(?, updated_at + 1)
     WHERE id = ? AND (pinned_at IS NOT NULL) != ? RETURNING *`
    )
    .get(Number(pinned), now, now, id, Number(pinned)) as Row | undefined
  return readTask(db, id, row)
}

export const setTaskArchived = (
  db: TaskStateDb,
  id: string,
  archived: boolean,
  expectedArchivedAt?: number
): Task => {
  const now = Date.now()
  // The task revision also makes successive archives distinguishable within one millisecond.
  const row = db
    .prepare(
      `UPDATE tasks
       SET archived_at = CASE WHEN ? = 1 THEN MAX(?, updated_at + 1) ELSE NULL END,
         updated_at = MAX(?, updated_at + 1)
       WHERE id = ? AND (archived_at IS NOT NULL) != ?
         AND (? IS NULL OR archived_at = ?) RETURNING *`
    )
    .get(
      Number(archived),
      now,
      now,
      id,
      Number(archived),
      expectedArchivedAt ?? null,
      expectedArchivedAt ?? null
    ) as Row | undefined
  const task = readTask(db, id, row)
  if (!row && expectedArchivedAt !== undefined) {
    throw new StudioRpcError('Task archive has changed', { code: TASK_ARCHIVE_CHANGED_CODE })
  }
  return task
}
