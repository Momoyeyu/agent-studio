import type { PermissionMode } from '../shared/types.ts'
import {
  assertMaster,
  launchOptionsOf,
  master,
  nullableString,
  optionalString,
  type RpcHandler,
} from './rpc-helpers.ts'

const directoriesOf = (value: unknown): string[] | undefined => {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some((dir) => typeof dir !== 'string')) {
    throw new Error('directories must be an array of paths')
  }
  return value
}

export const projectTaskRoutes: Record<string, RpcHandler> = {
  'project.create': master((body, { service }) =>
    service.createProject({
      name: String(body.name ?? ''),
      root_dir: optionalString(body.root_dir),
      directories: directoriesOf(body.directories),
      emoji: nullableString(body.emoji),
    })
  ),
  'project.rename': master((body, { service }) =>
    service.renameProject(String(body.id), String(body.name ?? ''))
  ),
  'project.update': master((body, { service }) =>
    service.updateProject({
      id: String(body.id),
      name: typeof body.name === 'string' ? body.name : undefined,
      directories: directoriesOf(body.directories),
      emoji: nullableString(body.emoji),
    })
  ),
  'project.delete': master((body, { service }) =>
    service.deleteProject(String(body.id), body.delete_tasks === true)
  ),
  'project.gitInfo': master((body, { service }) =>
    service.getProjectGitInfo(String(body.project_id ?? ''))
  ),
  'dir.gitInfo': master((body, { service }) => service.getDirGitInfo(String(body.dir ?? ''))),
  'worktree.inspect': master((body, { service }) =>
    service.inspectWorktrees(
      String(body.task_id ?? ''),
      Array.isArray(body.node_ids) ? body.node_ids.map(String) : undefined
    )
  ),
  'task.list': (ctx, body, { service }) => {
    if (ctx.node) {
      const task = service.requireTask(ctx.node.task_id)
      return service.listProjectTaskSummaries(task.project_id, task.id)
    }
    assertMaster(ctx)
    return service.listProjectTaskSummaries(nullableString(body.project_id) ?? null, null)
  },
  'task.create': master((body, { service }) =>
    service.createTask({
      project_id: nullableString(body.project_id),
      cwd: nullableString(body.cwd),
      name: String(body.name ?? ''),
      root_name: optionalString(body.root_name),
      preset_id: optionalString(body.preset_id),
      model: optionalString(body.model) ?? null,
      mode: (body.mode as PermissionMode | undefined) ?? 'default',
      startup_command: optionalString(body.startup_command) ?? null,
      session_id: optionalString(body.session_id) ?? null,
      ...launchOptionsOf(body),
    })
  ),
  'task.move': master((body, { service }) => {
    const projectId = nullableString(body.project_id)
    if (projectId === undefined) throw new Error('project_id must be a project ID or null')
    return service.moveTask({ id: String(body.id), project_id: projectId })
  }),
  'task.setArchived': master((body, { service }) => {
    if (typeof body.id !== 'string' || !body.id) throw new Error('Task ID is required')
    if (typeof body.archived !== 'boolean') throw new Error('archived must be a boolean')
    const expected = body.expected_archived_at
    if (
      expected !== undefined &&
      (body.archived ||
        typeof expected !== 'number' ||
        !Number.isSafeInteger(expected) ||
        expected < 0)
    ) {
      throw new Error('expected_archived_at must be a valid archive timestamp for restoration')
    }
    service.assertTaskWritable(body.id)
    const task = service.db.setTaskArchived(body.id, body.archived, expected)
    service.emit.tasks(task.project_id)
    return task
  }),
  'task.setPinned': master((body, { service }) => {
    if (typeof body.id !== 'string' || !body.id) throw new Error('Task ID is required')
    if (typeof body.pinned !== 'boolean') throw new Error('pinned must be a boolean')
    service.assertTaskWritable(body.id)
    const task = service.db.setTaskPinned(body.id, body.pinned)
    service.emit.tasks(task.project_id)
    return task
  }),
  'task.rename': master((body, { service }) =>
    service.renameTask(String(body.id), String(body.name ?? ''))
  ),
  'task.delete': master((body, { service }) =>
    service.deleteTask(String(body.id), { cleanupWorktrees: body.cleanup_worktrees === true })
  ),
}
