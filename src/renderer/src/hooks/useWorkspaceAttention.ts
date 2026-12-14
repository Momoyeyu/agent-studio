import { useEffect, useMemo, useRef } from 'react'
import type { StudioStore } from '../store.ts'
import { buildProjectAttentionMap, buildTaskAttentionMap } from '../workspace-badges.ts'

export const useWorkspaceAttention = (store: StudioStore) => {
  const {
    ready,
    allTasks,
    allNodes,
    projects,
    interactionsByNode,
    reportsByTask,
    reportsLastReadByTask,
    refreshReports,
  } = store
  const hydratedRef = useRef<Set<string>>(new Set())

  // Hydrate each task's report cache once; subsequent updates arrive via `reports` events.
  useEffect(() => {
    if (!ready) return
    for (const task of allTasks) {
      if (hydratedRef.current.has(task.id)) continue
      hydratedRef.current.add(task.id)
      void refreshReports(task.id)
    }
  }, [ready, allTasks, refreshReports])

  const unreadByTask = useMemo(() => {
    const counts: Record<string, number> = {}
    for (const task of allTasks) {
      const items = reportsByTask[task.id]
      if (!items || items.length === 0) continue
      const threshold = reportsLastReadByTask[task.id] ?? 0
      let unread = 0
      for (const item of items) {
        if (item.created_at > threshold) unread += 1
      }
      if (unread > 0) counts[task.id] = unread
    }
    return counts
  }, [allTasks, reportsByTask, reportsLastReadByTask])

  const attentionByTask = useMemo(
    () => buildTaskAttentionMap(allTasks, allNodes, interactionsByNode, unreadByTask),
    [allTasks, allNodes, interactionsByNode, unreadByTask]
  )
  const attentionByProject = useMemo(
    () => buildProjectAttentionMap(projects, allTasks, attentionByTask),
    [projects, allTasks, attentionByTask]
  )

  return { attentionByTask, attentionByProject, unreadByTask }
}
