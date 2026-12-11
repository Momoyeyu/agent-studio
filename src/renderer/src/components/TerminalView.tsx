import { ClipboardAddon } from '@xterm/addon-clipboard'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { WebglAddon } from '@xterm/addon-webgl'
import { type ITheme, Terminal } from '@xterm/xterm'
import { memo, useEffect, useRef } from 'react'
import { resolveImagePaste } from '../../../shared/image-paste.ts'
import { classifyExternalUrl } from '../../../shared/ipc.ts'
import {
  isKernelAnsweredTerminalReply,
  TERMINAL_MODE_RESET,
  TERMINAL_SESSION_RESET,
} from '../../../shared/terminal.ts'
import type { AgentNode, ClipboardImageResult, CommandPreset } from '../../../shared/types.ts'
import { api } from '../api.ts'
import { attachTerminalImeContext, type TerminalImeContextHandle } from './ime-context.ts'
import { createTerminalResizeSync, syncTerminalSize } from './terminal-resize.ts'
import {
  applyKittyKeyboardPop,
  applyKittyKeyboardPush,
  applyKittyKeyboardSet,
  buildKittyBufferRestoreSeq,
  createHandledShortcutTracker,
  createKittyKeyboardState,
  type HandledShortcutTracker,
  isKittyKeyboardActive,
  type KittyKeyboardState,
  markShortcutKeyHandled,
  resetHandledShortcutTracker,
  resetKittyKeyboardState,
  resolveTerminalShortcut,
  restoreKittyKeyboardState,
  shouldSuppressFollowUpKeyEvent,
  shouldSuppressTerminalMouseReport,
  swapKittyKeyboardBuffer,
  TERMINAL_LINK_URL_RE,
} from './terminal-shortcuts.ts'

interface PendingChunk {
  data: string
  endCharOffset: number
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
  kitty: KittyKeyboardState
  handledKeys: HandledShortcutTracker
  hydrated: boolean
  hydrating: boolean
  stale: boolean
  lastAccess: number
  consumedCharOffset: number
  pendingChunks: PendingChunk[]
  lastSentCols: number
  lastSentRows: number
  wasLive: boolean
  wasAtBottom: boolean
  savedViewportY: number
}

const MAX_CACHED_SESSIONS = 6

const isNodeLive = (node: AgentNode | undefined): boolean =>
  node?.status === 'starting' || node?.status === 'running' || node?.status === 'idle'

const areTerminalNodesEqual = (prev: AgentNode[], next: AgentNode[]): boolean => {
  if (prev === next) return true
  if (prev.length !== next.length) return false
  const prevNodesById = new Map<string, AgentNode>()
  for (const node of prev) prevNodesById.set(node.id, node)
  for (const node of next) {
    const before = prevNodesById.get(node.id)
    if (
      !before ||
      isNodeLive(before) !== isNodeLive(node) ||
      before.preset_id !== node.preset_id ||
      before.startup_command !== node.startup_command ||
      before.cwd !== node.cwd ||
      before.task_id !== node.task_id
    ) {
      return false
    }
  }
  return true
}

const focusTerminal = (term: Terminal) => {
  if (document.querySelector('[role="dialog"][data-state="open"]')) return
  term.focus()
}

const readCsiNumber = (param: number | number[] | undefined, fallback: number): number => {
  if (typeof param === 'number') return param
  if (Array.isArray(param)) return param[0] ?? fallback
  return fallback
}

export const readTerminalTheme = (): ITheme => {
  const styles = getComputedStyle(document.documentElement)
  const token = (name: string) => styles.getPropertyValue(name).trim() || undefined
  return {
    background: token('--as-bg-terminal'),
    foreground: token('--as-term-fg'),
    cursor: token('--as-term-cursor'),
    selectionBackground: token('--as-term-selection'),
    black: token('--as-term-black'),
    red: token('--as-term-red'),
    green: token('--as-term-green'),
    yellow: token('--as-term-yellow'),
    blue: token('--as-term-blue'),
    magenta: token('--as-term-magenta'),
    cyan: token('--as-term-cyan'),
    white: token('--as-term-white'),
    brightBlack: token('--as-term-bright-black'),
    brightRed: token('--as-term-bright-red'),
    brightGreen: token('--as-term-bright-green'),
    brightYellow: token('--as-term-bright-yellow'),
    brightBlue: token('--as-term-bright-blue'),
    brightMagenta: token('--as-term-bright-magenta'),
    brightCyan: token('--as-term-bright-cyan'),
    brightWhite: token('--as-term-bright-white'),
  }
}

