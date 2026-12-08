import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  AgentNode,
  CommandPreset,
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
  const [ready, setReady] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null)
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)

  const revRef = useRef({ projects: 0, tasks: 0, nodes: 0, presets: 0 })
  const terminalListeners = useRef(new Set<TerminalListener>())

  useEffect(() => {
    let disposed = false
    const applyEvent = (event: StudioEvent) => {
      switch (event.type) {
        case 'projects':
          revRef.current.projects += 1
          setProjects(event.projects)
          break
        case 'tasks':
          revRef.current.tasks += 1
          setTasks((prev) => [
            ...prev.filter((t) => t.project_id !== event.project_id),
            ...event.tasks,
          ])
          break
        case 'nodes':
          revRef.current.nodes += 1
          setNodes((prev) => [...prev.filter((n) => n.task_id !== event.task_id), ...event.nodes])
          break
        case 'presets':
          revRef.current.presets += 1
          setPresets(event.presets)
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
        if (rev.tasks === startRev.tasks) setTasks(snapshot.tasks)
        if (rev.nodes === startRev.nodes) setNodes(snapshot.nodes)
        if (rev.presets === startRev.presets) setPresets(snapshot.presets)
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

  return {
    ready,
    error,
    projects,
    tasks: projectTasks,
    nodes: taskNodes,
    presets,
    selectedProjectId,
    selectedTaskId,
    selectedNodeId,
    setSelectedProjectId,
    setSelectedTaskId,
    selectNode: setSelectedNodeId,
    selectNodeAndMarkRead: selectNode,
    upsertNode,
    onTerminalData,
  }
}
