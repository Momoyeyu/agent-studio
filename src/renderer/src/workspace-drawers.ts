const DIFF_DOCK_MAX_WIDTH = 920
const MIN_DOCKED_CONVERSATION_WIDTH = 160
const DIFF_COMPACT_WIDTH = 640

export interface DiffDrawerLayout {
  overlay: boolean
  width: number | null
  compact: boolean
}

export const resolveDiffDrawerLayout = (
  stageWidth: number | null,
  reportsDockedWidth: number,
  viewportWidth: number
): DiffDrawerLayout => {
  const preferredWidth = Math.min(DIFF_DOCK_MAX_WIDTH, Math.round(viewportWidth * 0.72))
  const overlay =
    stageWidth === null ||
    preferredWidth + MIN_DOCKED_CONVERSATION_WIDTH > stageWidth - reportsDockedWidth
  const width = overlay ? stageWidth : preferredWidth
  return { overlay, width, compact: width === null || width < DIFF_COMPACT_WIDTH }
}

export type WorkspaceDrawer = 'diff' | 'reports'

export const resolveTopWorkspaceDrawer = (
  diffOpen: boolean,
  diffOverlay: boolean,
  reportsOverlay: boolean,
  lastOpened: WorkspaceDrawer
): WorkspaceDrawer | null => {
  if (reportsOverlay && (!diffOverlay || lastOpened === 'reports')) return 'reports'
  return diffOpen ? 'diff' : null
}
