import type { AgentNode, CommandPreset } from '../../../shared/types.ts'
import { api } from '../api.ts'
import { isNodeLiveStatus, isNodeRecovering } from '../store-events.ts'
import { hydrateTerminalSession } from './terminal-hydration.ts'
import {
  attachTerminalInput,
  focusTerminal,
  observeTerminalComposition,
  sendTerminalInput,
  type TerminalInputTarget,
} from './terminal-input.ts'
import {
  observeTerminalReadSurface,
  saveTerminalViewport,
  syncTerminalReadSurface,
} from './terminal-read-surface.ts'
import {
  createStageLayoutSettleGuard,
  createTerminalResizeSync,
  proposeTerminalSize,
} from './terminal-resize.ts'
import {
  createTerminalSession,
  evictLruSessions,
  resetForRehydrate,
  syncSessionBoot,
  type TerminalSession,
} from './terminal-session.ts'
import type { TerminalRefs } from './terminal-stream.ts'
import { attachWebgl, detachWebgl } from './terminal-webgl.ts'

export interface ActiveTerminalOptions {
  nodeId: string
  node: AgentNode | null
  container: HTMLElement
  refs: TerminalRefs
  isVisible: () => boolean
  getTarget: () => TerminalInputTarget | null
  getPresets: () => CommandPreset[] | undefined
  getProjectRootDir: () => string | null | undefined
}

type ResizeReporter = (
  cols: number,
  rows: number,
  force: boolean,
  settled: boolean,
  onError: () => void
) => void

const createResizeReporter =
  (session: TerminalSession): ResizeReporter =>
  (cols, rows, force, settled, onError) => {
    if (cols <= 1 || rows <= 1) return
    const sizeChanged = cols !== session.lastSentCols || rows !== session.lastSentRows
    if (!force && !sizeChanged && (session.lastSettledReported || !settled)) return
    session.lastSentCols = cols
    session.lastSentRows = rows
    session.lastSettledReported = settled
    void api.terminalResize(session.nodeId, cols, rows, settled).catch(() => {
      if (session.lastSentCols === cols && session.lastSentRows === rows) {
        session.lastSentCols = 0
        session.lastSentRows = 0
        onError()
      }
    })
  }

// Report the Stage's measured grid before snapshot hydration finishes so a node started or
// recovered while Chat is open spawns its PTY at the real width instead of DEFAULT_COLS.
const reportEarlySize = (
  session: TerminalSession,
  container: HTMLElement,
  report: ResizeReporter,
  settled: boolean,
  onError: () => void
) => {
  const target = proposeTerminalSize({ container, fit: session.fit })
  if (target) report(target.cols, target.rows, false, settled, onError)
}

const createSessionResizeSync = (
  session: TerminalSession,
  container: HTMLElement,
  isActive: () => boolean,
  isVisible: () => boolean,
  report: ResizeReporter,
  isSettled: () => boolean
) => {
  const resizeSync = createTerminalResizeSync({
    container,
    term: session.term,
    fit: session.fit,
    isActive: () => isActive() && session.hydrated,
    onResize: (cols, rows, force) =>
      report(cols, rows, force, isSettled(), () => resizeSync.invalidate()),
  })
  return {
    resizeSync,
    syncHandle: () => {
      resizeSync.invalidate()
      resizeSync.schedule(true)
      syncTerminalReadSurface(session, container, isActive(), isVisible)
    },
  }
}

const getOrCreateSession = (nodeId: string, node: AgentNode | null, refs: TerminalRefs) => {
  const { sessionsRef } = refs
  const existing = sessionsRef.current.get(nodeId)
  if (existing) return { session: existing, newlyCreated: false }
  const session = createTerminalSession(nodeId, isNodeLiveStatus(node ?? undefined))
  session.shouldDeferReset = () => isNodeRecovering(refs.recoveryStatusRef.current, nodeId)
  sessionsRef.current.set(nodeId, session)
  return { session, newlyCreated: true }
}

