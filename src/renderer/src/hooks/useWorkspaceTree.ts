import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { formatErrorMessage, useToast } from '@/ui'
import type { Task } from '../../../shared/types.ts'
import { SIDEBAR_CLEAR_FILTER_EVENT } from '../components/org-tree-filter.ts'
import { buildTaskGroups, groupName, type SidebarTask } from '../components/workspace-tree.ts'
import { REVEAL_NODE_EVENT, type RevealNodeDetail } from '../notification-navigation.ts'
import type { StudioStore } from '../store.ts'
import { useTaskDrag } from './useTaskDrag.ts'

const setMember = <T>(items: Set<T>, id: T, present: boolean) => {
  if (items.has(id) === present) return items
  const next = new Set(items)
  if (present) next.add(id)
  else next.delete(id)
  return next
}

export const useWorkspaceTree = ({
  projects,
  allTasks,
  allNodes,
  nodes,
  presets,
  selectedTaskId,
  selectedProjectId,
  selectedNodeId,
  upsertTask,
}: StudioStore) => {
  const [query, setSearch] = useState('')
  const [hiddenMatches, setHiddenMatches] = useState(() => new Set<string>())
  const setQuery = useCallback((value: string) => {
    setSearch(value)
    setHiddenMatches(new Set())
  }, [])
  const [collapsed, setCollapsed] = useState(() => new Set<string | null>())
  const [expanded, setExpanded] = useState(() => new Set<string>())
  const list = useRef<HTMLElement>(null)
  const setGroupOpen = useCallback((id: string | null, open: boolean) => {
    setCollapsed((prev) => setMember(prev, id, !open))
  }, [])
  const setTaskOpen = useCallback((id: string, open: boolean) => {
    setExpanded((prev) => setMember(prev, id, open))
  }, [])

  const toast = useToast()
  const handleTaskMoved = useCallback(
    (moved: Task) => {
      upsertTask(moved)
      setGroupOpen(moved.project_id, true)
      setQuery('')
      const project = projects.find(({ id }) => id === moved.project_id)
      toast.success(`已将「${moved.name}」移至「${groupName(project ?? null)}」`)
    },
    [upsertTask, setGroupOpen, setQuery, projects, toast]
  )
  const drag = useTaskDrag(allTasks, projects, handleTaskMoved, (error) =>
    toast.error(formatErrorMessage(error))
  )
  const showDropTargets = Boolean(drag.draggingId && query.trim())
  const groups = useMemo(
    () => buildTaskGroups(projects, allTasks, allNodes, presets, query, showDropTargets),
    [projects, allTasks, allNodes, presets, query, showDropTargets]
  )

  const hasTeam = nodes.length > 1
  useEffect(() => {
    setGroupOpen(selectedProjectId, true)
    if (selectedTaskId && hasTeam) setTaskOpen(selectedTaskId, true)
  }, [selectedProjectId, selectedTaskId, hasTeam, setGroupOpen, setTaskOpen])

  useEffect(() => {
    const clearSearch = () => setQuery('')
    const reveal = (event: Event) => {
      const { taskId } = (event as CustomEvent<RevealNodeDetail>).detail
      const task = allTasks.find((item) => item.id === taskId)
      if (task) {
        setGroupOpen(task.project_id, true)
        setTaskOpen(task.id, true)
      }
    }
    window.addEventListener(SIDEBAR_CLEAR_FILTER_EVENT, clearSearch)
    window.addEventListener(REVEAL_NODE_EVENT, reveal)
    return () => {
      window.removeEventListener(SIDEBAR_CLEAR_FILTER_EVENT, clearSearch)
      window.removeEventListener(REVEAL_NODE_EVENT, reveal)
    }
  }, [allTasks, setGroupOpen, setTaskOpen, setQuery])

  useEffect(() => {
    if (!selectedTaskId || query) return
    const frame = requestAnimationFrame(() => {
      const group = list.current?.querySelector(
        `[data-project-id="${CSS.escape(selectedProjectId ?? '')}"]`
      )
      const agent =
        selectedNodeId && group?.querySelector(`[data-node-id="${CSS.escape(selectedNodeId)}"]`)
      const target = agent || group?.querySelector(`[data-task-id="${CSS.escape(selectedTaskId)}"]`)
      target?.scrollIntoView({ block: 'nearest' })
    })
    return () => cancelAnimationFrame(frame)
  }, [selectedTaskId, selectedProjectId, selectedNodeId, query])

  // A search opens matching branches temporarily. Folding a result shouldn't
  // overwrite the user's normal layout when they clear the query.
  const searchDisclosure = (key: string) => ({
    expanded: !hiddenMatches.has(key),
    onOpenChange: (open: boolean) => setHiddenMatches((prev) => setMember(prev, key, !open)),
  })
  const groupDisclosure = (id: string | null) =>
    query.trim()
      ? searchDisclosure(`project:${id ?? ''}`)
      : { expanded: !collapsed.has(id), onOpenChange: (value: boolean) => setGroupOpen(id, value) }
  const taskDisclosure = ({ task, nodes, agentQuery }: SidebarTask) =>
    agentQuery
      ? searchDisclosure(`task:${task.id}`)
      : {
          expanded: nodes.length > 0 && expanded.has(task.id),
          onOpenChange: (value: boolean) => setTaskOpen(task.id, value),
        }

  return { list, groups, drag, query, setQuery, groupDisclosure, taskDisclosure, handleTaskMoved }
}

export type WorkspaceTree = ReturnType<typeof useWorkspaceTree>