const writeWithDedup = (session: TerminalSession, chunk: PendingChunk) => {
  if (chunk.endCharOffset <= session.consumedCharOffset) return
  const startCharOffset = chunk.endCharOffset - chunk.data.length
  const skipChars = Math.max(0, session.consumedCharOffset - startCharOffset)
  const remaining = chunk.data.slice(skipChars)
  const resetIndex = remaining.lastIndexOf(TERMINAL_SESSION_RESET)
  if (resetIndex !== -1) {
    session.term.reset()
    session.imeContext?.reset()
    resetKittyKeyboardState(session.kitty)
    resetHandledShortcutTracker(session.handledKeys)
    session.lastSentCols = 0
    session.lastSentRows = 0
    session.wasAtBottom = true
    session.savedViewportY = 0
    const afterReset = remaining.slice(resetIndex + TERMINAL_SESSION_RESET.length)
    if (afterReset) session.term.write(afterReset)
  } else if (remaining) {
    session.term.write(remaining)
  }
  session.consumedCharOffset = chunk.endCharOffset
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
  },
  onAttached: () => void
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
            attachWebgl(session, id, refs, onAttached)
          }
        })
      }
    })
    session.term.loadAddon(addon)
    session.webgl = { addon, lossSub }
    refs.activeWebglSessionRef.current = session
    onAttached()
  } catch {
    // Fall back gracefully to xterm's built-in DOM renderer when WebGL2 is unavailable.
  }
}

const disposeSession = (
  session: TerminalSession,
  activeWebglSessionRef: { current: TerminalSession | null }
) => {
  session.imeContext?.dispose()
  session.imeContext = null
  detachWebgl(session, activeWebglSessionRef)
  session.term.dispose()
  session.host.remove()
}

const evictLruSessions = (
  sessions: Map<string, TerminalSession>,
  activeId: string | null,
  activeWebglSessionRef: { current: TerminalSession | null }
) => {
  while (sessions.size > MAX_CACHED_SESSIONS) {
    let oldestId: string | null = null
    let oldestAccess = Number.POSITIVE_INFINITY
    for (const [id, candidate] of sessions) {
      if (id === activeId) continue
      if (candidate.lastAccess < oldestAccess) {
        oldestAccess = candidate.lastAccess
        oldestId = id
      }
    }
    if (!oldestId) break
    const victim = sessions.get(oldestId)
    sessions.delete(oldestId)
    if (victim) disposeSession(victim, activeWebglSessionRef)
  }
}

export interface TerminalViewProps {
  nodeId: string | null
  nodes: AgentNode[]
  presets?: CommandPreset[]
  projectRootDir?: string | null
  onTerminalData: (
    listener: (nodeId: string, data: string, endCharOffset: number) => void
  ) => () => void
}