const scheduleViewportRestore = (
  session: TerminalSession,
  container: HTMLElement,
  isActive: () => boolean,
  isVisible: () => boolean,
  resizeSync: ReturnType<typeof createTerminalResizeSync>
) => {
  if (!session.hydrated) return () => undefined
  const raf = requestAnimationFrame(() => {
    if (!isActive()) return
    resizeSync.run()
    if (session.wasAtBottom) session.term.scrollToBottom()
    else session.term.scrollToLine(session.savedViewportY)
    if (isVisible()) focusTerminal(session)
    syncTerminalReadSurface(session, container, isActive(), isVisible)
  })
  return () => cancelAnimationFrame(raf)
}

const observeTerminalLayout = (container: HTMLElement, onLayout: () => void) => {
  const observer = new ResizeObserver(onLayout)
  observer.observe(container)
  let query: MediaQueryList | null = null
  const watchDpr = () => {
    if (typeof globalThis.matchMedia !== 'function') return
    query?.removeEventListener('change', onDprChange)
    query = globalThis.matchMedia(`(resolution: ${globalThis.devicePixelRatio || 1}dppx)`)
    query.addEventListener('change', onDprChange)
  }
  function onDprChange() {
    onLayout()
    watchDpr()
  }
  watchDpr()
  return () => {
    observer.disconnect()
    query?.removeEventListener('change', onDprChange)
  }
}

const hydrationSubscribers = new WeakMap<TerminalSession, Set<() => void>>()

const startTerminalHydration = (
  session: TerminalSession,
  container: HTMLElement,
  isCurrent: () => boolean,
  isActive: () => boolean,
  bootId: string | null | undefined,
  onSessionHydrated: () => void
) => {
  if (session.hydrated) return () => undefined
  let subscribers = hydrationSubscribers.get(session)
  if (!subscribers) {
    subscribers = new Set()
    hydrationSubscribers.set(session, subscribers)
  }
  const currentSubscribers = subscribers
  currentSubscribers.add(onSessionHydrated)
  hydrateTerminalSession({
    session,
    container,
    isCurrent,
    isActive,
    bootId,
    onHydrated: () => {
      hydrationSubscribers.delete(session)
      for (const notify of currentSubscribers) notify()
    },
  })
  return () => {
    currentSubscribers.delete(onSessionHydrated)
  }
}

const createPostHydrationSync = (
  session: TerminalSession,
  container: HTMLElement,
  isActive: () => boolean,
  isVisible: () => boolean,
  resizeSync: ReturnType<typeof createTerminalResizeSync>
) => {
  return () => {
    if (!isActive()) return
    resizeSync.invalidate()
    resizeSync.run(true)
    if (isVisible()) focusTerminal(session)
    syncTerminalReadSurface(session, container, isActive(), isVisible)
  }
}

const createHydrationController = (
  session: TerminalSession,
  container: HTMLElement,
  isCurrent: () => boolean,
  isActive: () => boolean,
  onSessionHydrated: () => void,
  getBootId: () => string | null | undefined
) => {
  let unsubscribe: () => void = () => undefined
  return {
    start: () => {
      unsubscribe()
      unsubscribe = startTerminalHydration(
        session,
        container,
        isCurrent,
        isActive,
        getBootId(),
        onSessionHydrated
      )
    },
    stop: () => unsubscribe(),
  }
}

