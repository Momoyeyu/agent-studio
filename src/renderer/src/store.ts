import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  AgentNode,
  CommandPreset,
  NodeHandoffState,
  NodeInteractionState,
  Project,
  RecoveryStatus,
  StudioEvent,
  StudioSnapshot,
  Task,
} from '../../shared/types.ts'
import { api } from './api.ts'
import {
  computeMarkReportsReadTimestamp,
  mergeReportsLastReadAt,
  sortReportsChronologically,
  type UserReport,
} from './reports-types.ts'
import {
  parseSelectionMemory,
  pruneSelectionMemory,
  rememberNodeForTask,
  rememberTaskForProject,
  resolveProjectSelection,
  resolveTaskSelection,
  SELECTION_MEMORY_STORAGE_KEY,
  type SelectionMemory,
  serializeSelectionMemory,
} from './selection-memory.ts'

type TerminalListener = (nodeId: string, data: string, endOffset: number) => void

const EMPTY_REPORTS: UserReport[] = []
const REPORTS_REFRESH_DEBOUNCE_MS = 120

const readStoredSelectionMemory = (): SelectionMemory => {
  try {
    return parseSelectionMemory(window.localStorage.getItem(SELECTION_MEMORY_STORAGE_KEY))
  } catch {
    return parseSelectionMemory(null)
  }
}

