import { useCallback, useEffect, useMemo } from 'react'
import { classifyExternalUrl } from '../../../shared/ipc.ts'
import type { UserReport } from '../../../shared/types.ts'
import { api } from '../api.ts'
import { isReadWindowActive } from '../read-state.ts'
import { countUnreadReports, type ReportsScope } from '../reports-types.ts'

export interface UseReportsSyncOptions {
  taskId: string | null
  scope: ReportsScope
  projectTaskIds: readonly string[]
  panelVisible: boolean
  reportsByTask: Readonly<Record<string, UserReport[]>>
  reportsLastReadByTask: Readonly<Record<string, number | null>>
  refreshReports: (taskId: string, ifMissing?: boolean) => Promise<void>
  markReportsRead: (taskId: string) => Promise<void>
}

export const useReportsSync = ({
  taskId,
  scope,
  projectTaskIds,
  panelVisible,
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

  const refreshTargetReports = useCallback(
    (ifMissing = false) => {
      for (const id of targetTaskIds) void refreshReports(id, ifMissing)
    },
    [targetTaskIds, refreshReports]
  )

  const markTargetReportsRead = useCallback(() => {
    if (!panelVisible || !isReadWindowActive()) return
    for (const id of targetTaskIds) {
      if (!Object.hasOwn(reportsLastReadByTask, id)) continue
      if (countUnreadReports(reportsByTask[id] ?? [], reportsLastReadByTask[id]) === 0) continue
      void markReportsRead(id)
    }
  }, [panelVisible, targetTaskIds, reportsByTask, reportsLastReadByTask, markReportsRead])

  useEffect(() => {
    if (panelVisible) refreshTargetReports(true)
  }, [panelVisible, refreshTargetReports])

  useEffect(() => {
    markTargetReportsRead()
  }, [markTargetReportsRead])

  useEffect(() => {
    if (targetTaskIds.length === 0) return
    const onWindowFocus = () => {
      if (document.visibilityState !== 'visible') return
      refreshTargetReports()
      markTargetReportsRead()
    }
    window.addEventListener('focus', onWindowFocus)
    document.addEventListener('visibilitychange', onWindowFocus)
    return () => {
      window.removeEventListener('focus', onWindowFocus)
      document.removeEventListener('visibilitychange', onWindowFocus)
    }
  }, [targetTaskIds, refreshTargetReports, markTargetReportsRead])

  const openReportLink = useCallback((url: string) => {
    if (!classifyExternalUrl(url)) return
    void api.openExternal(url).catch(() => undefined)
  }, [])

  return { unreadCount, openReportLink }
}
