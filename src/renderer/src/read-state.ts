export type ReadSurfaceView = 'chat' | 'terminal'

interface ReadSurface {
  nodeId: string
  view: ReadSurfaceView
  atBottom: boolean
}

let activeSurface: ReadSurface | null = null
const listeners = new Set<() => void>()

const notify = () => {
  for (const listener of listeners) listener()
}

export const setReadSurface = (nodeId: string, view: ReadSurfaceView, atBottom: boolean): void => {
  if (
    activeSurface?.nodeId === nodeId &&
    activeSurface.view === view &&
    activeSurface.atBottom === atBottom
  ) {
    return
  }
  activeSurface = { nodeId, view, atBottom }
  notify()
}

export const clearReadSurface = (nodeId: string, view: ReadSurfaceView): void => {
  if (activeSurface?.nodeId !== nodeId || activeSurface.view !== view) return
  activeSurface = null
  notify()
}

export const subscribeReadSurface = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export const isNodeVisibleAtBottom = (nodeId: string, view?: ReadSurfaceView): boolean =>
  activeSurface?.nodeId === nodeId &&
  (!view || activeSurface.view === view) &&
  activeSurface.atBottom

export const isReadWindowActive = (): boolean =>
  document.visibilityState === 'visible' && document.hasFocus()

export const findVisibleUnreadNode = <T extends { id: string; unread_count: number }>(
  nodes: readonly T[],
  isVisible: (nodeId: string) => boolean = isNodeVisibleAtBottom
): T | undefined => nodes.find((node) => node.unread_count > 0 && isVisible(node.id))
