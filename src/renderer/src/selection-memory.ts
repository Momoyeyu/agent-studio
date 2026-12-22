import { isTaskArchived } from '../../shared/project-task-types.ts'
import type { AgentNode, Project, Task } from '../../shared/types.ts'

export const SELECTION_MEMORY_STORAGE_KEY = 'agent-studio-selection-memory'

const MAX_MEMORY_ENTRIES = 200
const BLOCKED_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export interface SelectionMemory {
  lastTaskByProject: Record<string, string>
  lastIndependentTask?: string
  lastNodeByTask: Record<string, string>
}

export const createEmptySelectionMemory = (): SelectionMemory => ({
  lastTaskByProject: {},
  lastNodeByTask: {},
})

const readOwn = (
  map: Record<string, string>,
  key: string | null | undefined
): string | undefined => (key && Object.hasOwn(map, key) ? map[key] : undefined)

const sanitizeIdMap = (value: unknown): Record<string, string> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const result: Record<string, string> = {}
  const entries = Object.entries(value)
  for (const [key, item] of entries.slice(-MAX_MEMORY_ENTRIES)) {
    if (!key || BLOCKED_KEYS.has(key) || typeof item !== 'string' || !item) continue
    Object.defineProperty(result, key, {
      value: item,
      enumerable: true,
      configurable: true,
      writable: true,
    })
  }
  return result
}

const sameIdMap = (a: Record<string, string>, b: Record<string, string>): boolean => {
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  return aKeys.length === bKeys.length && aKeys.every((key) => readOwn(b, key) === a[key])
}

export const parseSelectionMemory = (raw: string | null): SelectionMemory => {
  if (!raw) return createEmptySelectionMemory()
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return createEmptySelectionMemory()
    }
    const record = parsed as Record<string, unknown>
    return {
      lastTaskByProject: sanitizeIdMap(record.lastTaskByProject),
      ...(typeof record.lastIndependentTask === 'string' && record.lastIndependentTask
        ? { lastIndependentTask: record.lastIndependentTask }
        : {}),
      lastNodeByTask: sanitizeIdMap(record.lastNodeByTask),
    }
  } catch {
    return createEmptySelectionMemory()
  }
}

export const serializeSelectionMemory = (memory: SelectionMemory): string =>
  JSON.stringify({
    lastTaskByProject: sanitizeIdMap(memory.lastTaskByProject),
    lastIndependentTask: memory.lastIndependentTask,
    lastNodeByTask: sanitizeIdMap(memory.lastNodeByTask),
  })

export const resolveProjectTaskId = (
  projectTasks: readonly Pick<Task, 'id'>[],
  rememberedTaskId: string | undefined
): string | null => {
  if (projectTasks.length === 0) return null
  if (rememberedTaskId && projectTasks.some((task) => task.id === rememberedTaskId)) {
    return rememberedTaskId
  }
  return projectTasks.at(-1)?.id ?? null
}

export const resolveTaskNodeId = (
  taskNodes: readonly Pick<AgentNode, 'id' | 'parent_id'>[],
  rememberedNodeId: string | undefined,
  rootNodeId?: string | null
): string | null => {
  if (taskNodes.length === 0) return null
  if (rememberedNodeId && taskNodes.some((node) => node.id === rememberedNodeId)) {
    return rememberedNodeId
  }
  if (rootNodeId && taskNodes.some((node) => node.id === rootNodeId)) {
    return rootNodeId
  }
  return (taskNodes.find((node) => node.parent_id === null) ?? taskNodes[0])?.id ?? null
}

const setOwn = (
  map: Record<string, string>,
  key: string,
  value: string
): Record<string, string> => {
  const next = { ...map }
  Object.defineProperty(next, key, { value, enumerable: true, configurable: true, writable: true })
  return next
}

export const rememberTaskForProject = (
  memory: SelectionMemory,
  projectId: string | null | undefined,
  taskId: string | null | undefined
): SelectionMemory => {
  if (projectId === null) {
    if (memory.lastIndependentTask === (taskId || undefined)) return memory
    const next = { ...memory }
    if (taskId) next.lastIndependentTask = taskId
    else delete next.lastIndependentTask
    return next
  }
  if (!projectId || BLOCKED_KEYS.has(projectId)) return memory
  if (!taskId) {
    if (!Object.hasOwn(memory.lastTaskByProject, projectId)) return memory
    const next = { ...memory.lastTaskByProject }
    delete next[projectId]
    return { ...memory, lastTaskByProject: next }
  }
  if (readOwn(memory.lastTaskByProject, projectId) === taskId) return memory
  return { ...memory, lastTaskByProject: setOwn(memory.lastTaskByProject, projectId, taskId) }
}

