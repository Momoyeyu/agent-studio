import { clearReadSurface, setReadSurface } from '../read-state.ts'
import type { TerminalSession } from './terminal-session.ts'

export const syncTerminalReadSurface = (
  session: TerminalSession,
  container: HTMLElement,
  active: boolean,
  isVisible: () => boolean
) => {
  const buf = session.term.buffer.active
  if (!active || !isVisible() || container.offsetParent === null) return
  setReadSurface(session.nodeId, 'terminal', buf.viewportY >= buf.baseY)
}

export const observeTerminalReadSurface = (
  session: TerminalSession,
  container: HTMLElement,
  isActive: () => boolean,
  isVisible: () => boolean
) => {
  const sync = () => syncTerminalReadSurface(session, container, isActive(), isVisible)
  let rafId: number | null = null
  const scheduleSync = () => {
    rafId ??= requestAnimationFrame(() => {
      rafId = null
      sync()
    })
  }
  const scrollListener = session.term.onScroll(scheduleSync)
  const writeListener = session.term.onWriteParsed(scheduleSync)
  sync()
  return () => {
    if (rafId !== null) cancelAnimationFrame(rafId)
    clearReadSurface(session.nodeId, 'terminal')
    scrollListener.dispose()
    writeListener.dispose()
  }
}

export const saveTerminalViewport = (session: TerminalSession) => {
  const buf = session.term.buffer.active
  session.wasAtBottom = buf.viewportY >= buf.baseY
  session.savedViewportY = buf.viewportY
  if (session.hydrated || session.hydrating) session.stale = true
}