const TerminalViewComponent = ({
  nodeId,
  nodes,
  presets,
  projectRootDir,
  onTerminalData,
}: TerminalViewProps) => {
  const containerRef = useRef<HTMLDivElement>(null)
  const sessionsRef = useRef(new Map<string, TerminalSession>())
  const activeIdRef = useRef<string | null>(null)
  const activeWebglSessionRef = useRef<TerminalSession | null>(null)
  const lruClockRef = useRef(0)
  const nodesRef = useRef(nodes)
  const presetsRef = useRef(presets)
  const projectRootDirRef = useRef(projectRootDir)
  const syncActiveSizeRef = useRef<(() => void) | null>(null)
  nodesRef.current = nodes
  presetsRef.current = presets
  projectRootDirRef.current = projectRootDir

  useEffect(() => {
    return () => {
      activeIdRef.current = null
      void api.setActiveTerminal(null).catch(() => undefined)
      for (const session of sessionsRef.current.values()) {
        disposeSession(session, activeWebglSessionRef)
      }
      sessionsRef.current.clear()
      activeWebglSessionRef.current = null
    }
  }, [])

  useEffect(() => {
    return onTerminalData((id, data, endCharOffset) => {
      if (id !== activeIdRef.current) {
        const hidden = sessionsRef.current.get(id)
        if (hidden?.hydrated) hidden.stale = true
        return
      }
      const session = sessionsRef.current.get(id)
      if (!session) return
      if (!session.hydrated) {
        session.pendingChunks.push({ data, endCharOffset })
        return
      }
      writeWithDedup(session, { data, endCharOffset })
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
    const nodesById = new Map(nodes.map((node) => [node.id, node]))
    for (const [id, session] of sessionsRef.current) {
      const node = nodesById.get(id)
      if (!node) {
        disposeSession(session, activeWebglSessionRef)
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
    void api.setActiveTerminal(nodeId).catch(() => undefined)

    let session = sessionsRef.current.get(nodeId)
    let newlyCreated = false
    if (!session) {
      newlyCreated = true
      const openLink = (uri: string) => {
        if (!classifyExternalUrl(uri)) return
        void api.openExternal(uri).catch(() => undefined)
      }
      const term = new Terminal({
        fontFamily: "'SF Mono', 'JetBrains Mono', Menlo, 'Cascadia Mono', Consolas, monospace",
        fontSize: 14,
        lineHeight: 1.45,
        cursorBlink: true,
        allowProposedApi: true,
        rescaleOverlappingGlyphs: true,
        scrollback: 5000,
        macOptionIsMeta: true,
        macOptionClickForcesSelection: api.platform === 'darwin',
        vtExtensions: { kittyKeyboard: true },
        linkHandler: {
          activate: (_event, uri) => openLink(uri),
          allowNonHttpProtocols: true,
        },
        theme: readTerminalTheme(),
      })
      const fit = new FitAddon()
      term.loadAddon(fit)
      term.loadAddon(new ClipboardAddon())
      term.loadAddon(
        new WebLinksAddon((_event, uri) => openLink(uri), { urlRegex: TERMINAL_LINK_URL_RE })
      )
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
        kitty: createKittyKeyboardState(),
        handledKeys: createHandledShortcutTracker(),
        hydrated: false,
        hydrating: false,
        stale: false,
        lastAccess: 0,
        consumedCharOffset: 0,
        pendingChunks: [],
        lastSentCols: 0,
        lastSentRows: 0,
        wasLive: isNodeLive(nodesRef.current.find((node) => node.id === nodeId)),
        wasAtBottom: true,
        savedViewportY: 0,
      }
      term.onData((data) => sendInput(data))
      // Observe Kitty keyboard mode changes without consuming them (return false so
      // InputHandler updates xterm's own encoder state alongside ours).
      term.parser.registerCsiHandler({ prefix: '>', final: 'u' }, (params) => {
        applyKittyKeyboardPush(
          created.kitty,
          readCsiNumber(params[0], 0),
          term.buffer.active.type === 'alternate'
        )
        return false
      })
      term.parser.registerCsiHandler({ prefix: '<', final: 'u' }, (params) => {
        applyKittyKeyboardPop(
          created.kitty,
          readCsiNumber(params[0], 1),
          term.buffer.active.type === 'alternate'
        )
        return false
      })
      term.parser.registerCsiHandler({ prefix: '=', final: 'u' }, (params) => {
        applyKittyKeyboardSet(
          created.kitty,
          readCsiNumber(params[0], 0),
          readCsiNumber(params[1], 1)
        )
        return false
      })
      const onAltBufferSwitch = (toAlt: boolean) => (params: (number | number[])[]) => {
        const isAlt = term.buffer.active.type === 'alternate'
        for (const param of params) {
          const decPrivateMode = readCsiNumber(param, 0)
          if (decPrivateMode === 47 || decPrivateMode === 1047 || decPrivateMode === 1049) {
            swapKittyKeyboardBuffer(created.kitty, toAlt, isAlt)
            break
          }
        }
        return false
      }
      term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, onAltBufferSwitch(true))
      term.parser.registerCsiHandler({ prefix: '?', final: 'l' }, onAltBufferSwitch(false))
      session = created
      sessionsRef.current.set(nodeId, created)
    }

    const current = session
    current.lastAccess = ++lruClockRef.current
    evictLruSessions(sessionsRef.current, nodeId, activeWebglSessionRef)
    // Hidden sessions miss live frames while unsubscribed; rehydrate the exact screen & Kitty state.
    if (current.stale && !current.hydrating) {
      current.stale = false
      current.hydrated = false
      current.pendingChunks = []
      current.term.reset()
      current.imeContext?.reset()
      resetKittyKeyboardState(current.kitty)
      resetHandledShortcutTracker(current.handledKeys)
      current.lastSentCols = 0
      current.lastSentRows = 0
    }
    const sendInput = (data: string) => {
      if (current.hydrating || sessionsRef.current.get(nodeId) !== current) return
      // Kernel headless already answered Kitty/DA/XTVERSION/CPR directly at the PTY; forwarding
      // renderer replies would send conflicting flags or cursor positions twice.
      if (isKernelAnsweredTerminalReply(data)) return
      current.imeContext?.onTerminalData(data)
      void api.terminalInput(nodeId, data).catch(() => undefined)
    }
    current.webglRetries = 0
    // Mount host into the live DOM container BEFORE term.open(host) & attachWebgl so xterm
    // measures real metrics and renders straight to GPU on the active tab.
    container.replaceChildren(current.host)
    if (newlyCreated) {
      current.term.open(current.host)
      current.imeContext = attachTerminalImeContext(
        current.term,
        api.platform === 'darwin',
        () => current.kitty.flags
      )
      const screenElement = current.term.element?.querySelector('.xterm-screen')
      if (screenElement) {
        // Registered after term.open() so Linkifier's own mousedown on `.xterm-screen` runs first;
        // stopping propagation here keeps `.xterm` MouseService from reporting link clicks to TUIs.
        screenElement.addEventListener('mousedown', (event) => {
          if (!(event instanceof MouseEvent)) return
          if (
            shouldSuppressTerminalMouseReport(event, {
              platform: api.platform,
              hoveringLink: screenElement.classList.contains('xterm-cursor-pointer'),
              mouseTrackingActive: current.term.modes.mouseTrackingMode !== 'none',
            })
          ) {
            event.preventDefault()
            event.stopPropagation()
            focusTerminal(current.term)
          }
        })
      }
      const copySelection = () => {
        const selection = current.term.getSelection()
        if (!selection) return
        navigator.clipboard?.writeText(selection).catch(() => undefined)
        current.term.clearSelection()
      }
      const pasteClipboard = async (fallbackData?: string) => {
        // Image-only clipboards (e.g. Win+Shift+S / macOS screenshots) reject readText() on Chromium.
        const text = navigator.clipboard?.readText
          ? await navigator.clipboard.readText().catch(() => '')
          : ''
        if (sessionsRef.current.get(nodeId) !== current) return
        if (text) {
          current.term.paste(text)
          return
        }
        const node = nodesRef.current.find((candidate) => candidate.id === nodeId)
        const image = await api
          .readClipboardImage({ taskId: node?.task_id ?? null })
          .catch((): ClipboardImageResult => ({ hasImage: false }))
        if (sessionsRef.current.get(nodeId) !== current) return
        if (image.hasImage && image.filePath) {
          const preset = node
            ? presetsRef.current?.find((candidate) => candidate.id === node.preset_id)
            : undefined
          const projectRootDir = projectRootDirRef.current
          const action = resolveImagePaste({
            presetId: node?.preset_id ?? null,
            basePresetId: preset?.base_preset_id ?? null,
            command: node?.startup_command || preset?.command || null,
            platform: api.platform,
            kittyKeyboard: isKittyKeyboardActive(current.kitty.flags),
            imagePath: image.filePath,
            relativePath: image.relativePath,
            preferRelativePath: !projectRootDir || !node?.cwd || node.cwd === projectRootDir,
          })
          if (action.type === 'send') {
            sendInput(action.data)
            void api.releaseClipboardImage({ filePath: image.filePath }).catch(() => undefined)
            return
          }
          if (action.type === 'paste-text') {
            current.term.paste(action.text)
            return
          }
        }
        if (fallbackData) sendInput(fallbackData)
      }
      current.host.addEventListener('contextmenu', (event) => {
        if (current.term.modes.mouseTrackingMode !== 'none') return
        event.preventDefault()
        if (current.term.hasSelection()) copySelection()
        else void pasteClipboard()
      })
      current.term.textarea?.addEventListener('blur', () => {
        resetHandledShortcutTracker(current.handledKeys)
      })
      current.term.attachCustomKeyEventHandler((event) => {
        if (shouldSuppressFollowUpKeyEvent(event, current.handledKeys)) {
          event.preventDefault()
          event.stopPropagation()
          return false
        }
        if (current.imeContext && !current.imeContext.handleKeyEvent(event)) {
          return false
        }
        const action = resolveTerminalShortcut(event, {
          platform: api.platform,
          hasSelection: current.term.hasSelection(),
          kittyFlags: current.kitty.flags,
        })
        if (action.type === 'passthrough') return true
        event.preventDefault()
        event.stopPropagation()
        markShortcutKeyHandled(event, current.handledKeys)
        if (action.type === 'copy') {
          copySelection()
        } else if (action.type === 'paste') {
          void pasteClipboard()
        } else if (action.type === 'paste-or-ctrl-v') {
          void pasteClipboard(action.fallbackData)
        } else if (action.type === 'send') {
          sendInput(action.data)
        }
        return false
      })
    }
    const resizeSync = createTerminalResizeSync({
      container,
      term: current.term,
      fit: current.fit,
      isActive: () =>
        !disposed &&
        current.hydrated &&
        activeIdRef.current === nodeId &&
        sessionsRef.current.get(nodeId) === current,
      onResize: (cols, rows, force) => {
        if (
          cols > 1 &&
          rows > 1 &&
          (force || cols !== current.lastSentCols || rows !== current.lastSentRows)
        ) {
          current.lastSentCols = cols
          current.lastSentRows = rows
          void api.terminalResize(nodeId, cols, rows).catch(() => undefined)
        }
      },
    })
    let disposed = false
    attachWebgl(current, nodeId, { activeIdRef, activeWebglSessionRef, sessionsRef }, () =>
      resizeSync.schedule()
    )
    const syncHandle = () => resizeSync.schedule(true)
    syncActiveSizeRef.current = syncHandle

    const drainPendingChunks = () => {
      const pendingChunks = current.pendingChunks
      current.pendingChunks = []
      for (const chunk of pendingChunks) {
        writeWithDedup(current, chunk)
      }
    }

    if (!current.hydrated && !current.hydrating) {
      current.hydrating = true
      void api
        .terminalHistory(nodeId)
        .then((terminalSnapshot) => {
          if (sessionsRef.current.get(nodeId) !== current) return
          current.consumedCharOffset = terminalSnapshot.total_chars
          if (
            terminalSnapshot.cols &&
            terminalSnapshot.rows &&
            terminalSnapshot.cols >= 2 &&
            terminalSnapshot.rows >= 2
          ) {
            // Hydrate serialized snapshots at the exact dimensions they were serialized for,
            // then fit & sync to the live viewport after pending chunks drain.
            current.term.resize(terminalSnapshot.cols, terminalSnapshot.rows)
          } else if (activeIdRef.current === nodeId) {
            syncTerminalSize({ container, term: current.term, fit: current.fit })
          }

          const kittyState = terminalSnapshot.kitty_state
          const finishHydration = () => {
            if (sessionsRef.current.get(nodeId) !== current) return
            if (kittyState) {
              const isAlt = current.term.buffer.active.type === 'alternate'
              let seq = ''
              if (kittyState.alt_active && !isAlt) seq += '\u001b[?1049h'
              else if (!kittyState.alt_active && isAlt) seq += '\u001b[?1049l'
              seq += kittyState.alt_active
                ? buildKittyBufferRestoreSeq(kittyState.alt_flags, kittyState.alt_stack)
                : buildKittyBufferRestoreSeq(kittyState.main_flags, kittyState.main_stack)
              current.term.write(seq, () => {
                if (sessionsRef.current.get(nodeId) === current) {
                  restoreKittyKeyboardState(current.kitty, kittyState)
                }
              })
            } else if (
              typeof terminalSnapshot.kitty_flags === 'number' &&
              current.kitty.flags !== terminalSnapshot.kitty_flags
            ) {
              current.term.write(`\u001b[=${terminalSnapshot.kitty_flags};1u`)
            }
            current.hydrated = true
            current.hydrating = false
            drainPendingChunks()
            if (activeIdRef.current === nodeId) {
              requestAnimationFrame(() => {
                if (activeIdRef.current !== nodeId || sessionsRef.current.get(nodeId) !== current) {
                  return
                }
                resizeSync.run(true)
                focusTerminal(current.term)
              })
            }
          }

          // Seed main-screen Kitty flags/stack while still on the normal buffer so that if the
          // serialized snapshot enters alt-screen (?1049h), xterm's own encoder saves mainFlags
          // and restores them when the CLI later exits alt-screen.
          const mainSeed = kittyState
            ? buildKittyBufferRestoreSeq(kittyState.main_flags, kittyState.main_stack)
            : ''
          if (terminalSnapshot.data || mainSeed) {
            current.term.write(`${mainSeed}${terminalSnapshot.data}`, finishHydration)
          } else {
            finishHydration()
          }
        })
        .catch(() => {
          if (sessionsRef.current.get(nodeId) !== current) return
          current.hydrated = true
          current.hydrating = false
          drainPendingChunks()
          if (activeIdRef.current === nodeId) {
            requestAnimationFrame(() => {
              if (activeIdRef.current !== nodeId || sessionsRef.current.get(nodeId) !== current) {
                return
              }
              resizeSync.run(true)
              focusTerminal(current.term)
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
        resizeSync.run()
        if (current.wasAtBottom) {
          current.term.scrollToBottom()
        } else {
          current.term.scrollToLine(current.savedViewportY)
        }
        focusTerminal(current.term)
      })
    }

    const observer = new ResizeObserver(() => resizeSync.schedule())
    observer.observe(container)

    return () => {
      disposed = true
      resizeSync.dispose()
      const buf = current.term.buffer.active
      current.wasAtBottom = buf.viewportY >= buf.baseY
      current.savedViewportY = buf.viewportY
      if (current.hydrated) current.stale = true
      if (activeIdRef.current === nodeId) activeIdRef.current = null
      detachWebgl(current, activeWebglSessionRef)
      if (syncActiveSizeRef.current === syncHandle) {
        syncActiveSizeRef.current = null
      }
      container.removeEventListener('compositionstart', onCompositionStart, true)
      container.removeEventListener('compositionend', onCompositionEnd, true)
      void api.terminalComposing(nodeId, false).catch(() => undefined)
      if (raf !== null) cancelAnimationFrame(raf)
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

export const TerminalView = memo(
  TerminalViewComponent,
  (prev, next) =>
    prev.nodeId === next.nodeId &&
    prev.onTerminalData === next.onTerminalData &&
    prev.presets === next.presets &&
    prev.projectRootDir === next.projectRootDir &&
    areTerminalNodesEqual(prev.nodes, next.nodes)
)
