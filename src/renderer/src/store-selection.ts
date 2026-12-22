import { type RefObject, useCallback, useLayoutEffect, useMemo, useRef } from 'react'
import { isTaskArchived } from '../../shared/project-task-types.ts'
import type { AgentNode, Project, Task } from '../../shared/types.ts'
import {
  parseSelectionMemory,
  pruneSelectionMemory,
  rememberNodeForTask,
  rememberTaskForProject,
  resolveProjectSelection,
  resolveTaskSelection,
  SELECTION_MEMORY_STORAGE_KEY,
  type SelectionMemory,
  type SelectionTarget,
  serializeSelectionMemory,
} from './selection-memory.ts'
import {
  insertCreatedTask,
  type StoreCollections,
  updateTaskInCollections,
} from './store-events.ts'

export const useScopedCollection = <T>(
  items: T[],
  scopeId: string | null,
  matches: (item: T, scopeId: string | null) => boolean
): T[] => {
  const cacheRef = useRef<{ scopeId: string | null; result: T[] } | null>(null)
  return useMemo(() => {
    const next = items.filter((item) => matches(item, scopeId))
    const cache = cacheRef.current
    if (
      cache &&
      cache.scopeId === scopeId &&
      cache.result.length === next.length &&
      cache.result.every((item, index) => item === next[index])
    ) {
      return cache.result
    }
    cacheRef.current = { scopeId, result: next }
    return next
  }, [items, scopeId, matches])
}

export const useTaskProjections = (tasks: Task[]) =>
  useMemo(
    () => ({
      activeTasks: tasks.filter((task) => !isTaskArchived(task)),
      archivedTasks: tasks
        .filter(isTaskArchived)
        .sort((a, b) => b.archived_at - a.archived_at || a.id.localeCompare(b.id)),
    }),
    [tasks]
  )

const readStoredSelectionMemory = (): SelectionMemory => {
  try {
    return parseSelectionMemory(window.localStorage.getItem(SELECTION_MEMORY_STORAGE_KEY))
  } catch {
    return parseSelectionMemory(null)
  }
}

const rememberTarget = (memory: SelectionMemory, target: SelectionTarget): SelectionMemory =>
  rememberNodeForTask(
    rememberTaskForProject(memory, target.projectId, target.taskId),
    target.taskId,
    target.nodeId
  )

export const useSelectionMemory = () => {
  const memoryRef = useRef<SelectionMemory | null>(null)

  const commitMemory = useCallback((next: SelectionMemory) => {
    if (memoryRef.current === next) return
    memoryRef.current = next
    try {
      window.localStorage.setItem(SELECTION_MEMORY_STORAGE_KEY, serializeSelectionMemory(next))
    } catch {
      // Storage may be unavailable or full in restricted contexts.
    }
  }, [])

  const getMemory = useCallback((): SelectionMemory => {
    if (!memoryRef.current) memoryRef.current = readStoredSelectionMemory()
    return memoryRef.current
  }, [])

  const syncPrunedMemory = useCallback(
    (projectList: Project[], taskList: Task[], nodeList: AgentNode[]) => {
      commitMemory(pruneSelectionMemory(getMemory(), projectList, taskList, nodeList))
    },
    [commitMemory, getMemory]
  )

  return { getMemory, commitMemory, syncPrunedMemory }
}

type SelectionMemoryAccess = ReturnType<typeof useSelectionMemory>

interface SelectionState {
  projectId: string | null | undefined
  taskId: string | null
  nodeId: string | null
  setProjectId: (id: string | null) => void
  setTaskId: (id: string | null) => void
  setNodeId: (id: string | null) => void
}

