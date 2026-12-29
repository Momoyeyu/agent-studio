import { ClipboardAddon } from '@xterm/addon-clipboard'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { type ITheme, Terminal } from '@xterm/xterm'
import { classifyExternalUrl } from '../../../shared/ipc.ts'
import type { AgentNode } from '../../../shared/types.ts'
import { api } from '../api.ts'
import type { TerminalImeContextHandle } from './ime-context.ts'
import { TERMINAL_FONT_FAMILY } from './terminal-font.ts'
import { dropRepeatedIdleFrames } from './terminal-idle-frames.ts'
import {
  applyKittyKeyboardPop,
  applyKittyKeyboardPush,
  applyKittyKeyboardSet,
  createHandledShortcutTracker,
  createKittyKeyboardState,
  type HandledShortcutTracker,
  type KittyKeyboardState,
  resetHandledShortcutTracker,
  resetKittyKeyboardState,
  shouldActivateTerminalLink,
  swapKittyKeyboardBuffer,
  TERMINAL_LINK_URL_RE,
} from './terminal-shortcuts.ts'
import { detachWebgl, type WebglBinding } from './terminal-webgl.ts'
import { syncTerminalBootId, takeNewChunkText, writeTerminalBatch } from './terminal-write-batch.ts'

export interface PendingChunk {
  data: string
  endCharOffset: number
}

export interface TerminalSession {
  nodeId: string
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
  bootId: string | null
  consumedCharOffset: number
  queuedEndOffset: number
  pendingChunks: PendingChunk[]
  writeChunks: string[]
  writeRafId: number | null
  lastSentCols: number
  lastSentRows: number
  lastSettledReported: boolean
  wasLive: boolean
  wasAtBottom: boolean
  savedViewportY: number
  recoveryResetPending: boolean
  shouldDeferReset: (() => boolean) | null
  lastIdleFrame: string | null
}

export const MAX_CACHED_SESSIONS = 6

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

export const observeTerminalTheme = (apply: (palette: ITheme) => void) => {
  const observer = new MutationObserver(() => apply(readTerminalTheme()))
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  return () => observer.disconnect()
}

const registerKittyParserHandlers = (session: TerminalSession) => {
  const { term, kitty } = session
  const isAlt = () => term.buffer.active.type === 'alternate'
  // Return false so xterm's InputHandler updates its own Kitty encoder state alongside ours.
  term.parser.registerCsiHandler({ prefix: '>', final: 'u' }, (params) => {
    applyKittyKeyboardPush(kitty, readCsiNumber(params[0], 0), isAlt())
    return false
  })
  term.parser.registerCsiHandler({ prefix: '<', final: 'u' }, (params) => {
    applyKittyKeyboardPop(kitty, readCsiNumber(params[0], 1), isAlt())
    return false
  })
  term.parser.registerCsiHandler({ prefix: '=', final: 'u' }, (params) => {
    applyKittyKeyboardSet(kitty, readCsiNumber(params[0], 0), readCsiNumber(params[1], 1))
    return false
  })
  const onAltBufferSwitch = (toAlt: boolean) => (params: (number | number[])[]) => {
    for (const param of params) {
      const mode = readCsiNumber(param, 0)
      if (mode === 47 || mode === 1047 || mode === 1049) {
        swapKittyKeyboardBuffer(kitty, toAlt, isAlt())
        break
      }
    }
    return false
  }
  term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, onAltBufferSwitch(true))
  term.parser.registerCsiHandler({ prefix: '?', final: 'l' }, onAltBufferSwitch(false))
}

export const createTerminalSession = (nodeId: string, isLive: boolean): TerminalSession => {
  const openLink = (uri: string) => {
    if (!classifyExternalUrl(uri)) return
    void api.openExternal(uri).catch(() => undefined)
  }
  const activateLink = (event: MouseEvent, uri: string) => {
    if (!shouldActivateTerminalLink(event)) return
    openLink(uri)
  }
  const term = new Terminal({
    fontFamily: TERMINAL_FONT_FAMILY,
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
      activate: activateLink,
      allowNonHttpProtocols: true,
    },
    theme: readTerminalTheme(),
  })
  const fit = new FitAddon()
  term.loadAddon(fit)
  term.loadAddon(new ClipboardAddon())
  term.loadAddon(new WebLinksAddon(activateLink, { urlRegex: TERMINAL_LINK_URL_RE }))
  const host = document.createElement('div')
  host.style.width = '100%'
  host.style.height = '100%'

  const session: TerminalSession = {
    nodeId,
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
    bootId: null,
    consumedCharOffset: 0,
    queuedEndOffset: 0,
    pendingChunks: [],
    writeChunks: [],
    writeRafId: null,
    lastSentCols: 0,
    lastSentRows: 0,
    lastSettledReported: true,
    wasLive: isLive,
    wasAtBottom: true,
    savedViewportY: 0,
    recoveryResetPending: false,
    shouldDeferReset: null,
    lastIdleFrame: null,
  }
  registerKittyParserHandlers(session)
  term.onResize(() => {
    session.lastIdleFrame = null
  })
  return session
}

