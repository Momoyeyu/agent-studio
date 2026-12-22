import { type RefObject, useCallback, useLayoutEffect, useRef } from 'react'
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
  upsertTaskInCollections,
} from './store-events.ts'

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

const applyTargetSelection = (
  target: SelectionTarget,
  current: SelectionMemory,
  commitMemory: SelectionMemoryAccess['commitMemory'],
  setProjectId: SelectionSetters['setProjectId'],
  setTaskId: SelectionSetters['setTaskId'],
  setNodeId: SelectionSetters['setNodeId']
) => {
  setProjectId(target.projectId)
  setTaskId(target.taskId)
  setNodeId(target.nodeId)
  commitMemory(rememberTarget(current, target))
}

export const useSelectionActions = (
  collectionsRef: RefObject<StoreCollections>,
  selectedTaskIdRef: RefObject<string | null>,
  setters: SelectionSetters,
  memory: SelectionMemoryAccess
) => {
  const { getMemory, commitMemory } = memory
  const { setProjectId, setTaskId, setNodeId, setTasks, setNodes } = setters

  const selectProject = useCallback(
    (projectId: string | null) => {
      const current = getMemory()
      const { tasks, nodes } = collectionsRef.current
      applyTargetSelection(
        resolveProjectSelection(projectId, tasks, nodes, current),
        current,
        commitMemory,
        setProjectId,
        setTaskId,
        setNodeId
      )
    },
    [collectionsRef, commitMemory, getMemory, setProjectId, setTaskId, setNodeId]
  )

  const selectTask = useCallback(
    (taskId: string) => {
      const current = getMemory()
      const { tasks, nodes } = collectionsRef.current
      const target = resolveTaskSelection(taskId, tasks, nodes, current)
      if (!tasks.some((task) => task.id === taskId)) return
      applyTargetSelection(target, current, commitMemory, setProjectId, setTaskId, setNodeId)
    },
    [collectionsRef, commitMemory, getMemory, setProjectId, setTaskId, setNodeId]
  )

  const selectNode = useCallback(
    (nodeId: string) => {
      const node = collectionsRef.current.nodes.find((n) => n.id === nodeId)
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
      setProjectId(task.project_id)
      setTaskId(task.id)
      setNodeId(root.id)
      commitMemory(
        rememberTarget(getMemory(), {
          projectId: task.project_id,
          taskId: task.id,
          nodeId: root.id,
        })
      )
    },
    [
      collectionsRef,
      setTasks,
      setNodes,
      setProjectId,
      setTaskId,
      setNodeId,
      commitMemory,
      getMemory,
    ]
  )

  const navigateToNode = useCallback(
    (target: { projectId: string | null; taskId: string; nodeId: string }) => {
      applyTargetSelection(target, getMemory(), commitMemory, setProjectId, setTaskId, setNodeId)
    },
    [commitMemory, getMemory, setProjectId, setTaskId, setNodeId]
  )

  const upsertTask = useCallback(
    (task: Task) => {
      setTasks(upsertTaskInCollections(collectionsRef.current, task))
    },
    [collectionsRef, setTasks]
  )

  return {
    setSelectedProjectId: selectProject,
    setSelectedTaskId: selectTask,
    selectNode,
    selectCreatedTask,
    navigateToNode,
    upsertTask,
  }
}
