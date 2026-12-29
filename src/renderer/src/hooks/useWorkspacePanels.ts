import { type PointerEvent, type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import {
  clampReportsOverlayWidth,
  getReportsWidthLimits,
  REPORTS_OVERLAY_DEFAULT_WIDTH,
} from '../reports-layout.ts'
import {
  hasWorkspaceScopeChanged,
  parseReportsPanelOpen,
  parseReportsPanelWidth,
  parseReportsScope,
  REPORTS_PANEL_DEFAULT_WIDTH,
  REPORTS_PANEL_MAX_WIDTH,
  REPORTS_PANEL_MIN_WIDTH,
  REPORTS_PANEL_OPEN_STORAGE_KEY,
  REPORTS_PANEL_OVERLAY_WIDTH_STORAGE_KEY,
  REPORTS_PANEL_WIDTH_STORAGE_KEY,
  type ReportsScope,
  reportsScopeStorageKey,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_OPEN_STORAGE_KEY,
} from '../reports-types.ts'
import { useDiffDrawerOpen } from '../store-diff.ts'
import { resolveDiffDrawerLayout } from '../workspace-drawers.ts'
import {
  AGENT_SIDEBAR_DEFAULT_WIDTH,
  AGENT_SIDEBAR_MAX_WIDTH,
  AGENT_SIDEBAR_MIN_WIDTH,
  getSidebarWidths,
} from '../workspace-sidebars.ts'
import { useElementWidth } from './useElementWidth.ts'
import { usePanelWidth } from './usePanelWidth.ts'
import { useReportsPanelResize } from './useReportsPanelResize.ts'
import { useTopWorkspaceDrawer } from './useWorkspaceDrawers.ts'

const SIDEBAR_STORAGE_KEY = 'agent-studio-sidebar-width'
const SIDEBAR_DEFAULT_WIDTH = 276
const AGENT_SIDEBAR_WIDTH_STORAGE_KEY = 'agent-studio-agent-sidebar-width'
const AGENT_SIDEBAR_OPEN_STORAGE_KEY = 'agent-studio-agent-sidebar-open'

const readStorage = (key: string): string | null => {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

const writeStorage = (key: string, value: string) => {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
}

const readReportsScope = (projectId: string | null): ReportsScope =>
  parseReportsScope(readStorage(reportsScopeStorageKey(projectId)))

const parseOverlayWidth = (raw: string | null): number => {
  if (!raw) return REPORTS_OVERLAY_DEFAULT_WIDTH
  const parsed = Number(raw)
  return clampReportsOverlayWidth(parsed, Infinity)
}

const useViewportWidth = () => {
  const [width, setWidth] = useState(() => window.innerWidth)
  useEffect(() => {
    const resize = () => setWidth(window.innerWidth)
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])
  return width
}

const useAgentSidebarState = () => {
  const sidebar = usePanelWidth({
    storageKey: AGENT_SIDEBAR_WIDTH_STORAGE_KEY,
    defaultWidth: AGENT_SIDEBAR_DEFAULT_WIDTH,
    min: AGENT_SIDEBAR_MIN_WIDTH,
    max: AGENT_SIDEBAR_MAX_WIDTH,
    side: 'right',
  })
  const [open, setOpen] = useState(() => readStorage(AGENT_SIDEBAR_OPEN_STORAGE_KEY) !== '0')
  useEffect(() => {
    writeStorage(AGENT_SIDEBAR_OPEN_STORAGE_KEY, open ? '1' : '0')
  }, [open])
  return {
    sidebar,
    open,
    expand: useCallback(() => setOpen(true), []),
    collapse: useCallback(() => setOpen(false), []),
    toggle: useCallback(() => setOpen((previous) => !previous), []),
  }
}

const useSidebarPanelState = () => {
  const sidebar = usePanelWidth({
    storageKey: SIDEBAR_STORAGE_KEY,
    defaultWidth: SIDEBAR_DEFAULT_WIDTH,
    min: SIDEBAR_MIN_WIDTH,
    max: SIDEBAR_MAX_WIDTH,
    side: 'right',
  })
  const [sidebarOpen, setSidebarOpen] = useState(() =>
    parseReportsPanelOpen(readStorage(SIDEBAR_OPEN_STORAGE_KEY))
  )
  const [sidebarSearchOpen, setSidebarSearchOpen] = useState(false)
  const sidebarSearchInputRef: RefObject<HTMLInputElement | null> = useRef<HTMLInputElement>(null)

  useEffect(() => {
    writeStorage(SIDEBAR_OPEN_STORAGE_KEY, sidebarOpen ? '1' : '0')
  }, [sidebarOpen])

  const toggleSidebar = useCallback(() => setSidebarOpen((open) => !open), [])
  const collapseSidebar = useCallback(() => setSidebarOpen(false), [])
  const openSidebarSearch = useCallback(() => {
    setSidebarOpen(true)
    setSidebarSearchOpen(true)
    requestAnimationFrame(() => {
      sidebarSearchInputRef.current?.focus()
      sidebarSearchInputRef.current?.select()
    })
  }, [])

  return {
    sidebar,
    sidebarOpen,
    setSidebarOpen,
    toggleSidebar,
    collapseSidebar,
    sidebarSearchOpen,
    setSidebarSearchOpen,
    sidebarSearchInputRef,
    openSidebarSearch,
  }
}

const visibleSidebar = (
  panel: ReturnType<typeof usePanelWidth>,
  width: number,
  min: number,
  max: number
) => ({
  ...panel,
  width,
  min,
  max,
  setWidth: (next: number) => {
    const clamped = Math.min(max, Math.max(min, next))
    if (clamped !== width) panel.setWidth(clamped)
  },
  startResize: (event: PointerEvent<HTMLDivElement>) => panel.startResize(event, width, max),
})

const useWorkspaceSidebars = (taskId: string | null) => {
  const sidebarState = useSidebarPanelState()
  const agentSidebar = useAgentSidebarState()
  const viewportWidth = useViewportWidth()
  const agentSidebarVisible = agentSidebar.open && taskId !== null
  const sidebarWidths = getSidebarWidths(
    viewportWidth,
    sidebarState.sidebarOpen ? sidebarState.sidebar.width : 0,
    agentSidebarVisible ? agentSidebar.sidebar.width : 0
  )
  const { resetWidth: resetSidebarWidth } = sidebarState.sidebar
  const { setSidebarOpen } = sidebarState
  const {
    expand: expandAgentSidebar,
    sidebar: { resetWidth: resetAgentSidebarWidth },
  } = agentSidebar
  const resetSidebars = useCallback(() => {
    resetSidebarWidth()
    setSidebarOpen(true)
    resetAgentSidebarWidth()
    expandAgentSidebar()
  }, [resetSidebarWidth, setSidebarOpen, resetAgentSidebarWidth, expandAgentSidebar])

  return {
    viewportWidth,
    resetSidebars,
    sidebar: visibleSidebar(
      sidebarState.sidebar,
      sidebarWidths.sidebarWidth,
      SIDEBAR_MIN_WIDTH,
      sidebarWidths.sidebarMaxWidth
    ),
    agentSidebar: visibleSidebar(
      agentSidebar.sidebar,
      sidebarWidths.agentSidebarWidth,
      AGENT_SIDEBAR_MIN_WIDTH,
      sidebarWidths.agentSidebarMaxWidth
    ),
    agentSidebarOpen: agentSidebar.open,
    agentSidebarVisible,
    toggleAgentSidebar: agentSidebar.toggle,
    collapseAgentSidebar: agentSidebar.collapse,
    expandAgentSidebar,
    sidebarOpen: sidebarState.sidebarOpen,
    toggleSidebar: sidebarState.toggleSidebar,
    collapseSidebar: sidebarState.collapseSidebar,
    sidebarSearchOpen: sidebarState.sidebarSearchOpen,
    setSidebarSearchOpen: sidebarState.setSidebarSearchOpen,
    sidebarSearchInputRef: sidebarState.sidebarSearchInputRef,
    openSidebarSearch: sidebarState.openSidebarSearch,
  }
}

const useReportsScopeState = (projectId: string | null) => {
  const [scopeEntry, setScopeEntry] = useState(() => ({
    projectId,
    scope: readReportsScope(projectId),
  }))
  const reportsScope =
    scopeEntry.projectId === projectId ? scopeEntry.scope : readReportsScope(projectId)
  const setReportsScope = useCallback(
    (scope: ReportsScope) => {
      setScopeEntry({ projectId, scope })
      writeStorage(reportsScopeStorageKey(projectId), scope)
    },
    [projectId]
  )
  return { reportsScope, setReportsScope }
}

const useReportsPanelState = (projectId: string | null, stageWidth: number | null) => {
  const docked = usePanelWidth({
    storageKey: REPORTS_PANEL_WIDTH_STORAGE_KEY,
    defaultWidth: REPORTS_PANEL_DEFAULT_WIDTH,
    min: REPORTS_PANEL_MIN_WIDTH,
    max: REPORTS_PANEL_MAX_WIDTH,
    side: 'left',
    parse: parseReportsPanelWidth,
  })
  const [reportsPanelOpen, setReportsPanelOpen] = useState(() =>
    parseReportsPanelOpen(readStorage(REPORTS_PANEL_OPEN_STORAGE_KEY))
  )
  // Overlay mode is session-scoped: startup always opens docked.
  const [overlayOpen, setOverlayOpen] = useState(false)
  const [overlayWidth, setOverlayWidth] = useState(() =>
    parseOverlayWidth(readStorage(REPORTS_PANEL_OVERLAY_WIDTH_STORAGE_KEY))
  )

  useEffect(() => {
    writeStorage(REPORTS_PANEL_OPEN_STORAGE_KEY, reportsPanelOpen ? '1' : '0')
  }, [reportsPanelOpen])
  useEffect(() => {
    writeStorage(REPORTS_PANEL_OVERLAY_WIDTH_STORAGE_KEY, String(overlayWidth))
  }, [overlayWidth])

  const collapseReportsPanel = useCallback(() => {
    setOverlayOpen(false)
    setReportsPanelOpen(false)
  }, [])
  const enterReportsOverlay = useCallback(() => setOverlayOpen(true), [])
  const exitReportsOverlay = useCallback(() => setOverlayOpen(false), [])
  const { setWidth: setDockedWidth, resetWidth: resetReportsPanelWidth } = docked
  const overlayLimits = getReportsWidthLimits(stageWidth, 'overlay')
  const dockedLimits = getReportsWidthLimits(stageWidth, 'docked')
  const limits = overlayOpen ? overlayLimits : dockedLimits
  const visibleDockedWidth = Math.min(docked.width, dockedLimits.max)
  const visibleOverlayWidth = clampReportsOverlayWidth(overlayWidth, overlayLimits.max)

  const resize = useReportsPanelResize({
    dockedWidth: docked.width,
    maxDockedWidth: dockedLimits.max,
    maxWidth: overlayLimits.max,
    setDockedWidth,
    overlayWidth: visibleOverlayWidth,
    setOverlayWidth,
    overlayOpen,
    setOverlayOpen,
    exitOverlay: exitReportsOverlay,
  })

  const { reportsScope, setReportsScope } = useReportsScopeState(projectId)

  const setReportsWidth = useCallback(
    (next: number) => {
      if (overlayOpen) setOverlayWidth(clampReportsOverlayWidth(next, limits.max))
      else setDockedWidth(Math.min(next, limits.max))
    },
    [limits.max, overlayOpen, setDockedWidth]
  )

  const reportsPanel = {
    width: overlayOpen ? visibleOverlayWidth : visibleDockedWidth,
    dockedWidth: visibleDockedWidth,
    ...limits,
    setWidth: setReportsWidth,
    resizing: resize.resizing,
    startResize: resize.startResize,
    resetWidth: overlayOpen ? exitReportsOverlay : resetReportsPanelWidth,
  }

  return {
    reportsPanel,
    reportsPanelOpen,
    setReportsPanelOpen,
    overlayOpen,
    enterReportsOverlay,
    exitReportsOverlay,
    collapseReportsPanel,
    reportsScope,
    setReportsScope,
    resetReportsPanelWidth,
  }
}

export const useWorkspacePanels = (
  toast: { success: (message: string) => unknown },
  projectId: string | null,
  taskId: string | null = null,
  reportsLastReadByTask: Readonly<Record<string, number | null>> = {},
  activeNodeId: string | null = null
) => {
  const { viewportWidth, resetSidebars, ...sidebars } = useWorkspaceSidebars(taskId)
  const [stage, setStage] = useState<HTMLDivElement | null>(null)
  const measuredWidth = useElementWidth(stage)
  const stageWidthRef = useRef<number | null>(null)
  if (measuredWidth && measuredWidth > 0) stageWidthRef.current = measuredWidth
  const stageWidth = stageWidthRef.current
  const reportsState = useReportsPanelState(projectId, stageWidth)
  const { collapseReportsPanel } = reportsState
  const scopeRef = useRef({ projectId, taskId })
  const scopeChanged = hasWorkspaceScopeChanged(scopeRef.current, { projectId, taskId })
  const reportsPanelOpen = reportsState.reportsPanelOpen && !scopeChanged
  const reportsOverlayOpen = reportsPanelOpen && reportsState.overlayOpen
  const diffOpen = useDiffDrawerOpen() && Boolean(activeNodeId)
  const dockedWidth = reportsState.reportsPanel.dockedWidth
  const reservedWidth = taskId && reportsPanelOpen ? dockedWidth : 0
  const diffLayout = diffOpen
    ? resolveDiffDrawerLayout(stageWidth, reservedWidth, viewportWidth)
    : null
  const [reportsRequest, requestReports] = useState(0)
  const topDrawer = useTopWorkspaceDrawer(
    diffOpen,
    diffLayout?.overlay === true,
    reportsOverlayOpen,
    reportsRequest
  )
  const reportsCovered = diffLayout?.overlay === true && topDrawer === 'diff'

  useEffect(() => {
    const next = { projectId, taskId }
    if (!hasWorkspaceScopeChanged(scopeRef.current, next)) return
    scopeRef.current = next
    collapseReportsPanel()
  }, [projectId, taskId, collapseReportsPanel])

  const { resetReportsPanelWidth, setReportsPanelOpen, enterReportsOverlay } = reportsState
  const reportsVisible = reportsPanelOpen && !reportsCovered
  const needsOverlay =
    diffOpen && resolveDiffDrawerLayout(stageWidth, dockedWidth, viewportWidth).overlay
  const toggleReportsPanel = useCallback(() => {
    // A docked panel would be hidden behind a full-width diff. Preserve the
    // unsent review and bring the requested reports to the front instead.
    if (!reportsVisible && needsOverlay) {
      enterReportsOverlay()
      requestReports((n) => n + 1)
    }
    setReportsPanelOpen(!reportsVisible)
  }, [reportsVisible, needsOverlay, enterReportsOverlay, setReportsPanelOpen])

  const resetLayout = useCallback(() => {
    resetSidebars()
    resetReportsPanelWidth()
    setReportsPanelOpen(true)
    toast.success('已恢复默认面板宽度')
  }, [resetSidebars, resetReportsPanelWidth, setReportsPanelOpen, toast])

  return {
    stageRef: setStage,
    diffLayout,
    topDrawer,
    reportsCovered,
    reportsVisible,
    ...sidebars,
    reportsPanel: reportsState.reportsPanel,
    reportsPanelOpen,
    setReportsPanelOpen: reportsState.setReportsPanelOpen,
    reportsOverlayOpen,
    enterReportsOverlay: reportsState.enterReportsOverlay,
    exitReportsOverlay: reportsState.exitReportsOverlay,
    toggleReportsPanel,
    collapseReportsPanel: reportsState.collapseReportsPanel,
    reportsScope: reportsState.reportsScope,
    setReportsScope: reportsState.setReportsScope,
    reportsLastReadByTask,
    resetLayout,
  }
}