export const useStudioStore = () => {
  const [projects, setProjects] = useState<Project[]>([])
  const [tasks, setTasks] = useState<Task[]>([])
  const [nodes, setNodes] = useState<AgentNode[]>([])
  const [presets, setPresets] = useState<CommandPreset[]>([])
  const [handoffs, setHandoffs] = useState<Record<string, NodeHandoffState>>({})
  const [interactionsByNode, setInteractionsByNode] = useState<
    Record<string, NodeInteractionState>
  >({})
  const [recoveryStatus, setRecoveryStatus] = useState<RecoveryStatus | null>(null)
  const [reportsByTask, setReportsByTask] = useState<Record<string, UserReport[]>>({})
  const [reportsLastReadByTask, setReportsLastReadByTask] = useState<Record<string, number | null>>(
    {}
  )
  const [reportsLoadingByTask, setReportsLoadingByTask] = useState<Record<string, boolean>>({})
  const [ready, setReady] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null)
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)

  const revRef = useRef({
    projects: 0,
    tasks: 0,
    nodes: 0,
    presets: 0,
    handoffs: 0,
    interactions: 0,
  })
  const terminalListeners = useRef(new Set<TerminalListener>())
  const handoffListeners = useRef(new Set<(handoff: NodeHandoffState) => void>())
  const interactionEscalatedListeners = useRef(
    new Set<(interaction: NodeInteractionState) => void>()
  )
  const projectsRef = useRef<Project[]>([])
  const tasksRef = useRef<Task[]>([])
  const nodesRef = useRef<AgentNode[]>([])
  const selectedProjectIdRef = useRef<string | null>(null)
  const selectedTaskIdRef = useRef<string | null>(null)
  const memoryRef = useRef<SelectionMemory | null>(null)
  const interactionsRef = useRef<Record<string, NodeInteractionState>>({})
  const recoveryRevRef = useRef(0)
  const reportsByTaskRef = useRef<Record<string, UserReport[]>>({})
  const reportsRequestSeqRef = useRef(new Map<string, number>())
  const reportsRefreshTimersRef = useRef(new Map<string, number>())
  const reportsLocalReadFloorRef = useRef<Record<string, number>>({})

  selectedProjectIdRef.current = selectedProjectId
  selectedTaskIdRef.current = selectedTaskId

  const pruneReportsForTasks = useCallback((removedTaskIds: Set<string>) => {
    if (removedTaskIds.size === 0) return
    let changed = false
    const nextReports = { ...reportsByTaskRef.current }
    for (const taskId of removedTaskIds) {
      if (taskId in nextReports) {
        delete nextReports[taskId]
        delete reportsLocalReadFloorRef.current[taskId]
        const timer = reportsRefreshTimersRef.current.get(taskId)
        if (timer !== undefined) {
          window.clearTimeout(timer)
          reportsRefreshTimersRef.current.delete(taskId)
        }
        changed = true
      }
    }
    if (!changed) return
    reportsByTaskRef.current = nextReports
    setReportsByTask(nextReports)
    setReportsLastReadByTask((prev) => {
      const next = { ...prev }
      for (const taskId of removedTaskIds) delete next[taskId]
      return next
    })
    setReportsLoadingByTask((prev) => {
      const next = { ...prev }
      for (const taskId of removedTaskIds) delete next[taskId]
      return next
    })
  }, [])

  const refreshReports = useCallback(async (taskId: string) => {
    if (!taskId || !api.listReports) return
    const seq = (reportsRequestSeqRef.current.get(taskId) ?? 0) + 1
    reportsRequestSeqRef.current.set(taskId, seq)
    setReportsLoadingByTask((prev) => (prev[taskId] ? prev : { ...prev, [taskId]: true }))
    try {
      const result = await api.listReports(taskId)
      if (reportsRequestSeqRef.current.get(taskId) !== seq) return
      const items = sortReportsChronologically(Array.isArray(result?.items) ? result.items : [])
      reportsByTaskRef.current = { ...reportsByTaskRef.current, [taskId]: items }
      setReportsByTask(reportsByTaskRef.current)
      const lastReadAt = mergeReportsLastReadAt(
        result?.lastReadAt,
        reportsLocalReadFloorRef.current[taskId] ?? 0
      )
      setReportsLastReadByTask((prev) => ({ ...prev, [taskId]: lastReadAt }))
    } catch {
      // Non-fatal: reports may be unavailable before the kernel handler is ready.
    } finally {
      if (reportsRequestSeqRef.current.get(taskId) === seq) {
        setReportsLoadingByTask((prev) => {
          if (!prev[taskId]) return prev
          const next = { ...prev }
          delete next[taskId]
          return next
        })
      }
    }
  }, [])

  const scheduleReportsRefresh = useCallback(
    (taskId: string | null | undefined, immediate = false) => {
      if (!taskId) return
      const existing = reportsRefreshTimersRef.current.get(taskId)
      if (existing !== undefined) {
        if (!immediate) return
        window.clearTimeout(existing)
      }
      if (immediate) {
        reportsRefreshTimersRef.current.delete(taskId)
        void refreshReports(taskId)
        return
      }
      const timer = window.setTimeout(() => {
        reportsRefreshTimersRef.current.delete(taskId)
        void refreshReports(taskId)
      }, REPORTS_REFRESH_DEBOUNCE_MS)
      reportsRefreshTimersRef.current.set(taskId, timer)
    },
    [refreshReports]
  )

  useEffect(
    () => () => {
      for (const timer of reportsRefreshTimersRef.current.values()) window.clearTimeout(timer)
      reportsRefreshTimersRef.current.clear()
    },
    []
  )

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

  useEffect(() => {
    let disposed = false

    const pruneInteractions = (shouldRemove: (interaction: NodeInteractionState) => boolean) => {
      const prev = interactionsRef.current
      let changed = false
      const next: Record<string, NodeInteractionState> = {}
      for (const [nodeId, item] of Object.entries(prev)) {
        if (shouldRemove(item)) changed = true
        else next[nodeId] = item
      }
      if (changed) {
        revRef.current.interactions += 1
        interactionsRef.current = next
        setInteractionsByNode(next)
      }
    }

    const applyEvent = (event: StudioEvent) => {
      const eventType = (event as { type: string }).type
      if (eventType === 'reports' || eventType === 'report') {
        const taskId = (event as unknown as { task_id?: string }).task_id
        scheduleReportsRefresh(taskId ?? selectedTaskIdRef.current, true)
      }
      switch (event.type) {
        case 'projects': {
          revRef.current.projects += 1
          projectsRef.current = event.projects
          setProjects(event.projects)
          const projectIds = new Set(event.projects.map((p) => p.id))
          const removedTaskIds = new Set(
            tasksRef.current.filter((t) => !projectIds.has(t.project_id)).map((t) => t.id)
          )
          if (removedTaskIds.size > 0) {
            const nextTasks = tasksRef.current.filter((t) => projectIds.has(t.project_id))
            tasksRef.current = nextTasks
            setTasks(nextTasks)
            pruneInteractions((item) => removedTaskIds.has(item.task_id))
            pruneReportsForTasks(removedTaskIds)
          }
          syncPrunedMemory(event.projects, tasksRef.current, nodesRef.current)
          break
        }
        case 'tasks': {
          revRef.current.tasks += 1
          const remainingTaskIds = new Set(event.tasks.map((t) => t.id))
          const removedTaskIds = new Set(
            tasksRef.current
              .filter((t) => t.project_id === event.project_id && !remainingTaskIds.has(t.id))
              .map((t) => t.id)
          )
          const nextTasks = [
            ...tasksRef.current.filter((t) => t.project_id !== event.project_id),
            ...event.tasks,
          ]
          tasksRef.current = nextTasks
          setTasks(nextTasks)
          if (removedTaskIds.size > 0) {
            pruneInteractions((item) => removedTaskIds.has(item.task_id))
            pruneReportsForTasks(removedTaskIds)
          }
          if (selectedTaskIdRef.current) {
            scheduleReportsRefresh(selectedTaskIdRef.current)
          }
          syncPrunedMemory(projectsRef.current, nextTasks, nodesRef.current)
          break
        }
        case 'nodes': {
          revRef.current.nodes += 1
          const nextNodes = [
            ...nodesRef.current.filter((n) => n.task_id !== event.task_id),
            ...event.nodes,
          ]
          nodesRef.current = nextNodes
          setNodes(nextNodes)
          const nodeIds = new Set(event.nodes.map((n) => n.id))
          pruneInteractions((item) => item.task_id === event.task_id && !nodeIds.has(item.node_id))
          scheduleReportsRefresh(event.task_id)
          syncPrunedMemory(projectsRef.current, tasksRef.current, nextNodes)
          break
        }
        case 'presets':
          revRef.current.presets += 1
          setPresets(event.presets)
          break
        case 'handoff':
          revRef.current.handoffs += 1
          setHandoffs((prev) => ({ ...prev, [event.handoff.node_id]: event.handoff }))
          for (const listener of handoffListeners.current) {
            listener(event.handoff)
          }
          break
        case 'handoff_cleared':
          revRef.current.handoffs += 1
          setHandoffs((prev) => {
            if (!(event.node_id in prev)) return prev
            const next = { ...prev }
            delete next[event.node_id]
            return next
          })
          break
        case 'interaction': {
          revRef.current.interactions += 1
          const previous = interactionsRef.current[event.interaction.node_id]
          const next = {
            ...interactionsRef.current,
            [event.interaction.node_id]: event.interaction,
          }
          interactionsRef.current = next
          setInteractionsByNode(next)
          if (event.interaction.escalated_to_user && !previous?.escalated_to_user) {
            for (const listener of interactionEscalatedListeners.current) {
              listener(event.interaction)
            }
          }
          break
        }
        case 'interaction_cleared':
          revRef.current.interactions += 1
          if (event.node_id in interactionsRef.current) {
            const next = { ...interactionsRef.current }
            delete next[event.node_id]
            interactionsRef.current = next
            setInteractionsByNode(next)
          }
          break
        case 'terminal':
          for (const listener of terminalListeners.current) {
            listener(event.node_id, event.data, event.end_offset)
          }
          break
        case 'recovery':
          recoveryRevRef.current += 1
          setRecoveryStatus(event.status)
          break
      }
    }

    const unsubscribe = api.onEvent(applyEvent)
    const startRecoveryRev = recoveryRevRef.current
    void api
      .getRecoveryStatus()
      .then((status) => {
        if (disposed || recoveryRevRef.current !== startRecoveryRev || !status) return
        setRecoveryStatus(status)
      })
      .catch(() => undefined)
    const startRev = { ...revRef.current }
    api
      .getSnapshot()
      .then((snapshot: StudioSnapshot) => {
        if (disposed) return
        const rev = revRef.current
        if (rev.projects === startRev.projects) {
          projectsRef.current = snapshot.projects
          setProjects(snapshot.projects)
        }
        if (rev.tasks === startRev.tasks) {
          tasksRef.current = snapshot.tasks
          setTasks(snapshot.tasks)
        }
        if (rev.nodes === startRev.nodes) {
          nodesRef.current = snapshot.nodes
          setNodes(snapshot.nodes)
        }
        syncPrunedMemory(projectsRef.current, tasksRef.current, nodesRef.current)
        if (rev.presets === startRev.presets) setPresets(snapshot.presets)
        if (rev.handoffs === startRev.handoffs && snapshot.handoffs) {
          const map: Record<string, NodeHandoffState> = {}
          for (const item of snapshot.handoffs) map[item.node_id] = item
          setHandoffs(map)
        }
        if (rev.interactions === startRev.interactions) {
          const map: Record<string, NodeInteractionState> = {}
          for (const item of snapshot.interactions ?? []) map[item.node_id] = item
          interactionsRef.current = map
          setInteractionsByNode(map)
        }
        setReady(true)
      })
      .catch((err) => {
        if (!disposed) setError(err instanceof Error ? err.message : String(err))
      })

    return () => {
      disposed = true
      unsubscribe()
    }
  }, [syncPrunedMemory, pruneReportsForTasks, scheduleReportsRefresh])

  useEffect(() => {
    if (!ready || !selectedTaskId) return
    void refreshReports(selectedTaskId)
  }, [ready, selectedTaskId, refreshReports])

  const projectTasks = useMemo(
    () => tasks.filter((t) => t.project_id === selectedProjectId),
    [tasks, selectedProjectId]
  )
  const taskNodes = useMemo(
    () => nodes.filter((n) => n.task_id === selectedTaskId),
    [nodes, selectedTaskId]
  )

  useEffect(() => {
    if (!ready) return
    if (selectedProjectId && projects.some((p) => p.id === selectedProjectId)) return
    const nextProjectId = projects[0]?.id ?? null
    const memory = getMemory()
    const target = resolveProjectSelection(nextProjectId, tasks, nodes, memory)
    setSelectedProjectId(target.projectId)
    setSelectedTaskId(target.taskId)
    setSelectedNodeId(target.nodeId)
    const next = rememberNodeForTask(
      rememberTaskForProject(memory, target.projectId, target.taskId),
      target.taskId,
      target.nodeId
    )
    commitMemory(next)
  }, [ready, projects, selectedProjectId, tasks, nodes, commitMemory, getMemory])

  useEffect(() => {
    if (!ready) return
    const memory = getMemory()
    if (projectTasks.some((t) => t.id === selectedTaskId)) {
      if (selectedProjectId && selectedTaskId) {
        commitMemory(rememberTaskForProject(memory, selectedProjectId, selectedTaskId))
      }
      return
    }
    const target = resolveProjectSelection(selectedProjectId, tasks, nodes, memory)
    setSelectedTaskId(target.taskId)
    setSelectedNodeId(target.nodeId)
    const next = rememberNodeForTask(
      rememberTaskForProject(memory, target.projectId, target.taskId),
      target.taskId,
      target.nodeId
    )
    commitMemory(next)
  }, [
    ready,
    selectedProjectId,
    projectTasks,
    selectedTaskId,
    tasks,
    nodes,
    commitMemory,
    getMemory,
  ])

  useEffect(() => {
    if (!ready) return
    const memory = getMemory()
    if (taskNodes.some((n) => n.id === selectedNodeId)) {
      if (selectedTaskId && selectedNodeId) {
        commitMemory(rememberNodeForTask(memory, selectedTaskId, selectedNodeId))
      }
      return
    }
    const target = resolveTaskSelection(selectedTaskId, tasks, nodes, memory)
    setSelectedNodeId(target.nodeId)
    if (target.taskId && target.nodeId) {
      commitMemory(rememberNodeForTask(memory, target.taskId, target.nodeId))
    }
  }, [ready, selectedTaskId, taskNodes, selectedNodeId, tasks, nodes, commitMemory, getMemory])

  const selectProject = useCallback(
    (projectId: string) => {
      const memory = getMemory()
      const target = resolveProjectSelection(projectId, tasksRef.current, nodesRef.current, memory)
      setSelectedProjectId(target.projectId)
      setSelectedTaskId(target.taskId)
      setSelectedNodeId(target.nodeId)
      const next = rememberNodeForTask(
        rememberTaskForProject(memory, target.projectId, target.taskId),
        target.taskId,
        target.nodeId
      )
      commitMemory(next)
    },
    [commitMemory, getMemory]
  )

  const selectTask = useCallback(
    (taskId: string) => {
      const memory = getMemory()
      const target = resolveTaskSelection(taskId, tasksRef.current, nodesRef.current, memory)
      const projectId = target.projectId ?? selectedProjectIdRef.current
      setSelectedTaskId(taskId)
      setSelectedNodeId(target.nodeId)
      const next = rememberNodeForTask(
        rememberTaskForProject(memory, projectId, taskId),
        taskId,
        target.nodeId
      )
      commitMemory(next)
    },
    [commitMemory, getMemory]
  )

  const rememberSelectedNode = useCallback(
    (nodeId: string) => {
      const node = nodesRef.current.find((n) => n.id === nodeId)
      const taskId = node?.task_id ?? selectedTaskIdRef.current
      setSelectedNodeId(nodeId)
      commitMemory(rememberNodeForTask(getMemory(), taskId, nodeId))
    },
    [commitMemory, getMemory]
  )

  const selectNode = useCallback(
    (nodeId: string) => {
      rememberSelectedNode(nodeId)
      const node = nodesRef.current.find((n) => n.id === nodeId)
      const taskId = node?.task_id ?? selectedTaskIdRef.current
      if (taskId && node && node.unread_count > 0) {
        void api.markNodeRead(taskId, nodeId).catch(() => undefined)
      }
    },
    [rememberSelectedNode]
  )

  const selectCreatedTask = useCallback(
    (task: Task, root: AgentNode) => {
      revRef.current.tasks += 1
      revRef.current.nodes += 1
      const nextTasks = tasksRef.current.some((t) => t.id === task.id)
        ? tasksRef.current
        : [...tasksRef.current, task]
      const nextNodes = nodesRef.current.some((n) => n.id === root.id)
        ? nodesRef.current
        : [...nodesRef.current, root]
      tasksRef.current = nextTasks
      nodesRef.current = nextNodes
      setTasks(nextTasks)
      setNodes(nextNodes)
      setSelectedProjectId(task.project_id)
      setSelectedTaskId(task.id)
      setSelectedNodeId(root.id)
      const next = rememberNodeForTask(
        rememberTaskForProject(getMemory(), task.project_id, task.id),
        task.id,
        root.id
      )
      commitMemory(next)
    },
    [commitMemory, getMemory]
  )

  const upsertNode = useCallback((updated: AgentNode) => {
    revRef.current.nodes += 1
    const idx = nodesRef.current.findIndex((n) => n.id === updated.id)
    const next = idx === -1 ? [...nodesRef.current, updated] : nodesRef.current.with(idx, updated)
    nodesRef.current = next
    setNodes(next)
  }, [])

  const applyRecoveryResult = useCallback((status: RecoveryStatus | undefined) => {
    if (status && typeof status.phase === 'string') {
      recoveryRevRef.current += 1
      setRecoveryStatus(status)
    }
  }, [])

  const cancelRecovery = useCallback(async () => {
    applyRecoveryResult(await api.cancelRecovery())
  }, [applyRecoveryResult])

  const retryFailedRecovery = useCallback(async () => {
    applyRecoveryResult(await api.retryFailedRecovery())
  }, [applyRecoveryResult])

  const dismissRecovery = useCallback(async () => {
    applyRecoveryResult(await api.dismissRecovery())
  }, [applyRecoveryResult])

  const markReportsRead = useCallback(async (taskId: string) => {
    if (!taskId) return
    const items = reportsByTaskRef.current[taskId] ?? EMPTY_REPORTS
    const timestamp = computeMarkReportsReadTimestamp(items)
    const floor = Math.max(reportsLocalReadFloorRef.current[taskId] ?? 0, timestamp)
    reportsLocalReadFloorRef.current[taskId] = floor
    setReportsLastReadByTask((prev) => ({
      ...prev,
      [taskId]: Math.max(prev[taskId] ?? 0, floor),
    }))
    try {
      await api.markReportsRead(taskId)
    } catch {
      // Non-fatal: the local floor still clears the badge for this session.
    }
  }, [])

  const deleteReport = useCallback(async (reportId: string) => {
    await api.deleteReport(reportId)
    let changed = false
    const next: Record<string, UserReport[]> = {}
    for (const [taskId, items] of Object.entries(reportsByTaskRef.current)) {
      if (items.some((item) => item.id === reportId)) {
        next[taskId] = items.filter((item) => item.id !== reportId)
        changed = true
      } else {
        next[taskId] = items
      }
    }
    if (changed) {
      reportsByTaskRef.current = next
      setReportsByTask(next)
    }
  }, [])

  const onTerminalData = useCallback((listener: TerminalListener) => {
    terminalListeners.current.add(listener)
    return () => {
      terminalListeners.current.delete(listener)
    }
  }, [])

  const onHandoffEvent = useCallback((listener: (handoff: NodeHandoffState) => void) => {
    handoffListeners.current.add(listener)
    return () => {
      handoffListeners.current.delete(listener)
    }
  }, [])

  const onInteractionEscalated = useCallback(
    (listener: (interaction: NodeInteractionState) => void) => {
      interactionEscalatedListeners.current.add(listener)
      return () => {
        interactionEscalatedListeners.current.delete(listener)
      }
    },
    []
  )

  return {
    ready,
    error,
    projects,
    tasks: projectTasks,
    nodes: taskNodes,
    presets,
    handoffs,
    interactionsByNode,
    recoveryStatus,
    reports: selectedTaskId ? (reportsByTask[selectedTaskId] ?? EMPTY_REPORTS) : EMPTY_REPORTS,
    reportsLastReadAt: selectedTaskId ? (reportsLastReadByTask[selectedTaskId] ?? null) : null,
    reportsLoading: selectedTaskId ? Boolean(reportsLoadingByTask[selectedTaskId]) : false,
    selectedProjectId,
    selectedTaskId,
    selectedNodeId,
    setSelectedProjectId: selectProject,
    setSelectedTaskId: selectTask,
    selectNode: rememberSelectedNode,
    selectNodeAndMarkRead: selectNode,
    selectCreatedTask,
    upsertNode,
    cancelRecovery,
    retryFailedRecovery,
    dismissRecovery,
    refreshReports,
    markReportsRead,
    deleteReport,
    onTerminalData,
    onHandoffEvent,
    onInteractionEscalated,
  }
}