export const resetTerminalSessionState = (session: TerminalSession) => {
  session.term.reset()
  session.imeContext?.reset()
  resetKittyKeyboardState(session.kitty)
  resetHandledShortcutTracker(session.handledKeys)
  session.lastSentCols = 0
  session.lastSentRows = 0
  session.wasAtBottom = true
  session.savedViewportY = 0
  session.recoveryResetPending = false
  session.lastIdleFrame = null
}

// Keep the current frame on screen until hydrateTerminalSession paints the fresh snapshot.
export const resetForRehydrate = (session: TerminalSession) => {
  session.stale = false
  session.hydrated = false
  session.pendingChunks = []
  session.consumedCharOffset = 0
  cancelPendingWrites(session)
  session.recoveryResetPending = false
  session.lastIdleFrame = null
}

export const syncSessionBoot = (session: TerminalSession, bootId: string | undefined): boolean => {
  const hadOffsets = session.hydrated && session.queuedEndOffset > 0
  const rebooted = syncTerminalBootId(session, bootId)
  if (!rebooted || !hadOffsets) return false
  resetForRehydrate(session)
  return true
}

export const isSameTerminalTarget = (a: AgentNode | null, b: AgentNode | null): boolean =>
  a === b ||
  (a?.id === b?.id &&
    a?.task_id === b?.task_id &&
    a?.cwd === b?.cwd &&
    a?.preset_id === b?.preset_id &&
    a?.startup_command === b?.startup_command)

const writeBatch = (session: TerminalSession, batch: string) => {
  writeTerminalBatch(
    session,
    batch,
    () => resetTerminalSessionState(session),
    (data) => {
      const kept = dropRepeatedIdleFrames(session, data)
      if (kept) session.term.write(kept)
    }
  )
}

export const flushTerminalWrites = (session: TerminalSession) => {
  if (session.writeRafId !== null) {
    cancelAnimationFrame(session.writeRafId)
    session.writeRafId = null
  }
  if (session.writeChunks.length === 0) return
  const batch = session.writeChunks.join('')
  session.writeChunks = []
  session.consumedCharOffset = session.queuedEndOffset
  writeBatch(session, batch)
}

// Write through immediately when idle (zero added input-echo latency); once a frame has
// pending follow-up chunks, coalesce them into a single xterm write per animation frame
// so a 5000-line burst doesn't run string scans and parser writes once per WS message.
export const enqueueTerminalWrite = (session: TerminalSession, chunk: PendingChunk) => {
  const data = takeNewChunkText(session, chunk)
  if (!data) return
  if (session.writeRafId === null && session.writeChunks.length === 0) {
    session.consumedCharOffset = session.queuedEndOffset
    writeBatch(session, data)
  } else {
    session.writeChunks.push(data)
  }
  session.writeRafId ??= requestAnimationFrame(() => flushTerminalWrites(session))
}

export const drainPendingChunks = (session: TerminalSession) => {
  const pending = session.pendingChunks
  session.pendingChunks = []
  for (const chunk of pending) {
    const data = takeNewChunkText(session, chunk)
    if (data) session.writeChunks.push(data)
  }
  flushTerminalWrites(session)
}

export const cancelPendingWrites = (session: TerminalSession) => {
  if (session.writeRafId !== null) {
    cancelAnimationFrame(session.writeRafId)
    session.writeRafId = null
  }
  session.writeChunks = []
  session.queuedEndOffset = session.consumedCharOffset
}

export const disposeSession = (
  session: TerminalSession,
  activeWebglSessionRef: { current: TerminalSession | null }
) => {
  cancelPendingWrites(session)
  session.imeContext?.dispose()
  session.imeContext = null
  detachWebgl(session, activeWebglSessionRef)
  session.term.dispose()
  session.host.remove()
}

export const evictLruSessions = (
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
