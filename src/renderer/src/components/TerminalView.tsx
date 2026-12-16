import { memo, useEffect, useRef } from 'react'
import type { AgentNode, CommandPreset, RecoveryStatus } from '../../../shared/types.ts'
import { api } from '../api.ts'
import { clearReadSurface, setReadSurface } from '../read-state.ts'
import { isNodeLiveStatus, isNodeRecovering } from '../store-events.ts'
import { hydrateTerminalSession } from './terminal-hydration.ts'
import {
  attachTerminalInput,
  focusTerminal,
  observeTerminalComposition,
  sendTerminalInput,
  type TerminalInputTarget,
} from './terminal-input.ts'
import { createTerminalResizeSync } from './terminal-resize.ts'
import {
  createTerminalSession,
  disposeSession,
  evictLruSessions,
  isSameTerminalTarget,
  resetForRehydrate,
  syncSessionBoot,
  type TerminalSession,
} from './terminal-session.ts'
import {
  type NodeLifecycleSubscriber,
  type TerminalDataSubscriber,
  type TerminalRefs,
  useKernelBootSync,
  useNodeLifecycleSync,
  useTerminalStream,
  useTerminalTheme,
} from './terminal-stream.ts'
import { attachWebgl, detachWebgl } from './terminal-webgl.ts'

export interface TerminalViewProps {
  node: AgentNode | null
  presets?: CommandPreset[]
  projectRootDir?: string | null
  recoveryStatus?: RecoveryStatus | null
  kernelBootId?: string | null
  onTerminalData: TerminalDataSubscriber
  onNodeLifecycle: NodeLifecycleSubscriber
}

interface ActiveTerminalOptions {
  nodeId: string
  node: AgentNode | null
  container: HTMLElement
  refs: TerminalRefs
  getTarget: () => TerminalInputTarget | null
  getPresets: () => CommandPreset[] | undefined
  getProjectRootDir: () => string | null | undefined
}

const reportResize = (session: TerminalSession, cols: number, rows: number, force: boolean) => {
  if (
    cols > 1 &&
    rows > 1 &&
    (force || cols !== session.lastSentCols || rows !== session.lastSentRows)
  ) {
    session.lastSentCols = cols
    session.lastSentRows = rows
    void api.terminalResize(session.nodeId, cols, rows).catch(() => {
      if (session.lastSentCols === cols && session.lastSentRows === rows) {
        session.lastSentCols = 0
        session.lastSentRows = 0
      }
    })
  }
}

const getOrCreateSession = (nodeId: string, node: AgentNode | null, refs: TerminalRefs) => {
  const { sessionsRef, sendInputRef } = refs
  const existing = sessionsRef.current.get(nodeId)
  if (existing) return { session: existing, newlyCreated: false }
  const session = createTerminalSession(nodeId, isNodeLiveStatus(node ?? undefined), (data) =>
    sendInputRef.current?.(data)
  )
  session.shouldDeferReset = () => isNodeRecovering(refs.recoveryStatusRef.current, nodeId)
  sessionsRef.current.set(nodeId, session)
  return { session, newlyCreated: true }
}

const syncTerminalReadSurface = (
  session: TerminalSession,
  container: HTMLElement,
  active: boolean
) => {
  const buf = session.term.buffer.active
  const visible = active && container.offsetParent !== null
  if (!visible) return
  setReadSurface(session.nodeId, 'terminal', buf.viewportY >= buf.baseY)
}

const scheduleViewportRestore = (
  session: TerminalSession,
  container: HTMLElement,
  isActive: () => boolean,
  resizeSync: ReturnType<typeof createTerminalResizeSync>
) => {
  if (!session.hydrated) return () => undefined
  const raf = requestAnimationFrame(() => {
    if (!isActive()) return
    resizeSync.run()
    if (session.wasAtBottom) session.term.scrollToBottom()
    else session.term.scrollToLine(session.savedViewportY)
    focusTerminal(session)
    syncTerminalReadSurface(session, container, isActive())
  })
  return () => cancelAnimationFrame(raf)
}

const observeTerminalReadSurface = (
  session: TerminalSession,
  container: HTMLElement,
  isActive: () => boolean
) => {
  const sync = () => syncTerminalReadSurface(session, container, isActive())
  const scrollListener = session.term.onScroll(sync)
  const writeListener = session.term.onWriteParsed(sync)
  sync()
  return () => {
    clearReadSurface(session.nodeId, 'terminal')
    scrollListener.dispose()
    writeListener.dispose()
  }
}

