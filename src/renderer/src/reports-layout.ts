import { REPORTS_PANEL_MAX_WIDTH, REPORTS_PANEL_MIN_WIDTH } from './reports-types.ts'

export const REPORTS_OVERLAY_THRESHOLD = 480
export const REPORTS_OVERLAY_DOCK_SNAP = 400
export const REPORTS_OVERLAY_DEFAULT_WIDTH = 880
export const REPORTS_OVERLAY_MAX_WIDTH = 2400
export const REPORTS_OVERLAY_READING_COLUMN = 880
const MIN_CONVERSATION_WIDTH_WITH_REPORTS = 220

export type ReportsPanelMode = 'docked' | 'overlay'

export const getReportsWidthLimits = (stageWidth: number | null, mode: ReportsPanelMode) => {
  const stage = Math.max(0, Math.floor(stageWidth ?? REPORTS_OVERLAY_MAX_WIDTH))
  const max =
    mode === 'overlay'
      ? stage
      : Math.min(Math.max(0, stage - MIN_CONVERSATION_WIDTH_WITH_REPORTS), REPORTS_PANEL_MAX_WIDTH)
  return { min: Math.min(REPORTS_PANEL_MIN_WIDTH, max), max }
}

export const clampReportsOverlayWidth = (
  value: number,
  max = REPORTS_OVERLAY_MAX_WIDTH
): number => {
  const width = Number.isFinite(value) ? Math.round(value) : REPORTS_OVERLAY_DEFAULT_WIDTH
  return Math.min(max, Math.max(REPORTS_PANEL_MIN_WIDTH, width))
}

// In overlay mode the drawer is absolutely positioned above the stage. Keeping an in-flow
// spacer equal to the docked width preserves the terminal's exact DOM width so xterm's
// ResizeObserver never fires fit() / terminalResize when toggling or resizing the overlay.
export const getReportsStageSpacerWidth = (
  open: boolean,
  mode: ReportsPanelMode,
  dockedWidth: number
): number => (open && mode === 'overlay' ? dockedWidth : 0)

export const getStageWidth = ({
  workspaceWidth,
  sidebarWidth,
  reportsOpen,
  reportsMode,
  dockedWidth,
}: {
  workspaceWidth: number
  sidebarWidth: number
  reportsOpen: boolean
  reportsMode: ReportsPanelMode
  dockedWidth: number
}): number =>
  Math.max(
    0,
    workspaceWidth -
      sidebarWidth -
      (reportsOpen && reportsMode === 'docked'
        ? dockedWidth
        : getReportsStageSpacerWidth(reportsOpen, reportsMode, dockedWidth))
  )

export const resolveReportsDragWidth = (
  startMode: ReportsPanelMode,
  rawWidth: number,
  minWidth: number,
  maxOverlayWidth = REPORTS_OVERLAY_MAX_WIDTH
): { mode: ReportsPanelMode; width: number } => {
  if (startMode === 'overlay') {
    return { mode: 'overlay', width: clampReportsOverlayWidth(rawWidth, maxOverlayWidth) }
  }
  if (rawWidth > REPORTS_OVERLAY_THRESHOLD) {
    return { mode: 'overlay', width: clampReportsOverlayWidth(rawWidth, maxOverlayWidth) }
  }
  return {
    mode: 'docked',
    width: Math.min(
      maxOverlayWidth,
      REPORTS_OVERLAY_THRESHOLD,
      Math.max(minWidth, Math.round(rawWidth))
    ),
  }
}

export const shouldSnapOverlayToDocked = (overlayWidth: number): boolean =>
  overlayWidth <= REPORTS_OVERLAY_DOCK_SNAP
