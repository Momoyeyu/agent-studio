import { clearReadSurface, setReadSurface } from '../read-state.ts'
import type { TerminalSession } from './terminal-session.ts'

// The terminal keeps its layout box under Chat (visibility:hidden) so PTY size tracks the Stage;
// visual visibility must come from the active view, not offsetParent or IntersectionObserver.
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
  const scrollListener = session.term.onScroll(sync)
  const writeListener = session.term.onWriteParsed(sync)
  sync()
  return () => {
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