export const useSelectionSync = (
  ready: boolean,
  projects: Project[],
  tasks: Task[],
  nodes: AgentNode[],
  selection: SelectionState,
  memory: SelectionMemoryAccess
) => {
  const {
    projectId: selectedProjectId,
    taskId: selectedTaskId,
    nodeId: selectedNodeId,
    setProjectId,
    setTaskId,
    setNodeId,
  } = selection
  const { getMemory, commitMemory } = memory

  // A nodes event can render just before the recruit RPC selects the new Agent.
  // Reconcile during that commit so a pending effect cannot replay the old task.
  useLayoutEffect(() => {
    if (!ready) return
    const selectedTask = tasks.find(({ id }) => id === selectedTaskId)
    const keepNode =
      selectedTask &&
      nodes.some((node) => node.id === selectedNodeId && node.task_id === selectedTask.id)
    if (keepNode && selectedProjectId === selectedTask.project_id) return
    const current = getMemory()
    let projectId = selectedProjectId
    if (projectId === undefined) {
      projectId = tasks.some((task) => task.project_id === null) ? null : (projects[0]?.id ?? null)
    }
    if (!selectedTask && projectId !== null && !projects.some(({ id }) => id === projectId)) {
      projectId = null
    }
    const target = selectedTask
      ? resolveTaskSelection(selectedTask.id, tasks, nodes, current)
      : resolveProjectSelection(projectId, tasks, nodes, current)
    if (keepNode) target.nodeId = selectedNodeId
    setProjectId(target.projectId)
    setTaskId(target.taskId)
    setNodeId(target.nodeId)
    commitMemory(rememberTarget(current, target))
  }, [
    ready,
    projects,
    selectedProjectId,
    selectedTaskId,
    selectedNodeId,
    tasks,
    nodes,
    commitMemory,
    getMemory,
    setProjectId,
    setTaskId,
    setNodeId,
  ])
}

interface SelectionSetters {
  setProjectId: (id: string | null) => void
  setTaskId: (id: string | null) => void
  setNodeId: (id: string | null) => void
  setTasks: (tasks: Task[]) => void
  setNodes: (nodes: AgentNode[]) => void
}

export const useSelectionActions = (
  collectionsRef: RefObject<StoreCollections>,
  selectedTaskIdRef: RefObject<string | null>,
  setters: SelectionSetters,
  memory: SelectionMemoryAccess
) => {
  const { getMemory, commitMemory } = memory
  const { setProjectId, setTaskId, setNodeId, setTasks, setNodes } = setters

  const selectTarget = useCallback(
    (target: SelectionTarget) => {
      setProjectId(target.projectId)
      setTaskId(target.taskId)
      setNodeId(target.nodeId)
      commitMemory(rememberTarget(getMemory(), target))
    },
    [commitMemory, getMemory, setProjectId, setTaskId, setNodeId]
  )

  const selectProject = useCallback(
    (projectId: string | null) => {
      const { tasks, nodes } = collectionsRef.current
      selectTarget(resolveProjectSelection(projectId, tasks, nodes, getMemory()))
    },
    [collectionsRef, getMemory, selectTarget]
  )

  const selectTask = useCallback(
    (taskId: string) => {
      const { tasks, nodes } = collectionsRef.current
      if (!tasks.some((task) => task.id === taskId && !isTaskArchived(task))) return
      selectTarget(resolveTaskSelection(taskId, tasks, nodes, getMemory()))
    },
    [collectionsRef, getMemory, selectTarget]
  )

  const selectNode = useCallback(
    (nodeId: string) => {
      const { tasks, nodes } = collectionsRef.current
      const node = nodes.find((n) => n.id === nodeId)
      if (node && tasks.some((task) => task.id === node.task_id && isTaskArchived(task))) return
      const taskId = node?.task_id ?? selectedTaskIdRef.current
      setNodeId(nodeId)
      commitMemory(rememberNodeForTask(getMemory(), taskId, nodeId))
    },
    [collectionsRef, selectedTaskIdRef, commitMemory, getMemory, setNodeId]
  )

  const selectCreatedTask = useCallback(
    (task: Task, root: AgentNode) => {
      const next = insertCreatedTask(collectionsRef.current, task, root)
      setTasks(next.tasks)
      setNodes(next.nodes)
      selectTarget({ projectId: task.project_id, taskId: task.id, nodeId: root.id })
    },
    [collectionsRef, setTasks, setNodes, selectTarget]
  )

  const navigateToNode = useCallback(
    (target: { projectId: string | null; taskId: string; nodeId: string }) => {
      const { tasks, nodes } = collectionsRef.current
      const task = tasks.find(({ id }) => id === target.taskId)
      if (!task || isTaskArchived(task)) return
      if (!nodes.some((node) => node.id === target.nodeId && node.task_id === task.id)) return
      selectTarget({ ...target, projectId: task.project_id })
    },
    [collectionsRef, selectTarget]
  )

  const updateTask = useCallback(
    (task: Task) => {
      setTasks(updateTaskInCollections(collectionsRef.current, task))
    },
    [collectionsRef, setTasks]
  )

  return {
    setSelectedProjectId: selectProject,
    setSelectedTaskId: selectTask,
    selectNode,
    selectCreatedTask,
    navigateToNode,
    updateTask,
  }
}
