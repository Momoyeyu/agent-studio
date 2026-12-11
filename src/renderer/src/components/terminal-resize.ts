export interface TerminalGridMetrics {
  containerWidth: number
  containerHeight: number
  cellWidth: number
  cellHeight: number
  paddingX?: number
  paddingY?: number
  scrollbarWidth?: number
}

export interface TerminalGridSize {
  cols: number
  rows: number
}

export interface TerminalResizeTarget {
  readonly cols: number
  readonly rows: number
  readonly element?: {
    querySelector(selectors: string): { style: { width: string } } | null
  } | null
  readonly options: {
    scrollback?: number
    scrollbar?: { showScrollbar?: boolean; width?: number }
  }
  readonly dimensions?: {
    readonly css?: {
      readonly cell?: { readonly width?: number; readonly height?: number }
    }
  }
  resize(cols: number, rows: number): void
}

export interface TerminalResizeSyncOptions {
  container: Pick<HTMLElement, 'clientWidth' | 'clientHeight'>
  term: TerminalResizeTarget
  isActive: () => boolean
  onResize: (cols: number, rows: number, force: boolean) => void
  maxRetries?: number
  scheduleFrame?: (callback: () => void) => number
  cancelFrame?: (handle: number) => void
  readStyle?: (element: NonNullable<TerminalResizeTarget['element']>) => {
    paddingLeft: string
    paddingRight: string
    paddingTop: string
    paddingBottom: string
  }
}

const DEFAULT_MAX_RETRIES = 60
const DEFAULT_SCROLLBAR_WIDTH = 14

export const computeTerminalGridSize = ({
  containerWidth,
  containerHeight,
  cellWidth,
  cellHeight,
  paddingX = 0,
  paddingY = 0,
  scrollbarWidth = 0,
}: TerminalGridMetrics): TerminalGridSize | null => {
  if (!(containerWidth > 0 && containerHeight > 0 && cellWidth > 0 && cellHeight > 0)) {
    return null
  }
  const innerWidth = containerWidth - paddingX - scrollbarWidth
  const innerHeight = containerHeight - paddingY
  return {
    cols: Math.max(2, Math.floor(innerWidth / cellWidth)),
    rows: Math.max(1, Math.floor(innerHeight / cellHeight)),
  }
}

export const syncTerminalSize = ({
  container,
  term,
  readStyle = (el) => getComputedStyle(el as Element),
}: Pick<TerminalResizeSyncOptions, 'container' | 'term' | 'readStyle'>): {
  cols: number
  rows: number
  matched: boolean
} | null => {
  const element = term.element
  if (!element) return null
  const cell = term.dimensions?.css?.cell
  const scrollbar = term.options.scrollbar
  const showScrollbar = scrollbar?.showScrollbar ?? true
  const scrollbarWidth =
    term.options.scrollback !== 0 && showScrollbar
      ? (scrollbar?.width ?? DEFAULT_SCROLLBAR_WIDTH)
      : 0
  const style = readStyle(element)
  const target = computeTerminalGridSize({
    containerWidth: container.clientWidth,
    containerHeight: container.clientHeight,
    cellWidth: cell?.width ?? 0,
    cellHeight: cell?.height ?? 0,
    paddingX: (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0),
    paddingY: (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0),
    scrollbarWidth,
  })
  if (!target) return null

  try {
    if (term.cols !== target.cols || term.rows !== target.rows) {
      term.resize(target.cols, target.rows)
    }
  } catch {
    return { ...target, matched: false }
  }

  const screen = element.querySelector('.xterm-screen')
  const screenWidth = screen ? Number.parseFloat(screen.style.width) : Number.NaN
  const expectedScreenWidth = Math.round(
    target.cols * (term.dimensions?.css?.cell?.width ?? cell?.width ?? 0)
  )
  const screenMatched = !screen?.style.width || Math.abs(screenWidth - expectedScreenWidth) <= 1

  return {
    ...target,
    matched: term.cols === target.cols && term.rows === target.rows && screenMatched,
  }
}

export const createTerminalResizeSync = ({
  container,
  term,
  isActive,
  onResize,
  maxRetries = DEFAULT_MAX_RETRIES,
  scheduleFrame = (callback) => requestAnimationFrame(callback),
  cancelFrame = (handle) => cancelAnimationFrame(handle),
  readStyle,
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
    const result = syncTerminalSize({ container, term, readStyle })
    if (result) {
      const force = pendingForce
      if (force || result.cols !== appliedCols || result.rows !== appliedRows) {
        appliedCols = result.cols
        appliedRows = result.rows
        onResize(result.cols, result.rows, force)
      }
      if (result.matched) {
        pendingForce = false
        return
      }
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

  const dispose = () => {
    disposed = true
    if (frame !== null) {
      cancelFrame(frame)
      frame = null
    }
  }

  return { schedule, run, dispose }
}
