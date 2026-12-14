import { useCallback, useEffect, useMemo } from 'react'
import { classifyExternalUrl } from '../../../shared/ipc.ts'
import type { UserReport } from '../../../shared/types.ts'
import { api } from '../api.ts'
import { countUnreadReports, type ReportsScope } from '../reports-types.ts'

export interface UseReportsSyncOptions {
  taskId: string | null
  scope: ReportsScope
  projectTaskIds: readonly string[]
  panelOpen: boolean
  reportsByTask: Readonly<Record<string, UserReport[]>>
  reportsLastReadByTask: Readonly<Record<string, number | null>>
  refreshReports: (taskId: string) => Promise<void>
  markReportsRead: (taskId: string) => Promise<void>
}

export const useReportsSync = ({
  taskId,
  scope,
  projectTaskIds,
  panelOpen,
  reportsByTask,
  reportsLastReadByTask,
  refreshReports,
  markReportsRead,
}: UseReportsSyncOptions) => {
  const targetTaskIds = useMemo(() => {
    if (scope === 'project') return projectTaskIds
    return taskId ? [taskId] : []
  }, [scope, projectTaskIds, taskId])

  const unreadCount = useMemo(() => {
    let total = 0
    for (const id of targetTaskIds) {
      total += countUnreadReports(reportsByTask[id] ?? [], reportsLastReadByTask[id])
    }
    return total
  }, [targetTaskIds, reportsByTask, reportsLastReadByTask])

  const refreshTargetReports = useCallback(() => {
    for (const id of targetTaskIds) void refreshReports(id)
  }, [targetTaskIds, refreshReports])

  const markTargetReportsRead = useCallback(() => {
    if (!panelOpen) return
    for (const id of targetTaskIds) {
      if (countUnreadReports(reportsByTask[id] ?? [], reportsLastReadByTask[id]) === 0) continue
      void markReportsRead(id)
    }
  }, [panelOpen, targetTaskIds, reportsByTask, reportsLastReadByTask, markReportsRead])

  useEffect(() => {
    if (!panelOpen || targetTaskIds.length === 0) return
    refreshTargetReports()
  }, [panelOpen, refreshTargetReports, targetTaskIds])

  useEffect(() => {
    if (!panelOpen || targetTaskIds.length === 0) return
    if (document.visibilityState === 'visible' && document.hasFocus()) {
      markTargetReportsRead()
    }
  }, [panelOpen, targetTaskIds, markTargetReportsRead])

  useEffect(() => {
    if (targetTaskIds.length === 0) return
    const onWindowFocus = () => {
      if (document.visibilityState !== 'visible') return
      refreshTargetReports()
      if (panelOpen && document.hasFocus()) markTargetReportsRead()
    }
    window.addEventListener('focus', onWindowFocus)
    document.addEventListener('visibilitychange', onWindowFocus)
    return () => {
      window.removeEventListener('focus', onWindowFocus)
      document.removeEventListener('visibilitychange', onWindowFocus)
    }
  }, [targetTaskIds, panelOpen, refreshTargetReports, markTargetReportsRead])

  const openReportLink = useCallback((url: string) => {
    if (!classifyExternalUrl(url)) return
    void api.openExternal(url).catch(() => undefined)
  }, [])

  return { unreadCount, openReportLink }
}
