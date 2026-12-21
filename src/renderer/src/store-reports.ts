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
  mergeReportsLastReadAt,
  reuseUnchangedReports,
  sortReportsChronologically,
  type UserReport,
} from './reports-types.ts'

const EMPTY_REPORTS: UserReport[] = []
const REPORT_READ_DEBOUNCE_MS = 250

interface ReportReadRequest {
  readAt: number
  sending: boolean
}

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

const useReportReadProgress = (
  setReportsLastReadByTask: Dispatch<SetStateAction<Record<string, number | null>>>
) => {
  const reportsLocalReadFloorRef = useRef<Record<string, number>>({})
  const pendingReadsRef = useRef(new Map<string, ReportReadRequest>())
  const readTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const flushReportsRead = useCallback((retryInFlight = false) => {
    if (readTimerRef.current !== null) clearTimeout(readTimerRef.current)
    readTimerRef.current = null
    const pending = pendingReadsRef.current
    for (const [taskId, queued] of pending) {
      if (queued.sending && !retryInFlight) continue
      const request = { readAt: queued.readAt, sending: true }
      pending.set(taskId, request)
      void api.markReportsRead(taskId, request.readAt).then(
        () => {
          if (pending.get(taskId) === request) pending.delete(taskId)
        },
        () => {
          // Keep the locally seen watermark queued for the next flush or reconnect.
          request.sending = false
        }
      )
    }
  }, [])

  const markReportsRead = useCallback(
    (taskId: string, readAt: number) => {
      if (readAt <= (reportsLocalReadFloorRef.current[taskId] ?? 0)) return
      reportsLocalReadFloorRef.current[taskId] = readAt
      setReportsLastReadByTask((prev) => ({
        ...prev,
        [taskId]: Math.max(prev[taskId] ?? 0, readAt),
      }))
      pendingReadsRef.current.set(taskId, { readAt, sending: false })
      if (readTimerRef.current !== null) clearTimeout(readTimerRef.current)
      readTimerRef.current = setTimeout(flushReportsRead, REPORT_READ_DEBOUNCE_MS)
    },
    [flushReportsRead, setReportsLastReadByTask]
  )

  const forgetReportRead = useCallback((taskId: string) => {
    pendingReadsRef.current.delete(taskId)
    delete reportsLocalReadFloorRef.current[taskId]
  }, [])

  const mergeReportRead = useCallback(
    (taskId: string, remoteReadAt: number | null) =>
      mergeReportsLastReadAt(remoteReadAt, reportsLocalReadFloorRef.current[taskId]),
    []
  )

  return { markReportsRead, flushReportsRead, forgetReportRead, mergeReportRead }
}

export const useReportsStore = (selectedTaskId: string | null) => {
  const [reportsByTask, setReportsByTask] = useState<Record<string, UserReport[]>>({})
  const [reportsLastReadByTask, setReportsLastReadByTask] = useState<Record<string, number | null>>(
    {}
  )
  const [reportsLoadingByTask, setReportsLoadingByTask] = useState<Record<string, boolean>>({})
  const reportsByTaskRef = useRef<Record<string, UserReport[]>>({})
  const reportsRequestsRef = useRef(new Map<string, { loading: boolean }>())
  const { markReportsRead, flushReportsRead, forgetReportRead, mergeReportRead } =
    useReportReadProgress(setReportsLastReadByTask)

  const pruneReportsForTasks = useCallback(
    (removedTaskIds: Set<string>) => {
      if (removedTaskIds.size === 0) return
      pruneTaskSidebarStorage(removedTaskIds)
      const nextReports = omitTaskEntries(reportsByTaskRef.current, removedTaskIds)
      for (const taskId of removedTaskIds) {
        reportsRequestsRef.current.delete(taskId)
        forgetReportRead(taskId)
      }
      reportsByTaskRef.current = nextReports
      setReportsByTask(nextReports)
      setReportsLastReadByTask((prev) => omitTaskEntries(prev, removedTaskIds))
      setReportsLoadingByTask((prev) => omitTaskEntries(prev, removedTaskIds))
    },
    [forgetReportRead]
  )

  const refreshReports = useCallback(
    async (taskId: string, ifMissing = false) => {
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
        const lastReadAt = mergeReportRead(taskId, result?.lastReadAt ?? null)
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
    },
    [mergeReportRead]
  )

  // After a Tauri WS reconnect: drop cached reports for tasks deleted during the gap and re-pull
  // reports for cached/selected tasks whose `reports` events may have been missed.
  const syncReportsAfterReconnect = useCallback(
    (validTaskIds: ReadonlySet<string>, selectedTaskId: string | null) => {
      const requested = [...reportsRequestsRef.current.keys()]
      const removed = requested.filter((taskId) => !validTaskIds.has(taskId))
      if (removed.length > 0) pruneReportsForTasks(new Set(removed))
      const toRefresh = new Set(requested.filter((taskId) => validTaskIds.has(taskId)))
      if (selectedTaskId && validTaskIds.has(selectedTaskId)) toRefresh.add(selectedTaskId)
      flushReportsRead(true)
      for (const taskId of toRefresh) void refreshReports(taskId)
    },
    [flushReportsRead, pruneReportsForTasks, refreshReports]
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
    flushReportsRead,
    deleteReport,
  }
}
