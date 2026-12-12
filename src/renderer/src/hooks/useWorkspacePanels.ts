import { useCallback, useEffect, useMemo, useState } from 'react'
import type { useToast } from '@/ui'
import {
  parseReportsPanelOpen,
  parseReportsPanelWidth,
  REPORTS_PANEL_DEFAULT_WIDTH,
  REPORTS_PANEL_MAX_WIDTH,
  REPORTS_PANEL_MIN_WIDTH,
  REPORTS_PANEL_OPEN_STORAGE_KEY,
  REPORTS_PANEL_WIDTH_STORAGE_KEY,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
} from '../reports-types.ts'
import { usePanelWidth } from './usePanelWidth.ts'

const SIDEBAR_STORAGE_KEY = 'agent-studio-sidebar-width'
const SIDEBAR_DEFAULT_WIDTH = 276

const readStoredReportsPanelOpen = () => {
  try {
    return parseReportsPanelOpen(window.localStorage.getItem(REPORTS_PANEL_OPEN_STORAGE_KEY))
  } catch {
    return true
  }
}

const useReportsPanelOpen = () => {
  const [reportsPanelOpen, setReportsPanelOpen] = useState(readStoredReportsPanelOpen)
  useEffect(() => {
    try {
      window.localStorage.setItem(REPORTS_PANEL_OPEN_STORAGE_KEY, reportsPanelOpen ? '1' : '0')
    } catch {
      // Storage may be unavailable in restricted contexts.
    }
  }, [reportsPanelOpen])
  const toggleReportsPanel = useCallback(() => setReportsPanelOpen((open) => !open), [])
  const collapseReportsPanel = useCallback(() => setReportsPanelOpen(false), [])
  return { reportsPanelOpen, setReportsPanelOpen, toggleReportsPanel, collapseReportsPanel }
}

export const useWorkspacePanels = (toast: ReturnType<typeof useToast>) => {
  const sidebar = usePanelWidth({
    storageKey: SIDEBAR_STORAGE_KEY,
    defaultWidth: SIDEBAR_DEFAULT_WIDTH,
    min: SIDEBAR_MIN_WIDTH,
    max: SIDEBAR_MAX_WIDTH,
    side: 'right',
  })
  const reportsPanel = usePanelWidth({
    storageKey: REPORTS_PANEL_WIDTH_STORAGE_KEY,
    defaultWidth: REPORTS_PANEL_DEFAULT_WIDTH,
    min: REPORTS_PANEL_MIN_WIDTH,
    max: REPORTS_PANEL_MAX_WIDTH,
    side: 'left',
    parse: parseReportsPanelWidth,
  })
  const { reportsPanelOpen, setReportsPanelOpen, toggleReportsPanel, collapseReportsPanel } =
    useReportsPanelOpen()
  const { resetWidth: resetSidebarWidth } = sidebar
  const { resetWidth: resetReportsPanelWidth } = reportsPanel

  const resetLayout = useCallback(() => {
    resetSidebarWidth()
    resetReportsPanelWidth()
    toast.success('已恢复默认面板宽度')
  }, [resetSidebarWidth, resetReportsPanelWidth, toast])

  return useMemo(
    () => ({
      sidebar,
      reportsPanel,
      reportsPanelOpen,
      setReportsPanelOpen,
      toggleReportsPanel,
      collapseReportsPanel,
      resetLayout,
    }),
    [
      sidebar,
      reportsPanel,
      reportsPanelOpen,
      setReportsPanelOpen,
      toggleReportsPanel,
      collapseReportsPanel,
      resetLayout,
    ]
  )
}
