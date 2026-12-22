import { describe, expect, it, vi } from 'vitest'
import { createTerminalResizeSync } from '../../src/renderer/src/components/terminal-resize.ts'
import {
  clampReportsOverlayWidth,
  getReportsStageSpacerWidth,
  getReportsWidthLimits,
  getStageWidth,
  REPORTS_OVERLAY_DEFAULT_WIDTH,
  type ReportsPanelMode,
  resolveReportsDragWidth,
  shouldSnapOverlayToDocked,
} from '../../src/renderer/src/reports-layout.ts'
import {
  mergeProjectReports,
  parseReportsScope,
  REPORTS_PANEL_DEFAULT_WIDTH,
  REPORTS_PANEL_MAX_WIDTH,
  reportsScopeStorageKey,
  type UserReport,
} from '../../src/renderer/src/reports-types.ts'
import { resolveDiffDrawerLayout } from '../../src/renderer/src/workspace-drawers.ts'
import { getSidebarWidths } from '../../src/renderer/src/workspace-sidebars.ts'

const report = (id: string, taskId: string, createdAt: number): UserReport =>
  ({
    id,
    task_id: taskId,
    node_id: 'n1',
    node_name: 'Boss',
    title: id,
    body: id,
    created_at: createdAt,
  }) as UserReport

