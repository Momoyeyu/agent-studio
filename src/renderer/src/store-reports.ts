import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useRef,
  useState,
} from 'react'
import { api } from './api.ts'
import { pruneTaskSidebarStorage } from './components/org-tree-filter.ts'
import {
  computeMarkReportsReadTimestamp,
  mergeReportsLastReadAt,
  reuseUnchangedReports,
  sortReportsChronologically,
  type UserReport,
} from './reports-types.ts'

const EMPTY_REPORTS: UserReport[] = []

const omitTaskEntries = <T>(record: Record<string, T>, removedTaskIds: Iterable<string>) => {
  const next = { ...record }
  for (const taskId of removedTaskIds) delete next[taskId]
  return next
}

const removeReportById = (reportsByTask: Record<string, UserReport[]>, reportId: string) => {
  let changed = false
  const next: Record<string, UserReport[]> = {}
  for (const [taskId, items] of Object.entries(reportsByTask)) {
    if (items.some((item) => item.id === reportId)) {
      next[taskId] = items.filter((item) => item.id !== reportId)
      changed = true
    } else {
      next[taskId] = items
    }
  }
  return changed ? next : null
}

const markTaskReportsRead = async (
  taskId: string,
  reportsByTaskRef: RefObject<Record<string, UserReport[]>>,
  reportsLocalReadFloorRef: RefObject<Record<string, number>>,
  setReportsLastReadByTask: Dispatch<SetStateAction<Record<string, number | null>>>
) => {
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
}

const deleteTaskReport = async (
  reportId: string,
  reportsByTaskRef: RefObject<Record<string, UserReport[]>>,
  setReportsByTask: Dispatch<SetStateAction<Record<string, UserReport[]>>>
) => {
  await api.deleteReport(reportId)
  const next = removeReportById(reportsByTaskRef.current, reportId)
  if (next) {
    reportsByTaskRef.current = next
    setReportsByTask(next)
  }
}

export const useReportsStore = (selectedTaskId: string | null) => {
  const [reportsByTask, setReportsByTask] = useState<Record<string, UserReport[]>>({})
  const [reportsLastReadByTask, setReportsLastReadByTask] = useState<Record<string, number | null>>(
    {}
  )
  const [reportsLoadingByTask, setReportsLoadingByTask] = useState<Record<string, boolean>>({})
  const reportsByTaskRef = useRef<Record<string, UserReport[]>>({})
  const reportsRequestsRef = useRef(new Map<string, { loading: boolean }>())
  const reportsLocalReadFloorRef = useRef<Record<string, number>>({})

  const pruneReportsForTasks = useCallback((removedTaskIds: Set<string>) => {
    if (removedTaskIds.size === 0) return
    pruneTaskSidebarStorage(removedTaskIds)
    const nextReports = omitTaskEntries(reportsByTaskRef.current, removedTaskIds)
    for (const taskId of removedTaskIds) {
      reportsRequestsRef.current.delete(taskId)
      delete reportsLocalReadFloorRef.current[taskId]
    }
    reportsByTaskRef.current = nextReports
    setReportsByTask(nextReports)
    setReportsLastReadByTask((prev) => omitTaskEntries(prev, removedTaskIds))
    setReportsLoadingByTask((prev) => omitTaskEntries(prev, removedTaskIds))
  }, [])

  const refreshReports = useCallback(async (taskId: string, ifMissing = false) => {
    if (!taskId || !api.listReports) return
    const requests = reportsRequestsRef.current
    if (ifMissing && (reportsByTaskRef.current[taskId] || requests.get(taskId)?.loading)) return
    const request = { loading: true }
    requests.set(taskId, request)
    setReportsLoadingByTask((prev) => (prev[taskId] ? prev : { ...prev, [taskId]: true }))
    try {
      const result = await api.listReports(taskId)
      if (requests.get(taskId) !== request) return
      const items = sortReportsChronologically(Array.isArray(result?.items) ? result.items : [])
      const previous = reportsByTaskRef.current[taskId] ?? EMPTY_REPORTS
      const nextItems = reuseUnchangedReports(previous, items)
      if (nextItems !== reportsByTaskRef.current[taskId]) {
        reportsByTaskRef.current = { ...reportsByTaskRef.current, [taskId]: nextItems }
        setReportsByTask(reportsByTaskRef.current)
      }
      const lastReadAt = mergeReportsLastReadAt(
        result?.lastReadAt,
        reportsLocalReadFloorRef.current[taskId] ?? 0
      )
      setReportsLastReadByTask((prev) =>
        prev[taskId] === lastReadAt ? prev : { ...prev, [taskId]: lastReadAt }
      )
    } catch {
      // Non-fatal: reports may be unavailable before the kernel handler is ready.
    } finally {
      if (requests.get(taskId) === request) {
        request.loading = false
        setReportsLoadingByTask((prev) => omitTaskEntries(prev, [taskId]))
      }
    }
  }, [])

  // After a Tauri WS reconnect: drop cached reports for tasks deleted during the gap and re-pull
  // reports for cached/selected tasks whose `reports` events may have been missed.
  const syncReportsAfterReconnect = useCallback(
    (validTaskIds: ReadonlySet<string>, selectedTaskId: string | null) => {
      const requested = [...reportsRequestsRef.current.keys()]
      const removed = requested.filter((taskId) => !validTaskIds.has(taskId))
      if (removed.length > 0) pruneReportsForTasks(new Set(removed))
      const toRefresh = new Set(requested.filter((taskId) => validTaskIds.has(taskId)))
      if (selectedTaskId && validTaskIds.has(selectedTaskId)) toRefresh.add(selectedTaskId)
      for (const taskId of toRefresh) void refreshReports(taskId)
    },
    [pruneReportsForTasks, refreshReports]
  )

  const markReportsRead = useCallback(
    (taskId: string) =>
      markTaskReportsRead(
        taskId,
        reportsByTaskRef,
        reportsLocalReadFloorRef,
        setReportsLastReadByTask
      ),
    []
  )

  const deleteReport = useCallback(
    (reportId: string) => deleteTaskReport(reportId, reportsByTaskRef, setReportsByTask),
    []
  )

  return {
    reports: selectedTaskId ? (reportsByTask[selectedTaskId] ?? EMPTY_REPORTS) : EMPTY_REPORTS,
    reportsLastReadAt: selectedTaskId ? (reportsLastReadByTask[selectedTaskId] ?? null) : null,
    reportsLoading: selectedTaskId ? Boolean(reportsLoadingByTask[selectedTaskId]) : false,
    reportsByTask,
    reportsLastReadByTask,
    reportsLoadingByTask,
    refreshReports,
    pruneReportsForTasks,
    syncReportsAfterReconnect,
    markReportsRead,
    deleteReport,
  }
}
