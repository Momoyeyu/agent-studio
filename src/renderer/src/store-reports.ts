import { useCallback, useRef, useState } from 'react'
import { api } from './api.ts'
import {
  computeMarkReportsReadTimestamp,
  mergeReportsLastReadAt,
  sortReportsChronologically,
  type UserReport,
} from './reports-types.ts'

const EMPTY_REPORTS: UserReport[] = []

export const useReportsStore = (selectedTaskId: string | null) => {
  const [reportsByTask, setReportsByTask] = useState<Record<string, UserReport[]>>({})
  const [reportsLastReadByTask, setReportsLastReadByTask] = useState<Record<string, number | null>>(
    {}
  )
  const [reportsLoadingByTask, setReportsLoadingByTask] = useState<Record<string, boolean>>({})
  const reportsByTaskRef = useRef<Record<string, UserReport[]>>({})
  const reportsRequestSeqRef = useRef(new Map<string, number>())
  const reportsLocalReadFloorRef = useRef<Record<string, number>>({})

  const pruneReportsForTasks = useCallback((removedTaskIds: Set<string>) => {
    if (removedTaskIds.size === 0) return
    let changed = false
    const nextReports = { ...reportsByTaskRef.current }
    for (const taskId of removedTaskIds) {
      if (taskId in nextReports) {
        delete nextReports[taskId]
        delete reportsLocalReadFloorRef.current[taskId]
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

  return {
    reports: selectedTaskId ? (reportsByTask[selectedTaskId] ?? EMPTY_REPORTS) : EMPTY_REPORTS,
    reportsLastReadAt: selectedTaskId ? (reportsLastReadByTask[selectedTaskId] ?? null) : null,
    reportsLoading: selectedTaskId ? Boolean(reportsLoadingByTask[selectedTaskId]) : false,
    refreshReports,
    pruneReportsForTasks,
    markReportsRead,
    deleteReport,
  }
}
