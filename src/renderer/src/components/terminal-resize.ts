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

export const syncTerminalSize = ({
  container,
  term,
  fit,
  force = false,
}: Pick<TerminalResizeSyncOptions, 'container' | 'term' | 'fit'> & { force?: boolean }): {
  cols: number
  rows: number
  matched: boolean
} | null => {
  if (container.clientWidth <= 0 || container.clientHeight <= 0) return null

  try {
    const target = fit.proposeDimensions()
    if (!target) return null
    if (force || term.cols !== target.cols || term.rows !== target.rows) {
      fit.fit()
    }
    const screen = term.element?.querySelector('.xterm-screen')
    const screenWidth = screen ? Number.parseFloat(screen.style.width) : Number.NaN
    const expectedScreenWidth = Math.round(target.cols * (term.dimensions?.css?.cell?.width ?? 0))
    const screenMatched =
      expectedScreenWidth === 0 ||
      !screen?.style.width ||
      Math.abs(screenWidth - expectedScreenWidth) <= 1

    return {
      cols: term.cols,
      rows: term.rows,
      matched: term.cols === target.cols && term.rows === target.rows && screenMatched,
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

  const attempt = () => {
    frame = null
    if (disposed || !isActive()) return
    const force = pendingForce
    const result = syncTerminalSize({ container, term, fit, force })
    if (result) pendingForce = false
    if (result?.matched) {
      if (force || result.cols !== appliedCols || result.rows !== appliedRows) {
        appliedCols = result.cols
        appliedRows = result.rows
        onResize(result.cols, result.rows, force)
      }
      return
    }
    if (retries < maxRetries) {
      retries += 1
      frame = scheduleFrame(attempt)
    } else {
      pendingForce = false
    }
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