const observeTerminalVisibility = (container: HTMLElement, onVisible: () => void) => {
  if (typeof IntersectionObserver === 'undefined') return () => undefined
  let wasVisible = container.clientWidth > 0 && container.clientHeight > 0
  const observer = new IntersectionObserver((entries) => {
    const visible = entries.some((entry) => entry.isIntersecting)
    if (visible && !wasVisible) onVisible()
    wasVisible = visible
  })
  observer.observe(container)
  return () => observer.disconnect()
}

const observeTerminalLayout = (
  container: HTMLElement,
  onLayout: () => void,
  onVisible: () => void
) => {
  const observer = new ResizeObserver(onLayout)
  observer.observe(container)
  const stopObservingVisibility = observeTerminalVisibility(container, onVisible)
  return () => {
    observer.disconnect()
    stopObservingVisibility()
  }
}

const startTerminalHydration = (
  session: TerminalSession,
  container: HTMLElement,
  isCurrent: () => boolean,
  isActive: () => boolean,
  bootId: string | null | undefined,
  resizeSync: ReturnType<typeof createTerminalResizeSync>
) => {
  hydrateTerminalSession({
    session,
    container,
    isCurrent,
    isActive,
    bootId,
    onHydrated: () => {
      resizeSync.invalidate()
      requestAnimationFrame(() => {
        if (!isActive()) return
        resizeSync.run(true)
        focusTerminal(session)
        syncTerminalReadSurface(session, container, true)
      })
    },
  })
}

const saveTerminalViewport = (session: TerminalSession) => {
  const buf = session.term.buffer.active
  session.wasAtBottom = buf.viewportY >= buf.baseY
  session.savedViewportY = buf.viewportY
  if (session.hydrated) session.stale = true
}

const attachActiveTerminal = (options: ActiveTerminalOptions) => {
  const { nodeId, node, container, refs, getTarget, getPresets, getProjectRootDir } = options
  const {
    sessionsRef,
    activeIdRef,
    activeWebglSessionRef,
    syncActiveSizeRef,
    sendInputRef,
    kernelBootIdRef,
    hydrateActiveRef,
    lruClockRef,
  } = refs
  const { session: current, newlyCreated } = getOrCreateSession(nodeId, node, refs)
  const isCurrent = () => sessionsRef.current.get(nodeId) === current
  let disposed = false
  const isActive = () => !disposed && activeIdRef.current === nodeId && isCurrent()
  const sendInput = (data: string) => sendTerminalInput(current, isCurrent, data)

  current.lastAccess = ++lruClockRef.current
  evictLruSessions(sessionsRef.current, nodeId, activeWebglSessionRef)
  syncSessionBoot(current, kernelBootIdRef.current ?? undefined)
  // Hidden sessions miss live frames while unsubscribed; rehydrate the exact screen & Kitty state.
  if (current.stale && !current.hydrating) resetForRehydrate(current)
  current.webglRetries = 0
  sendInputRef.current = sendInput
  // Mount host before term.open() & attachWebgl so xterm measures real metrics and renders to GPU.
  container.replaceChildren(current.host)
  if (newlyCreated) {
    current.term.open(current.host)
    attachTerminalInput({
      session: current,
      isCurrent,
      getTarget,
      getPresets,
      getProjectRootDir,
      sendInput,
    })
  }

  const resizeSync = createTerminalResizeSync({
    container,
    term: current.term,
    fit: current.fit,
    isActive: () => isActive() && current.hydrated,
    onResize: (cols, rows, force) => reportResize(current, cols, rows, force),
  })
  const syncHandle = () => {
    resizeSync.invalidate()
    resizeSync.schedule(true)
  }
  syncActiveSizeRef.current = syncHandle
  void attachWebgl(current, nodeId, { activeIdRef, activeWebglSessionRef, sessionsRef }, () =>
    resizeSync.schedule()
  )
  const startHydration = () =>
    startTerminalHydration(
      current,
      container,
      isCurrent,
      isActive,
      kernelBootIdRef.current,
      resizeSync
    )
  hydrateActiveRef.current = startHydration
  startHydration()

  const stopObservingReadSurface = observeTerminalReadSurface(current, container, isActive)
  const stopObservingComposition = observeTerminalComposition(container, nodeId, activeIdRef)
  const cancelFrame = scheduleViewportRestore(current, container, isActive, resizeSync)
  const disconnectObserver = observeTerminalLayout(
    container,
    () => {
      resizeSync.schedule()
      syncTerminalReadSurface(current, container, isActive())
    },
    syncHandle
  )

  return () => {
    disposed = true
    resizeSync.dispose()
    stopObservingReadSurface()
    stopObservingComposition()
    cancelFrame()
    disconnectObserver()
    saveTerminalViewport(current)
    if (activeIdRef.current === nodeId) activeIdRef.current = null
    if (sendInputRef.current === sendInput) sendInputRef.current = null
    if (hydrateActiveRef.current === startHydration) hydrateActiveRef.current = null
    if (syncActiveSizeRef.current === syncHandle) syncActiveSizeRef.current = null
    detachWebgl(current, activeWebglSessionRef)
  }
}

