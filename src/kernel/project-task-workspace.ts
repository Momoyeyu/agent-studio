import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentNode, CreateTaskInput, Project, Task } from '../shared/types.ts'
import { shortNodeId } from './db.ts'
import {
  ensureTaskStorageDir,
  resolveDirectory,
  resolveTaskStorageDir,
  writeFileAtomicSync,
} from './paths.ts'
import { normalizePathKey } from './session-capture/fs.ts'

export const normalizeProjectDirectories = (directories: readonly string[]): string[] => {
  const normalized = new Map<string, string>()
  for (const dir of directories) {
    const canonical = resolveDirectory(dir)
    const key = normalizePathKey(canonical)
    if (!normalized.has(key)) normalized.set(key, canonical)
  }
  return [...normalized.values()]
}

export const newTask = (input: CreateTaskInput, projectId: string | null): Task => {
  const id = randomUUID()
  const now = Date.now()
  return {
    id,
    project_id: projectId,
    storage_dir: resolveTaskStorageDir({ id }),
    name: input.name.trim() || 'untitled',
    root_node_id: shortNodeId(),
    created_at: now,
    updated_at: now,
  }
}

export const taskWorkspaceDir = (task: Pick<Task, 'id' | 'storage_dir'>): string =>
  join(resolveTaskStorageDir(task), 'workspace')

export const ensureTaskDefaultWorkspace = (task: Pick<Task, 'id' | 'storage_dir'>): string => {
  ensureTaskStorageDir(task)
  const workspace = taskWorkspaceDir(task)
  mkdirSync(workspace, { recursive: true })
  return resolveDirectory(workspace)
}

export const resolveNewTaskCwd = (
  input: CreateTaskInput,
  project: Project | null,
  task: Task
): string => {
  if (input.cwd?.trim()) return resolveDirectory(input.cwd)
  const primary = project?.directories[0]
  if (primary) {
    try {
      return resolveDirectory(primary)
    } catch {
      throw new Error(
        `Project directory is unavailable: ${primary}. Update the project or choose a working directory.`
      )
    }
  }
  return ensureTaskDefaultWorkspace(task)
}

export const newTaskRoot = (
  task: Task,
  input: CreateTaskInput,
  cwd: string,
  presetId: string,
  startupCommand: string | null,
  model: string | null,
  modelFields: Pick<AgentNode, 'detected_model' | 'detected_model_source' | 'effort' | 'swarm'>
): AgentNode => ({
  id: task.root_node_id,
  task_id: task.id,
  parent_id: null,
  name: input.root_name?.trim() || 'worker',
  role: 'worker',
  emoji: null,
  preset_id: presetId,
  model,
  ...modelFields,
  mode: startupCommand ? 'default' : (input.mode ?? 'default'),
  startup_command: startupCommand,
  cwd,
  status: 'stopped',
  session_id: startupCommand ? null : input.session_id?.trim() || null,
  sort_order: 0,
  unread_count: 0,
  last_active_at: null,
  exit_code: null,
  created_at: task.created_at,
  updated_at: task.updated_at,
})

export const writeTaskManifest = (
  task: Task,
  nodes: readonly AgentNode[],
  taskDir = ensureTaskStorageDir(task)
): string => {
  const manifestPath = join(taskDir, 'task.json')
  const payload = {
    id: task.id,
    project_id: task.project_id,
    storage_dir: taskDir,
    name: task.name,
    root_node_id: task.root_node_id,
    created_at: task.created_at,
    updated_at: task.updated_at,
    nodes: nodes.map((n) => ({
      id: n.id,
      parent_id: n.parent_id,
      name: n.name,
      role: n.role,
      sort_order: n.sort_order,
      preset_id: n.preset_id,
      model: n.model,
      mode: n.mode,
      startup_command: n.startup_command,
      session_id: n.session_id,
      cwd: n.cwd,
    })),
  }
  writeFileAtomicSync(manifestPath, `${JSON.stringify(payload, null, 2)}\n`)
  return manifestPath
}

export const ensureTaskWorkspace = (task: Task, nodes: readonly AgentNode[] = []): string => {
  const taskDir = ensureTaskStorageDir(task)
  for (const name of ['logs', 'handoffs', 'clipboard', 'worktrees', 'workspace']) {
    mkdirSync(join(taskDir, name), { recursive: true })
  }
  writeTaskManifest(task, nodes, taskDir)
  return taskDir
}
