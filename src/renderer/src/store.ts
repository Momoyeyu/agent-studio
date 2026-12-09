import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  AgentNode,
  CommandPreset,
  NodeHandoffState,
  NodeInteractionState,
  Project,
  StudioEvent,
  StudioSnapshot,
  Task,
} from '../../shared/types.ts'
import { api } from './api.ts'

type TerminalListener = (nodeId: string, data: string, endOffset: number) => void

export const useStudioStore = () => {
  const [projects, setProjects] = useState<Project[]>([])
  const [tasks, setTasks] = useState<Task[]>([])
  const [nodes, setNodes] = useState<AgentNode[]>([])
  const [presets, setPresets] = useState<CommandPreset[]>([])
  const [handoffs, setHandoffs] = useState<Record<string, NodeHandoffState>>({})
  const [interactionsByNode, setInteractionsByNode] = useState<
    Record<string, NodeInteractionState>
  >({})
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
  const tasksRef = useRef<Task[]>([])
  const interactionsRef = useRef<Record<string, NodeInteractionState>>({})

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
      switch (event.type) {
        case 'projects': {
          revRef.current.projects += 1
          setProjects(event.projects)
          const projectIds = new Set(event.projects.map((p) => p.id))
          const removedTaskIds = new Set(
            tasksRef.current.filter((t) => !projectIds.has(t.project_id)).map((t) => t.id)
          )
          if (removedTaskIds.size > 0) {
            pruneInteractions((item) => removedTaskIds.has(item.task_id))
          }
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
          }
          break
        }
        case 'nodes': {
          revRef.current.nodes += 1
          setNodes((prev) => [...prev.filter((n) => n.task_id !== event.task_id), ...event.nodes])
          const nodeIds = new Set(event.nodes.map((n) => n.id))
          pruneInteractions((item) => item.task_id === event.task_id && !nodeIds.has(item.node_id))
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
      }
    }

    const unsubscribe = api.onEvent(applyEvent)
    const startRev = { ...revRef.current }
    api
      .getSnapshot()
      .then((snapshot: StudioSnapshot) => {
        if (disposed) return
        const rev = revRef.current
        if (rev.projects === startRev.projects) setProjects(snapshot.projects)
        if (rev.tasks === startRev.tasks) {
          tasksRef.current = snapshot.tasks
          setTasks(snapshot.tasks)
        }
        if (rev.nodes === startRev.nodes) setNodes(snapshot.nodes)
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
  }, [])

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
    if (!selectedProjectId || !projects.some((p) => p.id === selectedProjectId)) {
      setSelectedProjectId(projects[0]?.id ?? null)
    }
  }, [ready, projects, selectedProjectId])

  useEffect(() => {
    if (!ready) return
    if (!projectTasks.some((t) => t.id === selectedTaskId)) {
      setSelectedTaskId(projectTasks.at(-1)?.id ?? null)
    }
  }, [ready, projectTasks, selectedTaskId])

  useEffect(() => {
    if (!ready) return
    if (!taskNodes.some((n) => n.id === selectedNodeId)) {
      setSelectedNodeId(taskNodes.find((n) => n.parent_id === null)?.id ?? taskNodes[0]?.id ?? null)
    }
  }, [ready, taskNodes, selectedNodeId])

  const selectNode = useCallback(
    (nodeId: string) => {
      setSelectedNodeId(nodeId)
      if (selectedTaskId) {
        const node = taskNodes.find((n) => n.id === nodeId)
        if (node && node.unread_count > 0) {
          void api.markNodeRead(selectedTaskId, nodeId).catch(() => undefined)
        }
      }
    },
    [selectedTaskId, taskNodes]
  )

  const upsertNode = useCallback((updated: AgentNode) => {
    revRef.current.nodes += 1
    setNodes((prev) => {
      const idx = prev.findIndex((n) => n.id === updated.id)
      if (idx === -1) return [...prev, updated]
      const next = [...prev]
      next[idx] = updated
      return next
    })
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
    selectedProjectId,
    selectedTaskId,
    selectedNodeId,
    setSelectedProjectId,
    setSelectedTaskId,
    selectNode: setSelectedNodeId,
    selectNodeAndMarkRead: selectNode,
    upsertNode,
    onTerminalData,
    onHandoffEvent,
    onInteractionEscalated,
  }
}