const TerminalViewComponent = ({
  node,
  presets,
  projectRootDir,
  recoveryStatus,
  kernelBootId,
  onTerminalData,
  onNodeLifecycle,
}: TerminalViewProps) => {
  const containerRef = useRef<HTMLDivElement>(null)
  const refsHolder = useRef<TerminalRefs | null>(null)
  refsHolder.current ??= {
    sessionsRef: { current: new Map<string, TerminalSession>() },
    activeIdRef: { current: null },
    activeWebglSessionRef: { current: null },
    syncActiveSizeRef: { current: null },
    sendInputRef: { current: null },
    recoveryStatusRef: { current: recoveryStatus },
    kernelBootIdRef: { current: kernelBootId },
    hydrateActiveRef: { current: null },
    lruClockRef: { current: 0 },
  }
  const refs = refsHolder.current
  refs.recoveryStatusRef.current = recoveryStatus
  if (kernelBootId) refs.kernelBootIdRef.current = kernelBootId
  const nodeRef = useRef(node)
  const presetsRef = useRef(presets)
  const projectRootDirRef = useRef(projectRootDir)
  nodeRef.current = node
  presetsRef.current = presets
  projectRootDirRef.current = projectRootDir
  const nodeId = node?.id ?? null

  useEffect(() => {
    const { sessionsRef, activeIdRef, activeWebglSessionRef } = refs
    return () => {
      if (activeIdRef.current) clearReadSurface(activeIdRef.current, 'terminal')
      activeIdRef.current = null
      void api.setActiveTerminal(null).catch(() => undefined)
      for (const session of sessionsRef.current.values()) {
        disposeSession(session, activeWebglSessionRef)
      }
      sessionsRef.current.clear()
      activeWebglSessionRef.current = null
    }
  }, [refs])

  useTerminalStream(refs, onTerminalData)
  useKernelBootSync(refs, kernelBootId)
  useNodeLifecycleSync(refs, onNodeLifecycle)
  useTerminalTheme(refs.sessionsRef)

  useEffect(() => {
    const container = containerRef.current
    if (!container || !nodeId) return
    void api.setActiveTerminal(nodeId).catch(() => undefined)
    refs.activeIdRef.current = nodeId
    return attachActiveTerminal({
      nodeId,
      node: nodeRef.current,
      container,
      refs,
      getTarget: () => {
        const current = nodeRef.current
        if (!current || current.id !== nodeId) return null
        return {
          taskId: current.task_id,
          cwd: current.cwd,
          presetId: current.preset_id,
          startupCommand: current.startup_command,
        }
      },
      getPresets: () => presetsRef.current,
      getProjectRootDir: () => projectRootDirRef.current,
    })
  }, [nodeId, refs])

  return (
    <div
      ref={containerRef}
      className="relative z-0 isolate h-full w-full overflow-hidden bg-terminal"
    />
  )
}

// Only the active node's identity and paste-path context matter here; per-node start/stop/remove
// transitions arrive via onNodeLifecycle so background status flips never re-render the terminal.
export const TerminalView = memo(
  TerminalViewComponent,
  (prev, next) =>
    isSameTerminalTarget(prev.node, next.node) &&
    prev.recoveryStatus === next.recoveryStatus &&
    prev.kernelBootId === next.kernelBootId &&
    prev.onTerminalData === next.onTerminalData &&
    prev.onNodeLifecycle === next.onNodeLifecycle &&
    prev.presets === next.presets &&
    prev.projectRootDir === next.projectRootDir
)
