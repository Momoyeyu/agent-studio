import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { formatErrorMessage, useToast } from '@/ui'
import type { Task } from '../../../shared/types.ts'
import { parseCollapsedIds, SIDEBAR_CLEAR_FILTER_EVENT } from '../components/org-tree-filter.ts'
import {
  buildTaskGroups,
  buildTaskNavigation,
  groupName,
  type TaskSection,
} from '../components/workspace-tree.ts'
import type { StudioStore } from '../store.ts'
import { useTaskDrag } from './useTaskDrag.ts'

const setMember = <T>(items: Set<T>, id: T, present: boolean) => {
  if (items.has(id) === present) return items
  const next = new Set(items)
  if (present) next.add(id)
  else next.delete(id)
  return next
}

const DISCLOSURE_KEY = 'agent-studio-task-navigation-collapsed'

const readCollapsed = () => {
  try {
    return parseCollapsedIds(window.localStorage.getItem(DISCLOSURE_KEY))
  } catch {
    return new Set<string>()
  }
}

const sectionKey = (section: TaskSection) => `section:${section}`
const groupKey = (id: string | null) => (id === null ? sectionKey('standalone') : `project:${id}`)

const useNavigationDisclosure = () => {
  const [query, setSearch] = useState('')
  const [hiddenMatches, setHiddenMatches] = useState(() => new Set<string>())
  const setQuery = useCallback((value: string) => {
    setSearch(value)
    setHiddenMatches(new Set())
  }, [])
  const [collapsed, setCollapsed] = useState(readCollapsed)
  useEffect(() => {
    try {
      window.localStorage.setItem(DISCLOSURE_KEY, JSON.stringify([...collapsed]))
    } catch {
      // Storage may be unavailable in restricted contexts.
    }
  }, [collapsed])
  const openTaskGroup = useCallback((id: string | null) => {
    setCollapsed((prev) => {
      const groups = setMember(prev, groupKey(id), false)
      return id === null ? groups : setMember(groups, sectionKey('projects'), false)
    })
  }, [])
  // A search opens matching branches temporarily. Folding a result shouldn't
  // overwrite the user's normal layout when they clear the query.
  const searchDisclosure = (key: string) => ({
    expanded: !hiddenMatches.has(key),
    onOpenChange: (open: boolean) => setHiddenMatches((prev) => setMember(prev, key, !open)),
  })
  const disclosure = (key: string) =>
    query.trim()
      ? searchDisclosure(key)
      : {
          expanded: !collapsed.has(key),
          onOpenChange: (open: boolean) => setCollapsed((prev) => setMember(prev, key, !open)),
        }
  const groupDisclosure = (id: string | null) => disclosure(groupKey(id))
  const sectionDisclosure = (section: TaskSection) => disclosure(sectionKey(section))
  return {
    query,
    setQuery,
    openTaskGroup,
    sectionDisclosure,
    groupDisclosure,
  }
}

export const useWorkspaceTree = (
  {
    projects,
    activeTasks,
    allNodes,
    nodes,
    presets,
    selectedTaskId,
    selectedProjectId,
    setSelectedTaskId,
    updateTask,
  }: StudioStore,
  setTaskPinned: (taskId: string, pinned: boolean) => void
) => {
  const { query, setQuery, openTaskGroup, sectionDisclosure, groupDisclosure } =
    useNavigationDisclosure()
  const list = useRef<HTMLElement>(null)
  const sidebarSelection = useRef<string | null>(null)
  const selectTask = (taskId: string) => {
    if (taskId !== selectedTaskId) sidebarSelection.current = taskId
    setSelectedTaskId(taskId)
  }
  const toast = useToast()
  const handleTaskMoved = useCallback(
    (moved: Task) => {
      updateTask(moved)
      openTaskGroup(moved.project_id)
      setQuery('')
      const project = projects.find(({ id }) => id === moved.project_id)
      toast.success(`已将「${moved.name}」移至「${groupName(project ?? null)}」`)
    },
    [updateTask, openTaskGroup, setQuery, projects, toast]
  )
  const drag = useTaskDrag(activeTasks, projects, handleTaskMoved, (error) =>
    toast.error(formatErrorMessage(error))
  )
  const showDropTargets = Boolean(drag.draggingId && query.trim())
  const groups = useMemo(
    () => buildTaskGroups(projects, activeTasks, allNodes, presets, query, showDropTargets),
    [projects, activeTasks, allNodes, presets, query, showDropTargets]
  )

  const navigation = useMemo(() => buildTaskNavigation(groups), [groups])
  const agentItem = useMemo(() => {
    const task = activeTasks.find((item) => item.id === selectedTaskId)
    if (!task) return null
    const matchingTask = groups
      .find((group) => (group.project?.id ?? null) === task.project_id)
      ?.tasks.find((item) => item.task.id === task.id)
    return { task, nodes, agentQuery: matchingTask?.agentQuery ?? '' }
  }, [activeTasks, selectedTaskId, groups, nodes])
  useEffect(() => {
    const clearSearch = () => setQuery('')
    window.addEventListener(SIDEBAR_CLEAR_FILTER_EVENT, clearSearch)
    return () => window.removeEventListener(SIDEBAR_CLEAR_FILTER_EVENT, clearSearch)
  }, [setQuery])

  useEffect(() => {
    const selectedFromSidebar = sidebarSelection.current === selectedTaskId
    sidebarSelection.current = null
    if (!selectedTaskId || query || selectedFromSidebar) return
    const frame = requestAnimationFrame(() => {
      const selector = `[data-task-id="${CSS.escape(selectedTaskId)}"]`
      const group = list.current?.querySelector(
        `[data-project-id="${CSS.escape(selectedProjectId ?? '')}"]`
      )
      const target = group?.querySelector(selector) ?? list.current?.querySelector(selector)
      target?.scrollIntoView({ block: 'nearest' })
    })
    return () => cancelAnimationFrame(frame)
  }, [selectedTaskId, selectedProjectId, query])

  return {
    list,
    groups,
    navigation,
    agentItem,
    drag,
    query,
    setQuery,
    groupDisclosure,
    sectionDisclosure,
    selectTask,
    setTaskPinned,
    handleTaskMoved,
  }
}

export type WorkspaceTree = ReturnType<typeof useWorkspaceTree>
