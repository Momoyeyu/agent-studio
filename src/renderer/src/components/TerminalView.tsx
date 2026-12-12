import { memo, type RefObject, useEffect, useRef } from 'react'
import { TERMINAL_MODE_RESET } from '../../../shared/terminal.ts'
import type { AgentNode, CommandPreset } from '../../../shared/types.ts'
import { api } from '../api.ts'
import { isNodeLiveStatus } from '../store-events.ts'
import { hydrateTerminalSession } from './terminal-hydration.ts'
import {
  attachTerminalInput,
  focusTerminal,
  sendTerminalInput,
  type TerminalInputTarget,
} from './terminal-input.ts'
import { createTerminalResizeSync } from './terminal-resize.ts'
import {
  cancelPendingWrites,
  createTerminalSession,
  disposeSession,
  enqueueTerminalWrite,
  evictLruSessions,
  readTerminalTheme,
  resetTerminalSessionState,
  type TerminalSession,
} from './terminal-session.ts'
import { attachWebgl, detachWebgl } from './terminal-webgl.ts'

export interface TerminalViewProps {
  node: AgentNode | null
  presets?: CommandPreset[]
  projectRootDir?: string | null
  onTerminalData: (
    listener: (nodeId: string, data: string, endCharOffset: number) => void
  ) => () => void
  onNodeLifecycle: (listener: (nodeId: string, live: boolean | null) => void) => () => void
}

interface TerminalRefs {
  sessionsRef: RefObject<Map<string, TerminalSession>>
  activeIdRef: RefObject<string | null>
  activeWebglSessionRef: RefObject<TerminalSession | null>
  syncActiveSizeRef: RefObject<(() => void) | null>
  sendInputRef: RefObject<((data: string) => void) | null>
  lruClockRef: RefObject<number>
}

const resetForRehydrate = (session: TerminalSession) => {
  session.stale = false
  session.hydrated = false
  session.pendingChunks = []
  cancelPendingWrites(session)
  resetTerminalSessionState(session)
}

const useTerminalStream = (
  { sessionsRef, activeIdRef }: TerminalRefs,
  onTerminalData: TerminalViewProps['onTerminalData']
) => {
  useEffect(() => {
    return onTerminalData((id, data, endCharOffset) => {
      const session = sessionsRef.current.get(id)
      if (!session) return
      if (id !== activeIdRef.current) {
        if (session.hydrated) session.stale = true
        return
      }
      if (!session.hydrated) {
        session.pendingChunks.push({ data, endCharOffset })
        return
      }
      enqueueTerminalWrite(session, { data, endCharOffset })
    })
  }, [onTerminalData, sessionsRef, activeIdRef])
}

const useNodeLifecycleSync = (
  refs: TerminalRefs,
  onNodeLifecycle: TerminalViewProps['onNodeLifecycle']
) => {
  const { sessionsRef, activeIdRef, activeWebglSessionRef, syncActiveSizeRef } = refs
  useEffect(() => {
    return onNodeLifecycle((id, live) => {
      const session = sessionsRef.current.get(id)
      if (!session) return
      if (live === null) {
        disposeSession(session, activeWebglSessionRef)
        sessionsRef.current.delete(id)
        return
      }
      if (session.wasLive && !live) {
        session.term.write(TERMINAL_MODE_RESET)
      } else if (!session.wasLive && live) {
        session.lastSentCols = 0
        session.lastSentRows = 0
        if (id === activeIdRef.current && session.hydrated) {
          requestAnimationFrame(() => syncActiveSizeRef.current?.())
        }
      }
      session.wasLive = live
    })
  }, [onNodeLifecycle, sessionsRef, activeIdRef, activeWebglSessionRef, syncActiveSizeRef])
}

const useTerminalTheme = (sessionsRef: RefObject<Map<string, TerminalSession>>) => {
  useEffect(() => {
    const applyPalette = () => {
      const palette = readTerminalTheme()
      for (const session of sessionsRef.current.values()) {
        session.term.options.theme = palette
      }
    }
    applyPalette()
    const observer = new MutationObserver(applyPalette)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    })
    return () => observer.disconnect()
  }, [sessionsRef])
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
    void api.terminalResize(session.nodeId, cols, rows).catch(() => undefined)
  }
}

const observeComposition = (
  container: HTMLElement,
  nodeId: string,
  activeIdRef: RefObject<string | null>
) => {
  const onComposition = (composing: boolean) => () => {
    if (activeIdRef.current === nodeId) {
      void api.terminalComposing(nodeId, composing).catch(() => undefined)
    }
  }
  const onStart = onComposition(true)
  const onEnd = onComposition(false)
  container.addEventListener('compositionstart', onStart, true)
  container.addEventListener('compositionend', onEnd, true)
  return () => {
    container.removeEventListener('compositionstart', onStart, true)
    container.removeEventListener('compositionend', onEnd, true)
    void api.terminalComposing(nodeId, false).catch(() => undefined)
  }
}

