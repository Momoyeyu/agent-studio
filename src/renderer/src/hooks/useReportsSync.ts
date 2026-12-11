import { useCallback, useEffect, useMemo } from 'react'
import { classifyExternalUrl } from '../../../shared/ipc.ts'
import type { UserReport } from '../../../shared/types.ts'
import { api } from '../api.ts'
import { countUnreadReports } from '../reports-types.ts'

export interface UseReportsSyncOptions {
  taskId: string | null
  panelOpen: boolean
  reports: UserReport[]
  reportsLastReadAt: number | null
  refreshReports: (taskId: string) => Promise<void>
  markReportsRead: (taskId: string) => Promise<void>
}

export const useReportsSync = ({
  taskId,
  panelOpen,
  reports,
  reportsLastReadAt,
  refreshReports,
  markReportsRead,
}: UseReportsSyncOptions) => {
  const unreadCount = useMemo(
    () => countUnreadReports(reports, reportsLastReadAt),
    [reports, reportsLastReadAt]
  )

  const markCurrentReportsRead = useCallback(() => {
    if (!panelOpen || !taskId) return
    if (countUnreadReports(reports, reportsLastReadAt) === 0) return
    void markReportsRead(taskId)
  }, [panelOpen, taskId, reports, reportsLastReadAt, markReportsRead])

  useEffect(() => {
    if (!panelOpen || !taskId) return
    void refreshReports(taskId)
  }, [panelOpen, taskId, refreshReports])

  useEffect(() => {
    if (!panelOpen || !taskId) return
    if (document.visibilityState === 'visible' && document.hasFocus()) {
      markCurrentReportsRead()
    }
  }, [panelOpen, taskId, markCurrentReportsRead])

  useEffect(() => {
    if (!taskId) return
    const onWindowFocus = () => {
      if (document.visibilityState !== 'visible') return
      void refreshReports(taskId)
      if (panelOpen && document.hasFocus()) markCurrentReportsRead()
    }
    window.addEventListener('focus', onWindowFocus)
    document.addEventListener('visibilitychange', onWindowFocus)
    return () => {
      window.removeEventListener('focus', onWindowFocus)
      document.removeEventListener('visibilitychange', onWindowFocus)
    }
  }, [taskId, panelOpen, refreshReports, markCurrentReportsRead])

  const openReportLink = useCallback((url: string) => {
    if (!classifyExternalUrl(url)) return
    void api.openExternal(url).catch(() => undefined)
  }, [])

  return { unreadCount, openReportLink }
}