export const rememberNodeForTask = (
  memory: SelectionMemory,
  taskId: string | null | undefined,
  nodeId: string | null | undefined
): SelectionMemory => {
  if (!taskId || BLOCKED_KEYS.has(taskId)) return memory
  if (!nodeId) {
    if (!Object.hasOwn(memory.lastNodeByTask, taskId)) return memory
    const next = { ...memory.lastNodeByTask }
    delete next[taskId]
    return { ...memory, lastNodeByTask: next }
  }
  if (readOwn(memory.lastNodeByTask, taskId) === nodeId) return memory
  return { ...memory, lastNodeByTask: setOwn(memory.lastNodeByTask, taskId, nodeId) }
}

export const pruneSelectionMemory = (
  memory: SelectionMemory,
  projects: readonly Pick<Project, 'id'>[],
  tasks: readonly Pick<Task, 'id' | 'project_id'>[],
  nodes?: readonly Pick<AgentNode, 'id' | 'task_id'>[]
): SelectionMemory => {
  const projectIds = new Set(projects.map((project) => project.id))
  const tasksById = new Map(tasks.map((task) => [task.id, task]))
  const nodeTaskById = nodes ? new Map(nodes.map((node) => [node.id, node.task_id])) : null

  const lastTaskByProject: Record<string, string> = {}
  for (const [projectId, taskId] of Object.entries(memory.lastTaskByProject)) {
    const task = tasksById.get(taskId)
    if (projectIds.has(projectId) && task && task.project_id === projectId) {
      Object.defineProperty(lastTaskByProject, projectId, {
        value: taskId,
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }
  }

  const lastNodeByTask: Record<string, string> = {}
  for (const [taskId, nodeId] of Object.entries(memory.lastNodeByTask)) {
    if (!tasksById.has(taskId)) continue
    if (nodeTaskById && nodeTaskById.get(nodeId) !== taskId) continue
    Object.defineProperty(lastNodeByTask, taskId, {
      value: nodeId,
      enumerable: true,
      configurable: true,
      writable: true,
    })
  }

  const lastIndependentTask =
    memory.lastIndependentTask && tasksById.get(memory.lastIndependentTask)?.project_id === null
      ? memory.lastIndependentTask
      : undefined
  if (
    sameIdMap(lastTaskByProject, memory.lastTaskByProject) &&
    sameIdMap(lastNodeByTask, memory.lastNodeByTask) &&
    lastIndependentTask === memory.lastIndependentTask
  ) {
    return memory
  }
  return {
    lastTaskByProject,
    lastNodeByTask,
    ...(lastIndependentTask ? { lastIndependentTask } : {}),
  }
}

export interface SelectionTarget {
  projectId: string | null
  taskId: string | null
  nodeId: string | null
}

export const resolveProjectSelection = (
  projectId: string | null,
  tasks: readonly Task[],
  nodes: readonly AgentNode[],
  memory: SelectionMemory
): SelectionTarget => {
  const projectTasks = tasks.filter(
    (task) => task.project_id === projectId && !isTaskArchived(task)
  )
  const taskId = resolveProjectTaskId(
    projectTasks,
    projectId === null ? memory.lastIndependentTask : readOwn(memory.lastTaskByProject, projectId)
  )
  const task = projectTasks.find((item) => item.id === taskId)
  const taskNodes = taskId ? nodes.filter((node) => node.task_id === taskId) : []
  const nodeId = resolveTaskNodeId(
    taskNodes,
    readOwn(memory.lastNodeByTask, taskId),
    task?.root_node_id
  )
  return { projectId, taskId, nodeId }
}

export const resolveTaskSelection = (
  taskId: string | null,
  tasks: readonly Task[],
  nodes: readonly AgentNode[],
  memory: SelectionMemory
): SelectionTarget => {
  const task = taskId ? tasks.find((item) => item.id === taskId) : undefined
  if (task && isTaskArchived(task))
    return { projectId: task.project_id, taskId: null, nodeId: null }
  const taskNodes = taskId ? nodes.filter((node) => node.task_id === taskId) : []
  const nodeId = resolveTaskNodeId(
    taskNodes,
    readOwn(memory.lastNodeByTask, taskId),
    task?.root_node_id
  )
  return { projectId: task?.project_id ?? null, taskId, nodeId }
}
