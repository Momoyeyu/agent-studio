import { ClipboardAddon } from '@xterm/addon-clipboard'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { WebglAddon } from '@xterm/addon-webgl'
import { type ITheme, Terminal } from '@xterm/xterm'
import { useEffect, useRef } from 'react'
import { TERMINAL_MODE_RESET, TERMINAL_SESSION_RESET } from '../../../shared/terminal.ts'
import type { AgentNode } from '../../../shared/types.ts'
import { api } from '../api.ts'
import { attachTerminalImeContext, type TerminalImeContextHandle } from './ime-context.ts'

interface PendingChunk {
  data: string
  endOffset: number
}

interface WebglBinding {
  addon: WebglAddon
  lossSub: { dispose: () => void }
}

interface TerminalSession {
  term: Terminal
  fit: FitAddon
  host: HTMLDivElement
  webgl: WebglBinding | null
  webglRetries: number
  imeContext: TerminalImeContextHandle | null
  hydrated: boolean
  hydrating: boolean
  baseOffset: number
  pending: PendingChunk[]
  lastSentCols: number
  lastSentRows: number
  wasLive: boolean
  wasAtBottom: boolean
  savedViewportY: number
}

const isNodeLive = (node: AgentNode | undefined): boolean =>
  node?.status === 'starting' || node?.status === 'running' || node?.status === 'idle'

const readTerminalTheme = (): ITheme => {
  const styles = getComputedStyle(document.documentElement)
  const token = (name: string) => styles.getPropertyValue(name).trim() || undefined
  return {
    background: token('--as-bg-terminal'),
    foreground: token('--as-term-fg'),
    cursor: token('--as-term-cursor'),
    selectionBackground: token('--as-term-selection'),
    black: token('--as-term-black'),
    brightBlack: token('--as-term-bright-black'),
    red: token('--as-term-red'),
    brightRed: token('--as-term-red'),
    green: token('--as-term-green'),
    brightGreen: token('--as-term-green'),
    yellow: token('--as-term-yellow'),
    brightYellow: token('--as-term-yellow'),
    blue: token('--as-term-blue'),
    brightBlue: token('--as-term-blue'),
    magenta: token('--as-term-magenta'),
    brightMagenta: token('--as-term-magenta'),
    cyan: token('--as-term-cyan'),
    brightCyan: token('--as-term-cyan'),
    white: token('--as-term-white'),
    brightWhite: token('--as-term-white'),
  }
}

const writeWithDedup = (
  session: TerminalSession,
  chunk: PendingChunk,
  onSessionReset?: () => void
) => {
  if (chunk.endOffset <= session.baseOffset) return
  const startOffset = chunk.endOffset - chunk.data.length
  const skip = Math.max(0, session.baseOffset - startOffset)
  const slice = chunk.data.slice(skip)
  const resetIdx = slice.lastIndexOf(TERMINAL_SESSION_RESET)
  if (resetIdx !== -1) {
    session.term.reset()
    session.imeContext?.reset()
    session.lastSentCols = 0
    session.lastSentRows = 0
    session.wasAtBottom = true
    session.savedViewportY = 0
    const after = slice.slice(resetIdx + TERMINAL_SESSION_RESET.length)
    if (after) session.term.write(after)
    onSessionReset?.()
  } else if (slice) {
    session.term.write(slice)
  }
  session.baseOffset = chunk.endOffset
}

const detachWebgl = (
  session: TerminalSession,
  activeWebglSessionRef: { current: TerminalSession | null }
) => {
  const binding = session.webgl
  if (!binding) return
  session.webgl = null
  if (activeWebglSessionRef.current === session) {
    activeWebglSessionRef.current = null
  }
  try {
    binding.lossSub.dispose()
  } catch {
    // Ignore listener teardown errors.
  }
  try {
    binding.addon.dispose()
  } catch {
    // Ignore already-disposed WebGL addon.
  }
}

const attachWebgl = (
  session: TerminalSession,
  id: string,
  refs: {
    activeIdRef: { current: string | null }
    activeWebglSessionRef: { current: TerminalSession | null }
    sessionsRef: { current: Map<string, TerminalSession> }
  }
) => {
  if (session.webgl || !session.host.isConnected) return
  // Strictly keep at most 1 live WebGL2 context across the entire app so multi-agent
  // org trees never approach Chromium's 16-context limit or waste background GPU VRAM.
  if (refs.activeWebglSessionRef.current && refs.activeWebglSessionRef.current !== session) {
    detachWebgl(refs.activeWebglSessionRef.current, refs.activeWebglSessionRef)
  }
  try {
    const addon = new WebglAddon({ customGlyphs: true })
    const lossSub = addon.onContextLoss(() => {
      detachWebgl(session, refs.activeWebglSessionRef)
      if (
        refs.activeIdRef.current === id &&
        refs.sessionsRef.current.get(id) === session &&
        session.webglRetries < 2
      ) {
        session.webglRetries += 1
        requestAnimationFrame(() => {
          if (refs.activeIdRef.current === id && refs.sessionsRef.current.get(id) === session) {
            attachWebgl(session, id, refs)
          }
        })
      }
    })
    session.term.loadAddon(addon)
    session.webgl = { addon, lossSub }
    refs.activeWebglSessionRef.current = session
  } catch {
    // Fall back gracefully to xterm's built-in DOM renderer when WebGL2 is unavailable.
  }
}

