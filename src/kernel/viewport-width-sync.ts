export const DEFAULT_VIEWPORT_WIDTH_SYNC_MS = 250

interface ViewportWidthHost {
  readonly liveNodes: ReadonlyMap<
    string,
    { readonly cols: number; readonly rows: number; readonly userStopped: boolean }
  >
  readonly lifecycle: { readonly isShuttingDown: boolean }
  resize: (nodeId: string, cols: number, rows: number) => void
}

// Every node's Stage terminal shares one horizontal width (banners only change rows), but only
// the selected node gets renderer resize reports. Once layout settles, converge background PTYs
// whose cols drifted so they never write fixed-width Ink <Static> blocks for a stale narrow grid.
export const createViewportWidthSync = (
  host: ViewportWidthHost,
  delayMs = DEFAULT_VIEWPORT_WIDTH_SYNC_MS
) => {
  let timer: ReturnType<typeof setTimeout> | null = null
  return (cols: number) => {
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      if (host.lifecycle.isShuttingDown) return
      for (const [id, node] of host.liveNodes) {
        if (node.userStopped || node.cols === cols) continue
        host.resize(id, cols, node.rows)
      }
    }, delayMs)
    timer.unref?.()
  }
}
