import { useEffect, useMemo } from 'react'
import type { StudioStore } from '../store.ts'
import { buildProjectAttentionMap, buildTaskAttentionMap } from '../workspace-badges.ts'

export const useWorkspaceAttention = (store: StudioStore) => {
  const {
    ready,
    activeTasks,
    allNodes,
    projects,
    interactionsByNode,
    reportsByTask,
    reportsLastReadByTask,
    refreshReports,
  } = store
  useEffect(() => {
    if (!ready) return
    for (const task of activeTasks) void refreshReports(task.id, true)
  }, [ready, activeTasks, refreshReports])

  const unreadByTask = useMemo(() => {
    const counts: Record<string, number> = {}
    for (const task of activeTasks) {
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
  }, [activeTasks, reportsByTask, reportsLastReadByTask])

  const attentionByTask = useMemo(
    () => buildTaskAttentionMap(activeTasks, allNodes, interactionsByNode, unreadByTask),
    [activeTasks, allNodes, interactionsByNode, unreadByTask]
  )
  const attentionByProject = useMemo(
    () => buildProjectAttentionMap(projects, activeTasks, attentionByTask),
    [projects, activeTasks, attentionByTask]
  )

  return { attentionByTask, attentionByProject, unreadByTask }
}