interface ActiveTerminalBinding {
  nodeId: string
  session: TerminalSession
  refs: TerminalRefs
  sendInput: (data: string) => void
  syncHandle: () => void
  resizeSync: { dispose: () => void }
  stopObservingComposition: () => void
  cancelFrame: () => void
  disconnectObserver: () => void
}

const detachActiveTerminal = (binding: ActiveTerminalBinding) => {
  const { nodeId, session, refs, sendInput, syncHandle } = binding
  const { activeIdRef, activeWebglSessionRef, syncActiveSizeRef, sendInputRef } = refs
  binding.resizeSync.dispose()
  const buf = session.term.buffer.active
  session.wasAtBottom = buf.viewportY >= buf.baseY
  session.savedViewportY = buf.viewportY
  if (session.hydrated) session.stale = true
  if (activeIdRef.current === nodeId) activeIdRef.current = null
  if (sendInputRef.current === sendInput) sendInputRef.current = null
  detachWebgl(session, activeWebglSessionRef)
  if (syncActiveSizeRef.current === syncHandle) syncActiveSizeRef.current = null
  binding.stopObservingComposition()
  binding.cancelFrame()
  binding.disconnectObserver()
}

const getOrCreateSession = (nodeId: string, node: AgentNode | null, refs: TerminalRefs) => {
  const { sessionsRef, sendInputRef } = refs
  const existing = sessionsRef.current.get(nodeId)
  if (existing) return { session: existing, newlyCreated: false }
  const session = createTerminalSession(nodeId, isNodeLiveStatus(node ?? undefined), (data) =>
    sendInputRef.current?.(data)
  )
  sessionsRef.current.set(nodeId, session)
  return { session, newlyCreated: true }
}

const scheduleViewportRestore = (
  session: TerminalSession,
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
  })
  return () => cancelAnimationFrame(raf)
}

const attachActiveTerminal = (options: ActiveTerminalOptions) => {
  const { nodeId, node, container, refs, getTarget, getPresets, getProjectRootDir } = options
  const {
    sessionsRef,
    activeIdRef,
    activeWebglSessionRef,
    syncActiveSizeRef,
    sendInputRef,
    lruClockRef,
  } = refs
  const { session: current, newlyCreated } = getOrCreateSession(nodeId, node, refs)
  const isCurrent = () => sessionsRef.current.get(nodeId) === current
  let disposed = false
  const isActive = () => !disposed && activeIdRef.current === nodeId && isCurrent()
  const sendInput = (data: string) => sendTerminalInput(current, isCurrent, data)

  current.lastAccess = ++lruClockRef.current
  evictLruSessions(sessionsRef.current, nodeId, activeWebglSessionRef)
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
  const syncHandle = () => resizeSync.schedule(true)
  syncActiveSizeRef.current = syncHandle
  void attachWebgl(current, nodeId, { activeIdRef, activeWebglSessionRef, sessionsRef }, () =>
    resizeSync.schedule()
  )
  hydrateTerminalSession({
    session: current,
    container,
    isCurrent,
    isActive,
    onHydrated: () => {
      requestAnimationFrame(() => {
        if (!isActive()) return
        resizeSync.run(true)
        focusTerminal(current)
      })
    },
  })

  const stopObservingComposition = observeComposition(container, nodeId, activeIdRef)
  const cancelFrame = scheduleViewportRestore(current, isActive, resizeSync)
  const observer = new ResizeObserver(() => resizeSync.schedule())
  observer.observe(container)

  return () => {
    disposed = true
    detachActiveTerminal({
      nodeId,
      session: current,
      refs,
      sendInput,
      syncHandle,
      resizeSync,
      stopObservingComposition,
      cancelFrame,
      disconnectObserver: () => observer.disconnect(),
    })
  }
}

const TerminalViewComponent = ({
  node,
  presets,
  projectRootDir,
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
    lruClockRef: { current: 0 },
  }
  const refs = refsHolder.current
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
const isSameTerminalTarget = (a: AgentNode | null, b: AgentNode | null): boolean =>
  a === b ||
  (a?.id === b?.id &&
    a?.task_id === b?.task_id &&
    a?.cwd === b?.cwd &&
    a?.preset_id === b?.preset_id &&
    a?.startup_command === b?.startup_command)

export const TerminalView = memo(
  TerminalViewComponent,
  (prev, next) =>
    isSameTerminalTarget(prev.node, next.node) &&
    prev.onTerminalData === next.onTerminalData &&
    prev.onNodeLifecycle === next.onNodeLifecycle &&
    prev.presets === next.presets &&
    prev.projectRootDir === next.projectRootDir
)
