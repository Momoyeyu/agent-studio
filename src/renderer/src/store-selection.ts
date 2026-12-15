import { type RefObject, useCallback, useEffect, useRef } from 'react'
import type { AgentNode, Project, Task } from '../../shared/types.ts'
import { api } from './api.ts'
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
import { insertCreatedTask, type StoreCollections } from './store-events.ts'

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
  projectId: string | null
  taskId: string | null
  nodeId: string | null
  projectTasks: Task[]
  taskNodes: AgentNode[]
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
    projectTasks,
    taskNodes,
    setProjectId,
    setTaskId,
    setNodeId,
  } = selection
  const { getMemory, commitMemory } = memory

  useEffect(() => {
    if (!ready) return
    if (selectedProjectId && projects.some((p) => p.id === selectedProjectId)) return
    const nextProjectId = projects[0]?.id ?? null
    const current = getMemory()
    const target = resolveProjectSelection(nextProjectId, tasks, nodes, current)
    setProjectId(target.projectId)
    setTaskId(target.taskId)
    setNodeId(target.nodeId)
    commitMemory(rememberTarget(current, target))
  }, [
    ready,
    projects,
    selectedProjectId,
    tasks,
    nodes,
    commitMemory,
    getMemory,
    setProjectId,
    setTaskId,
    setNodeId,
  ])

  useEffect(() => {
    if (!ready) return
    const current = getMemory()
    if (projectTasks.some((t) => t.id === selectedTaskId)) {
      if (selectedProjectId && selectedTaskId) {
        commitMemory(rememberTaskForProject(current, selectedProjectId, selectedTaskId))
      }
      return
    }
    const target = resolveProjectSelection(selectedProjectId, tasks, nodes, current)
    setTaskId(target.taskId)
    setNodeId(target.nodeId)
    commitMemory(rememberTarget(current, target))
  }, [
    ready,
    selectedProjectId,
    projectTasks,
    selectedTaskId,
    tasks,
    nodes,
    commitMemory,
    getMemory,
    setTaskId,
    setNodeId,
  ])

  useEffect(() => {
    if (!ready) return
    const current = getMemory()
    if (taskNodes.some((n) => n.id === selectedNodeId)) {
      if (selectedTaskId && selectedNodeId) {
        commitMemory(rememberNodeForTask(current, selectedTaskId, selectedNodeId))
      }
      return
    }
    const target = resolveTaskSelection(selectedTaskId, tasks, nodes, current)
    setNodeId(target.nodeId)
    if (target.taskId && target.nodeId) {
      commitMemory(rememberNodeForTask(current, target.taskId, target.nodeId))
    }
  }, [
    ready,
    selectedTaskId,
    taskNodes,
    selectedNodeId,
    tasks,
    nodes,
    commitMemory,
    getMemory,
    setNodeId,
  ])
}

const markNodeReadIfUnread = (nodes: AgentNode[], nodeId: string) => {
  const node = nodes.find((n) => n.id === nodeId)
  if (node && node.unread_count > 0) {
    void api.markNodeRead(node.task_id, nodeId).catch(() => undefined)
  }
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
  selectedProjectIdRef: RefObject<string | null>,
  selectedTaskIdRef: RefObject<string | null>,
  setters: SelectionSetters,
  memory: SelectionMemoryAccess
) => {
  const { getMemory, commitMemory } = memory
  const { setProjectId, setTaskId, setNodeId, setTasks, setNodes } = setters

  const selectProject = useCallback(
    (projectId: string) => {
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
      const projectId = target.projectId ?? selectedProjectIdRef.current
      setTaskId(taskId)
      setNodeId(target.nodeId)
      commitMemory(rememberTarget(current, { projectId, taskId, nodeId: target.nodeId }))
    },
    [collectionsRef, selectedProjectIdRef, commitMemory, getMemory, setTaskId, setNodeId]
  )

  const rememberSelectedNode = useCallback(
    (nodeId: string) => {
      const node = collectionsRef.current.nodes.find((n) => n.id === nodeId)
      const taskId = node?.task_id ?? selectedTaskIdRef.current
      setNodeId(nodeId)
      commitMemory(rememberNodeForTask(getMemory(), taskId, nodeId))
    },
    [collectionsRef, selectedTaskIdRef, commitMemory, getMemory, setNodeId]
  )

  const selectNode = useCallback(
    (nodeId: string) => {
      rememberSelectedNode(nodeId)
      markNodeReadIfUnread(collectionsRef.current.nodes, nodeId)
    },
    [collectionsRef, rememberSelectedNode]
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
    (target: { projectId: string; taskId: string; nodeId: string }) => {
      applyTargetSelection(target, getMemory(), commitMemory, setProjectId, setTaskId, setNodeId)
      markNodeReadIfUnread(collectionsRef.current.nodes, target.nodeId)
    },
    [collectionsRef, commitMemory, getMemory, setProjectId, setTaskId, setNodeId]
  )

  return {
    setSelectedProjectId: selectProject,
    setSelectedTaskId: selectTask,
    selectNode: rememberSelectedNode,
    selectNodeAndMarkRead: selectNode,
    selectCreatedTask,
    navigateToNode,
  }
}
