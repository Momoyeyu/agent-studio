export interface TerminalFitProvider {
  proposeDimensions(): { cols: number; rows: number } | undefined
  fit(): void
}

export interface TerminalResizeTarget {
  readonly cols: number
  readonly rows: number
  readonly element?: {
    querySelector(selectors: string): { style: { width: string } } | null
  } | null
  readonly dimensions?: {
    readonly css?: {
      readonly cell?: { readonly width?: number }
    }
  }
}

export interface TerminalResizeSyncOptions {
  container: Pick<HTMLElement, 'clientWidth' | 'clientHeight'>
  term: TerminalResizeTarget
  fit: TerminalFitProvider
  isActive: () => boolean
  onResize: (cols: number, rows: number, force: boolean) => void
  maxRetries?: number
  scheduleFrame?: (callback: () => void) => number
  cancelFrame?: (handle: number) => void
}

const DEFAULT_MAX_RETRIES = 60
export const STAGE_LAYOUT_SETTLE_MS = 300

const isStagePanelDragging = () =>
  typeof document !== 'undefined' && document.body?.style.cursor === 'col-resize'

// Sidebar/Reports divider drags set col-resize on body; panel toggles and Suspense swaps emit
// consecutive ResizeObserver frames. Foreground resizes stay live, while background PTYs only
// receive a settled width once layout is quiet and no divider drag is active.
export const createStageLayoutSettleGuard = (
  onSettled: () => void,
  delayMs = STAGE_LAYOUT_SETTLE_MS
) => {
  let quiet = true
  let timer: ReturnType<typeof setTimeout> | null = null

  const check = () => {
    timer = null
    if (isStagePanelDragging()) {
      timer = setTimeout(check, delayMs)
      return
    }
    quiet = true
    onSettled()
  }

  return {
    isSettled: () => quiet && !isStagePanelDragging(),
    notifyLayout: () => {
      quiet = false
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(check, delayMs)
    },
    dispose: () => {
      if (timer !== null) clearTimeout(timer)
      timer = null
    },
  }
}

const isScreenPainted = (term: TerminalResizeTarget, cols: number) => {
  const screen = term.element?.querySelector('.xterm-screen')
  const expectedWidth = Math.round(cols * (term.dimensions?.css?.cell?.width ?? 0))
  if (expectedWidth === 0 || !screen?.style.width) return true
  return Math.abs(Number.parseFloat(screen.style.width) - expectedWidth) <= 1
}

export const proposeTerminalSize = ({
  container,
  fit,
}: Pick<TerminalResizeSyncOptions, 'container' | 'fit'>): { cols: number; rows: number } | null => {
  if (container.clientWidth <= 0 || container.clientHeight <= 0) return null
  try {
    return fit.proposeDimensions() ?? null
  } catch {
    return null
  }
}

export const syncTerminalSize = ({
  container,
  term,
  fit,
  force = false,
}: Pick<TerminalResizeSyncOptions, 'container' | 'term' | 'fit'> & { force?: boolean }): {
  cols: number
  rows: number
  matched: boolean
  painted: boolean
} | null => {
  const target = proposeTerminalSize({ container, fit })
  if (!target) return null

  try {
    if (force || term.cols !== target.cols || term.rows !== target.rows) {
      fit.fit()
    }
    const matched = term.cols === target.cols && term.rows === target.rows
    return {
      cols: term.cols,
      rows: term.rows,
      matched,
      painted: matched && isScreenPainted(term, target.cols),
    }
  } catch {
    return null
  }
}

export const createTerminalResizeSync = ({
  container,
  term,
  fit,
  isActive,
  onResize,
  maxRetries = DEFAULT_MAX_RETRIES,
  scheduleFrame = (callback) => requestAnimationFrame(callback),
  cancelFrame = (handle) => cancelAnimationFrame(handle),
}: TerminalResizeSyncOptions) => {
  let frame: number | null = null
  let retries = 0
  let disposed = false
  let pendingForce = false
  let appliedCols = 0
  let appliedRows = 0

  const retry = () => {
    if (retries >= maxRetries) return
    retries += 1
    frame = scheduleFrame(attempt)
  }

  const attempt = () => {
    frame = null
    if (disposed || !isActive()) return
    // Wait for layout (e.g. display:none) to reschedule instead of burning retries or
    // dropping pendingForce; visibility:hidden containers still have measurable layout.
    if (container.clientWidth <= 0 || container.clientHeight <= 0) return
    const force = pendingForce
    const result = syncTerminalSize({ container, term, fit, force })
    if (!result?.matched) {
      retry()
      return
    }
    // Resize the PTY as soon as xterm's grid matches; renderer paint can lag by an idle
    // callback after unpausing and must never hold back SIGWINCH.
    if (force || result.cols !== appliedCols || result.rows !== appliedRows) {
      appliedCols = result.cols
      appliedRows = result.rows
      pendingForce = false
      onResize(result.cols, result.rows, force)
    }
    if (!result.painted) retry()
  }

  const schedule = (force = false) => {
    if (disposed) return
    pendingForce ||= force
    retries = 0
    if (frame === null) frame = scheduleFrame(attempt)
  }

  const run = (force = false) => {
    if (disposed) return
    if (frame !== null) {
      cancelFrame(frame)
      frame = null
    }
    pendingForce ||= force
    retries = 0
    attempt()
  }

  const invalidate = () => {
    appliedCols = 0
    appliedRows = 0
  }

  const dispose = () => {
    disposed = true
    if (frame !== null) {
      cancelFrame(frame)
      frame = null
    }
  }

  return { schedule, run, invalidate, dispose }
}
