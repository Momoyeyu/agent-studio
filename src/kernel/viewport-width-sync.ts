import type { LiveNode } from './pty-types.ts'

export const DEFAULT_VIEWPORT_WIDTH_SYNC_MS = 250

interface ViewportWidthHost {
  readonly liveNodes: ReadonlyMap<string, { readonly cols: number; readonly userStopped: boolean }>
  readonly lifecycle: { readonly isShuttingDown: boolean }
  convergeViewportCols: (nodeId: string, cols: number) => void
}

export const normalizeGridSize = (cols: number, rows: number) => {
  const nextCols = Math.floor(cols)
  const nextRows = Math.floor(rows)
  if (!Number.isFinite(nextCols) || !Number.isFinite(nextRows) || nextCols < 2 || nextRows < 2) {
    return null
  }
  return { cols: nextCols, rows: nextRows }
}

export const applyLivePtySize = (
  liveNode: LiveNode,
  cols: number,
  rows: number,
  screen: { resize: (node: LiveNode, cols: number, rows: number) => void }
): void => {
  if (liveNode.cols === cols && liveNode.rows === rows) return
  liveNode.cols = cols
  liveNode.rows = rows
  liveNode.lastResizeAt = Date.now()
  screen.resize(liveNode, cols, rows)
  try {
    liveNode.proc.resize(cols, rows)
  } catch {
    // Process may have exited between lookup and resize.
  }
}

export const convergeLiveViewportCols = (
  liveNode: LiveNode | undefined,
  cols: number,
  nodeSizes: Map<string, { cols: number; rows: number }>,
  screen: { resize: (node: LiveNode, cols: number, rows: number) => void }
): void => {
  const nextCols = Math.floor(cols)
  if (!liveNode || liveNode.userStopped || !Number.isFinite(nextCols) || nextCols < 2) return
  nodeSizes.set(liveNode.nodeId, { cols: nextCols, rows: liveNode.rows })
  applyLivePtySize(liveNode, nextCols, liveNode.rows, screen)
}

// Every node's Stage terminal shares one horizontal width, but only the foreground node reports
// resizes. Transient panel/drag frames cancel pending convergence; only a settled width fans out
// once to background PTYs via the side-effect-free convergeViewportCols path.
export const createViewportWidthSync = (
  host: ViewportWidthHost,
  delayMs = DEFAULT_VIEWPORT_WIDTH_SYNC_MS
) => {
  let timer: ReturnType<typeof setTimeout> | null = null
  return (cols: number, settled = true) => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (!settled) return
    timer = setTimeout(() => {
      timer = null
      if (host.lifecycle.isShuttingDown) return
      for (const [id, node] of host.liveNodes) {
        if (node.userStopped || node.cols === cols) continue
        host.convergeViewportCols(id, cols)
      }
    }, delayMs)
    timer.unref?.()
  }
}