const attachViewportResizeSync = (
  current: TerminalSession,
  container: HTMLElement,
  isActive: () => boolean,
  isVisible: () => boolean,
  refs: TerminalRefs
) => {
  const report = createResizeReporter(current)
  const { resizeSync, syncHandle: syncViewport } = createSessionResizeSync(
    current,
    container,
    isActive,
    isVisible,
    report,
    () => settle.isSettled()
  )
  const settle = createStageLayoutSettleGuard(() => {
    if (!isActive() || !current.hydrated) return
    resizeSync.invalidate()
    resizeSync.run()
  })
  // Chat needs a live grid for PTY sizing and replay, but no GPU renderer until
  // the first reveal. Keep the same context on subsequent Chat/Terminal switches.
  let rendererRequested = false
  const activateRenderer = () => {
    if (rendererRequested || !isVisible() || !isActive()) return
    rendererRequested = true
    void attachWebgl(current, current.nodeId, refs, () => {
      // WebGL rounds cell metrics differently. Report the actual grid after a swap.
      if (!isActive()) return
      resizeSync.invalidate()
      resizeSync.schedule(true)
    })
  }
  const syncHandle = () => {
    if (!isActive()) return
    activateRenderer()
    syncViewport()
  }
  refs.syncActiveSizeRef.current = syncHandle
  if (current.hydrated) resizeSync.run()
  else
    reportEarlySize(current, container, report, settle.isSettled(), () => resizeSync.invalidate())
  activateRenderer()
  const cancelFrame = scheduleViewportRestore(current, container, isActive, isVisible, resizeSync)
  const disconnectObserver = observeTerminalLayout(container, () => {
    settle.notifyLayout()
    resizeSync.schedule()
    syncTerminalReadSurface(current, container, isActive(), isVisible)
  })
  return {
    resizeSync,
    dispose: () => {
      settle.dispose()
      resizeSync.dispose()
      cancelFrame()
      disconnectObserver()
      if (refs.syncActiveSizeRef.current === syncHandle) refs.syncActiveSizeRef.current = null
    },
  }
}

export const attachActiveTerminal = (options: ActiveTerminalOptions) => {
  const { nodeId, node, container, refs, isVisible, getTarget, getPresets, getProjectRootDir } =
    options
  const {
    sessionsRef,
    activeIdRef,
    activeWebglSessionRef,
    kernelBootIdRef,
    hydrateActiveRef,
    lruClockRef,
  } = refs
  const { session: current, newlyCreated } = getOrCreateSession(nodeId, node, refs)
  const isCurrent = () => sessionsRef.current.get(nodeId) === current
  const isSessionActive = () => activeIdRef.current === nodeId && isCurrent()
  let disposed = false
  const isActive = () => !disposed && isSessionActive()
  const sendInput = (data: string) => sendTerminalInput(current, isSessionActive, data)

  current.lastAccess = ++lruClockRef.current
  evictLruSessions(sessionsRef.current, nodeId, activeWebglSessionRef)
  syncSessionBoot(current, kernelBootIdRef.current ?? undefined)
  // Hidden sessions miss live frames while unsubscribed; rehydrate the exact screen & Kitty state.
  if (current.stale && !current.hydrating) resetForRehydrate(current)
  current.webglRetries = 0
  // Mount host before term.open() & attachWebgl so xterm measures real metrics and renders to GPU.
  container.replaceChildren(current.host)
  if (newlyCreated) {
    current.term.onData(sendInput)
    current.term.open(current.host)
    attachTerminalInput({
      session: current,
      isCurrent,
      isActive: isSessionActive,
      getTarget,
      getPresets,
      getProjectRootDir,
      sendInput,
    })
  }

  const viewport = attachViewportResizeSync(current, container, isActive, isVisible, refs)
  const postHydrationSync = createPostHydrationSync(
    current,
    container,
    isActive,
    isVisible,
    viewport.resizeSync
  )
  const hydration = createHydrationController(
    current,
    container,
    isCurrent,
    isActive,
    () => {
      // A reconnect landed while terminalHistory was in flight: the snapshot may predate the gap.
      if (current.stale && isActive()) {
        resetForRehydrate(current)
        hydrateActiveRef.current?.(current)
        return
      }
      postHydrationSync()
    },
    () => kernelBootIdRef.current
  )
  const startHydration = hydration.start
  hydrateActiveRef.current = startHydration
  startHydration()

  const stopObservingReadSurface = observeTerminalReadSurface(
    current,
    container,
    isActive,
    isVisible
  )
  const stopObservingComposition = observeTerminalComposition(container, nodeId, activeIdRef)

  return () => {
    disposed = true
    hydration.stop()
    viewport.dispose()
    stopObservingReadSurface()
    stopObservingComposition()
    saveTerminalViewport(current)
    if (activeIdRef.current === nodeId) activeIdRef.current = null
    if (hydrateActiveRef.current === startHydration) hydrateActiveRef.current = null
    detachWebgl(current, activeWebglSessionRef)
  }
}