describe('reports scope and overlay layout', () => {
  it('bounds the 960px workspace overlays without changing the 360px docked slot', () => {
    const stage = 960 - 56 - 276
    const { min, max } = getReportsWidthLimits(stage, 'overlay')
    expect({ min, max }).toEqual({ min: 280, max: 628 })
    expect(clampReportsOverlayWidth(880, max)).toBe(628)
    expect(clampReportsOverlayWidth(2400, max)).toBe(628)
    expect(clampReportsOverlayWidth(880, getReportsWidthLimits(1108, 'overlay').max)).toBe(880)
    expect(resolveDiffDrawerLayout(stage, 360, 960)).toEqual({
      overlay: true,
      width: 628,
      compact: true,
    })
    expect(resolveDiffDrawerLayout(1108, 360, 1440).overlay).toBe(true)
    expect(resolveDiffDrawerLayout(1108, 0, 1440)).toEqual({
      overlay: false,
      width: 920,
      compact: false,
    })
    expect(getReportsStageSpacerWidth(true, 'overlay', 360)).toBe(360)
  })

  it('fits two independently visible sidebars, reports and terminal at 960px', () => {
    const viewport = 960
    const { sidebarWidth, agentSidebarWidth } = getSidebarWidths(viewport, 276, 248)
    expect(sidebarWidth).toBeGreaterThanOrEqual(220)
    expect(agentSidebarWidth).toBeGreaterThanOrEqual(200)
    const sidebars = sidebarWidth + agentSidebarWidth
    const stage = viewport - sidebars
    const dockedWidth = getReportsWidthLimits(stage, 'docked').max
    expect(dockedWidth).toBeGreaterThanOrEqual(280)
    expect(resolveDiffDrawerLayout(stage, dockedWidth, viewport)).toEqual({
      overlay: true,
      width: stage,
      compact: true,
    })
    const stageFor = (reportsMode: ReportsPanelMode) =>
      getStageWidth({
        workspaceWidth: viewport,
        sidebarWidth: sidebars,
        reportsOpen: true,
        reportsMode,
        dockedWidth,
      })
    expect(stageFor('docked')).toBeGreaterThanOrEqual(220)
    expect(stageFor('overlay')).toBe(stageFor('docked'))
    expect(getSidebarWidths(viewport, 0, 248)).toMatchObject({
      sidebarWidth: 0,
      agentSidebarWidth: 248,
    })
    expect(getSidebarWidths(viewport, 276, 0)).toMatchObject({
      sidebarWidth: 276,
      agentSidebarWidth: 0,
    })
    expect(getSidebarWidths(1440, 440, 440)).toMatchObject({
      sidebarWidth: 440,
      agentSidebarWidth: 440,
    })
  })

  it('merges project reports chronologically and parses persisted scope', () => {
    const merged = mergeProjectReports(
      {
        t1: [report('r1', 't1', 300), report('r3', 't1', 100)],
        t2: [report('r2', 't2', 200)],
      },
      ['t1', 't2', 'missing']
    )
    expect(merged.map((r) => r.id)).toEqual(['r3', 'r2', 'r1'])
    expect(reportsScopeStorageKey('p1')).toBe('agent-studio-reports-scope:p1')
    expect(parseReportsScope('project')).toBe('project')
    expect(parseReportsScope('task')).toBe('task')
    expect(parseReportsScope(null)).toBe('task')
  })

  it('raises docked max width to 480 and switches docked <-> overlay on drag thresholds', () => {
    expect(REPORTS_PANEL_MAX_WIDTH).toBe(480)
    expect(resolveReportsDragWidth('docked', 460, 280)).toEqual({ mode: 'docked', width: 460 })
    const widened = resolveReportsDragWidth('docked', 520, 280)
    expect(widened.mode).toBe('overlay')
    expect(widened.width).toBe(520)

    const shrunk = resolveReportsDragWidth('overlay', 375, 280)
    expect(shrunk.mode).toBe('overlay')
    expect(shouldSnapOverlayToDocked(shrunk.width)).toBe(true)
    expect(shouldSnapOverlayToDocked(REPORTS_OVERLAY_DEFAULT_WIDTH)).toBe(false)
    expect(REPORTS_PANEL_DEFAULT_WIDTH).toBe(360)
  })

  it('keeps TerminalView mounted and never triggers xterm fit() or terminalResize across overlay transitions', () => {
    // Contract harness mirroring WorkspaceBody's flex row:
    // [sidebar (276)] [stage (flex-1)] [spacer (dockedWidth while overlay)] [ReportsPanel]
    const workspaceWidth = 1600
    const sidebarWidth = 276
    const dockedWidth = REPORTS_PANEL_DEFAULT_WIDTH
    const reportsOpen = true
    let reportsMode: ReportsPanelMode = 'docked'
    let overlayWidth = REPORTS_OVERLAY_DEFAULT_WIDTH
    const overlayElement = {
      get clientWidth() {
        return overlayWidth
      },
    }

    const stageElement = {
      get clientWidth() {
        return getStageWidth({
          workspaceWidth,
          sidebarWidth,
          reportsOpen,
          reportsMode,
          dockedWidth,
        })
      },
      clientHeight: 900,
    }

    let terminalMounts = 0
    let terminalUnmounts = 0
    const mountTerminalView = () => {
      terminalMounts += 1
      return () => {
        terminalUnmounts += 1
      }
    }
    const unmountTerminalView = mountTerminalView()

    const fit = {
      proposeDimensions: vi.fn(() => ({
        cols: Math.floor(stageElement.clientWidth / 9),
        rows: 50,
      })),
      fit: vi.fn(),
    }
    const term = {
      cols: 100,
      rows: 50,
      element: null,
      dimensions: { css: { cell: { width: 9 } } },
    }
    const terminalResize = vi.fn()
    let resizeObserverCallbacks = 0
    let observedWidth = stageElement.clientWidth

    // ResizeObserver in TerminalView fires only when the stage's DOM box actually changes.
    const checkResizeObserver = () => {
      if (stageElement.clientWidth !== observedWidth) {
        observedWidth = stageElement.clientWidth
        resizeObserverCallbacks += 1
        resizeSync.schedule()
      }
    }

    const resizeSync = createTerminalResizeSync({
      container: stageElement,
      term,
      fit,
      isActive: () => true,
      onResize: terminalResize,
      scheduleFrame: (cb) => {
        cb()
        return 1
      },
      cancelFrame: () => undefined,
    })

    const initialStageWidth = stageElement.clientWidth
    expect(initialStageWidth).toBe(1600 - 276 - 360)

    // 1. Click Maximize2: docked -> overlay (spacer preserves the 360px slot).
    reportsMode = 'overlay'
    expect(getReportsStageSpacerWidth(reportsOpen, reportsMode, dockedWidth)).toBe(360)
    checkResizeObserver()

    // 2. Drag overlay wider (780 -> 1200): only the absolute overlay changes size.
    overlayWidth = 780
    checkResizeObserver()
    overlayWidth = 1200
    checkResizeObserver()

    // 3. Press Esc / Minimize2: overlay -> docked 360.
    reportsMode = 'docked'
    expect(getReportsStageSpacerWidth(reportsOpen, reportsMode, dockedWidth)).toBe(0)
    checkResizeObserver()

    expect(stageElement.clientWidth).toBe(initialStageWidth)
    expect(overlayElement.clientWidth).toBe(1200)
    expect(resizeObserverCallbacks).toBe(0)
    expect(fit.fit).not.toHaveBeenCalled()
    expect(terminalResize).not.toHaveBeenCalled()
    expect(terminalMounts).toBe(1)
    expect(terminalUnmounts).toBe(0)

    // Sanity check: without the spacer, switching to overlay would widen the stage by 360px
    // and fire ResizeObserver -> fit() -> terminalResize (SIGWINCH).
    const widthWithoutSpacer =
      workspaceWidth - sidebarWidth - getReportsStageSpacerWidth(false, 'overlay', dockedWidth)
    expect(widthWithoutSpacer).toBe(initialStageWidth + 360)

    resizeSync.dispose()
    unmountTerminalView()
  })
})
