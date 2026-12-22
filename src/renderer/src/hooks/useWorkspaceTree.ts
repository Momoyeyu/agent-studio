import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { formatErrorMessage, useToast } from '@/ui'
import type { Task } from '../../../shared/types.ts'
import { api } from '../api.ts'
import { parseCollapsedIds, SIDEBAR_CLEAR_FILTER_EVENT } from '../components/org-tree-filter.ts'
import {
  buildTaskGroups,
  buildTaskNavigation,
  groupName,
  type SidebarTask,
  type TaskSection,
} from '../components/workspace-tree.ts'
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
  const [expanded, setExpanded] = useState(() => new Set<string>())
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
  const setTaskOpen = useCallback((id: string, open: boolean) => {
    setExpanded((prev) => setMember(prev, id, open))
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
  const taskDisclosure = ({ task, nodes, agentQuery }: SidebarTask) =>
    agentQuery
      ? searchDisclosure(`task:${task.id}`)
      : {
          expanded: nodes.length > 0 && expanded.has(task.id),
          onOpenChange: (value: boolean) => setTaskOpen(task.id, value),
        }

  return {
    query,
    setQuery,
    openTaskGroup,
    setTaskOpen,
    sectionDisclosure,
    groupDisclosure,
    taskDisclosure,
  }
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
  setSelectedTaskId,
  upsertTask,
}: StudioStore) => {
  const {
    query,
    setQuery,
    openTaskGroup,
    setTaskOpen,
    sectionDisclosure,
    groupDisclosure,
    taskDisclosure,
  } = useNavigationDisclosure()
  const list = useRef<HTMLElement>(null)
  const toast = useToast()
  const handleTaskMoved = useCallback(
    (moved: Task) => {
      upsertTask(moved)
      openTaskGroup(moved.project_id)
      setQuery('')
      const project = projects.find(({ id }) => id === moved.project_id)
      toast.success(`已将「${moved.name}」移至「${groupName(project ?? null)}」`)
    },
    [upsertTask, openTaskGroup, setQuery, projects, toast]
  )
  const drag = useTaskDrag(allTasks, projects, handleTaskMoved, (error) =>
    toast.error(formatErrorMessage(error))
  )
  const showDropTargets = Boolean(drag.draggingId && query.trim())
  const groups = useMemo(
    () => buildTaskGroups(projects, allTasks, allNodes, presets, query, showDropTargets),
    [projects, allTasks, allNodes, presets, query, showDropTargets]
  )

  const navigation = useMemo(() => buildTaskNavigation(groups), [groups])
  const agentItem = useMemo(() => {
    const task = allTasks.find((item) => item.id === selectedTaskId)
    if (!task) return null
    const matchingTask = groups
      .find((group) => (group.project?.id ?? null) === task.project_id)
      ?.tasks.find((item) => item.task.id === task.id)
    return { task, nodes, agentQuery: matchingTask?.agentQuery ?? '' }
  }, [allTasks, selectedTaskId, groups, nodes])
  const setTaskPinned = async (taskId: string, pinned: boolean) => {
    try {
      await api.setTaskPinned({ id: taskId, pinned })
    } catch (error) {
      toast.error(formatErrorMessage(error))
    }
  }

  const hasTeam = nodes.length > 1
  useEffect(() => {
    if (selectedTaskId && hasTeam) setTaskOpen(selectedTaskId, true)
  }, [selectedTaskId, hasTeam, setTaskOpen])

  useEffect(() => {
    const clearSearch = () => setQuery('')
    const reveal = (event: Event) => {
      const { taskId } = (event as CustomEvent<RevealNodeDetail>).detail
      const task = allTasks.find((item) => item.id === taskId)
      if (task) {
        openTaskGroup(task.project_id)
        setTaskOpen(task.id, true)
      }
    }
    window.addEventListener(SIDEBAR_CLEAR_FILTER_EVENT, clearSearch)
    window.addEventListener(REVEAL_NODE_EVENT, reveal)
    return () => {
      window.removeEventListener(SIDEBAR_CLEAR_FILTER_EVENT, clearSearch)
      window.removeEventListener(REVEAL_NODE_EVENT, reveal)
    }
  }, [allTasks, openTaskGroup, setTaskOpen, setQuery])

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
    taskDisclosure,
    selectTask: setSelectedTaskId,
    setTaskPinned,
    handleTaskMoved,
  }
}

export type WorkspaceTree = ReturnType<typeof useWorkspaceTree>