export const TerminalView = ({
  nodeId,
  nodes,
  onTerminalData,
}: {
  nodeId: string | null
  nodes: AgentNode[]
  onTerminalData: (
    listener: (nodeId: string, data: string, endOffset: number) => void
  ) => () => void
}) => {
  const containerRef = useRef<HTMLDivElement>(null)
  const sessionsRef = useRef(new Map<string, TerminalSession>())
  const activeIdRef = useRef<string | null>(null)
  const activeWebglSessionRef = useRef<TerminalSession | null>(null)
  const nodesRef = useRef(nodes)
  const syncActiveSizeRef = useRef<(() => void) | null>(null)
  nodesRef.current = nodes

  useEffect(() => {
    return () => {
      for (const session of sessionsRef.current.values()) {
        session.imeContext?.dispose()
        session.imeContext = null
        detachWebgl(session, activeWebglSessionRef)
        session.term.dispose()
        session.host.remove()
      }
      sessionsRef.current.clear()
      activeWebglSessionRef.current = null
    }
  }, [])

  useEffect(() => {
    return onTerminalData((id, data, endOffset) => {
      const session = sessionsRef.current.get(id)
      if (!session) return
      if (!session.hydrated) {
        session.pending.push({ data, endOffset })
        return
      }
      writeWithDedup(session, { data, endOffset }, () => {
        if (id === activeIdRef.current) {
          requestAnimationFrame(() => syncActiveSizeRef.current?.())
        }
      })
    })
  }, [onTerminalData])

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
  }, [])

  useEffect(() => {
    const byId = new Map(nodes.map((n) => [n.id, n]))
    for (const [id, session] of sessionsRef.current) {
      const node = byId.get(id)
      if (!node) {
        session.imeContext?.dispose()
        session.imeContext = null
        detachWebgl(session, activeWebglSessionRef)
        session.term.dispose()
        session.host.remove()
        sessionsRef.current.delete(id)
        continue
      }
      const live = isNodeLive(node)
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
    }
  }, [nodes])

  useEffect(() => {
    const container = containerRef.current
    if (!container || !nodeId) return
    activeIdRef.current = nodeId

    let session = sessionsRef.current.get(nodeId)
    let newlyCreated = false
    if (!session) {
      newlyCreated = true
      const term = new Terminal({
        fontFamily: "'SF Mono', 'JetBrains Mono', Menlo, 'Cascadia Mono', Consolas, monospace",
        fontSize: 14,
        lineHeight: 1.45,
        cursorBlink: true,
        allowProposedApi: true,
        rescaleOverlappingGlyphs: true,
        scrollback: 5000,
        theme: readTerminalTheme(),
      })
      const fit = new FitAddon()
      term.loadAddon(fit)
      term.loadAddon(new ClipboardAddon())
      term.loadAddon(new WebLinksAddon())
      const host = document.createElement('div')
      host.style.width = '100%'
      host.style.height = '100%'

      const created: TerminalSession = {
        term,
        fit,
        host,
        webgl: null,
        webglRetries: 0,
        imeContext: null,
        hydrated: false,
        hydrating: false,
        baseOffset: 0,
        pending: [],
        lastSentCols: 0,
        lastSentRows: 0,
        wasLive: isNodeLive(nodesRef.current.find((n) => n.id === nodeId)),
        wasAtBottom: true,
        savedViewportY: 0,
      }
      term.onData((data) => {
        if (created.hydrating) return
        created.imeContext?.onTerminalData(data)
        void api.terminalInput(nodeId, data).catch(() => undefined)
      })
      session = created
      sessionsRef.current.set(nodeId, created)
    }

    const current = session
    current.webglRetries = 0
    // Mount host into the live DOM container BEFORE term.open(host) & attachWebgl so xterm
    // measures real metrics and renders straight to GPU on the active tab.
    container.replaceChildren(current.host)
    if (newlyCreated) {
      current.term.open(current.host)
      current.imeContext = attachTerminalImeContext(current.term, api.platform === 'darwin')
    }
    attachWebgl(current, nodeId, { activeIdRef, activeWebglSessionRef, sessionsRef })

    const syncSize = (forceResize = false) => {
      if (activeIdRef.current !== nodeId || !current.hydrated) return
      if (container.clientWidth === 0 || container.clientHeight === 0) return
      try {
        current.fit.fit()
        const { cols, rows } = current.term
        if (
          cols > 1 &&
          rows > 1 &&
          (forceResize || cols !== current.lastSentCols || rows !== current.lastSentRows)
        ) {
          current.lastSentCols = cols
          current.lastSentRows = rows
          void api.terminalResize(nodeId, cols, rows).catch(() => undefined)
        }
      } catch {
        // Host may be mid-layout.
      }
    }
    const syncHandle = () => syncSize(true)
    syncActiveSizeRef.current = syncHandle

    const drainPending = () => {
      const queued = current.pending
      current.pending = []
      for (const chunk of queued) {
        writeWithDedup(current, chunk, () => {
          if (activeIdRef.current === nodeId) {
            requestAnimationFrame(() => syncActiveSizeRef.current?.())
          }
        })
      }
    }

    if (!current.hydrated && !current.hydrating) {
      current.hydrating = true
      void api
        .terminalHistory(nodeId)
        .then((snapshot) => {
          if (sessionsRef.current.get(nodeId) !== current) return
          current.baseOffset = snapshot.total_chars
          if (snapshot.cols && snapshot.rows && snapshot.cols >= 2 && snapshot.rows >= 2) {
            // Hydrate serialized snapshots at the exact dimensions they were serialized for,
            // then fit & sync to the live viewport after pending chunks drain.
            current.term.resize(snapshot.cols, snapshot.rows)
          } else if (
            activeIdRef.current === nodeId &&
            container.clientWidth > 0 &&
            container.clientHeight > 0
          ) {
            try {
              current.fit.fit()
            } catch {
              // Host may be mid-layout.
            }
          }

          const finishHydration = () => {
            if (sessionsRef.current.get(nodeId) !== current) return
            current.hydrated = true
            current.hydrating = false
            drainPending()
            if (activeIdRef.current === nodeId) {
              requestAnimationFrame(() => {
                if (activeIdRef.current !== nodeId || sessionsRef.current.get(nodeId) !== current) {
                  return
                }
                syncSize(true)
                current.term.focus()
              })
            }
          }

          if (snapshot.data) {
            current.term.write(snapshot.data, finishHydration)
          } else {
            finishHydration()
          }
        })
        .catch(() => {
          if (sessionsRef.current.get(nodeId) !== current) return
          current.hydrated = true
          current.hydrating = false
          drainPending()
          if (activeIdRef.current === nodeId) {
            requestAnimationFrame(() => {
              if (activeIdRef.current !== nodeId || sessionsRef.current.get(nodeId) !== current) {
                return
              }
              syncSize(true)
              current.term.focus()
            })
          }
        })
    }

    const onCompositionStart = () => {
      if (activeIdRef.current === nodeId) {
        void api.terminalComposing(nodeId, true).catch(() => undefined)
      }
    }
    const onCompositionEnd = () => {
      if (activeIdRef.current === nodeId) {
        void api.terminalComposing(nodeId, false).catch(() => undefined)
      }
    }
    container.addEventListener('compositionstart', onCompositionStart, true)
    container.addEventListener('compositionend', onCompositionEnd, true)

    let raf: number | null = null
    if (current.hydrated) {
      raf = requestAnimationFrame(() => {
        raf = null
        if (activeIdRef.current !== nodeId || sessionsRef.current.get(nodeId) !== current) return
        syncSize()
        if (current.wasAtBottom) {
          current.term.scrollToBottom()
        } else {
          current.term.scrollToLine(current.savedViewportY)
        }
        current.term.focus()
      })
    }

    let resizeRaf: number | null = null
    const observer = new ResizeObserver(() => {
      if (resizeRaf !== null) cancelAnimationFrame(resizeRaf)
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = null
        syncSize()
      })
    })
    observer.observe(container)

    return () => {
      const buf = current.term.buffer.active
      current.wasAtBottom = buf.viewportY >= buf.baseY
      current.savedViewportY = buf.viewportY
      detachWebgl(current, activeWebglSessionRef)
      if (syncActiveSizeRef.current === syncHandle) {
        syncActiveSizeRef.current = null
      }
      container.removeEventListener('compositionstart', onCompositionStart, true)
      container.removeEventListener('compositionend', onCompositionEnd, true)
      void api.terminalComposing(nodeId, false).catch(() => undefined)
      if (raf !== null) cancelAnimationFrame(raf)
      if (resizeRaf !== null) cancelAnimationFrame(resizeRaf)
      observer.disconnect()
    }
  }, [nodeId])

  return (
    <div
      ref={containerRef}
      className="relative z-0 isolate h-full w-full overflow-hidden bg-terminal"
    />
  )
}
