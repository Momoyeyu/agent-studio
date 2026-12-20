import { resolveImagePaste } from '../../../shared/image-paste.ts'
import { isKernelAnsweredTerminalReply } from '../../../shared/terminal.ts'
import type { ClipboardImageResult, CommandPreset } from '../../../shared/types.ts'
import { api } from '../api.ts'
import { isWKWebView } from '../bridge/web-engine.ts'
import { attachTerminalImeContext } from './ime-context.ts'
import type { TerminalSession } from './terminal-session.ts'
import {
  isKittyKeyboardActive,
  markShortcutKeyHandled,
  resetHandledShortcutTracker,
  resolveTerminalShortcut,
  shouldSuppressFollowUpKeyEvent,
  shouldSuppressTerminalMouseReport,
  shouldSuppressUnpairedKittyKeyup,
  trackTerminalKeydown,
} from './terminal-shortcuts.ts'

export interface TerminalInputTarget {
  taskId: string | null
  cwd: string | null
  presetId: string | null
  startupCommand: string | null
}

export interface TerminalInputOptions {
  session: TerminalSession
  isCurrent: () => boolean
  // True only while this session is the visible active terminal; async pastes are dropped otherwise
  // so clipboard text never lands in another node's PTY via the shared `onData` ref.
  isActive?: () => boolean
  getTarget: () => TerminalInputTarget | null
  getPresets: () => CommandPreset[] | undefined
  getProjectRootDir: () => string | null | undefined
  sendInput: (data: string) => void
}

export const focusTerminal = (session: TerminalSession) => {
  if (document.querySelector('[role="dialog"][data-state="open"]')) return
  session.term.focus()
}

// Keep the kernel composing watchdog alive during long compositions without an RPC per keystroke.
const COMPOSING_REFRESH_MS = 30_000
const CAPTURE = { capture: true }

export const observeTerminalComposition = (
  container: HTMLElement,
  nodeId: string,
  activeIdRef: { current: string | null }
) => {
  let composing = false
  let lastNotifiedAt = 0
  const notify = (next: boolean) => {
    lastNotifiedAt = next ? performance.now() : 0
    void api.terminalComposing(nodeId, next).catch(() => undefined)
  }
  const onStart = () => {
    if (activeIdRef.current !== nodeId) return
    // Ignore late composition updates delivered after focus already left the terminal (blur commit).
    const active = container.ownerDocument?.activeElement
    if (active && !container.contains(active)) return
    if (composing && performance.now() - lastNotifiedAt < COMPOSING_REFRESH_MS) return
    composing = true
    notify(true)
  }
  // Clear whenever this observer reported `true`, even if focus or the active node moved away
  // before `compositionend` arrived.
  const onEnd = () => {
    if (!composing) return
    composing = false
    notify(false)
  }
  // WKWebView can drop `compositionend` when the textarea blurs mid-composition (e.g. opening
  // Settings). A surviving composition re-arms via the next `compositionupdate`.
  const onFocusOut = (event: Event) => {
    const next = (event as FocusEvent).relatedTarget as Node | null
    if (next && typeof next.nodeType === 'number' && container.contains(next)) return
    onEnd()
  }
  container.addEventListener('compositionstart', onStart, CAPTURE)
  container.addEventListener('compositionupdate', onStart, CAPTURE)
  container.addEventListener('compositionend', onEnd, CAPTURE)
  container.addEventListener('focusout', onFocusOut, CAPTURE)
  return () => {
    container.removeEventListener('compositionstart', onStart, CAPTURE)
    container.removeEventListener('compositionupdate', onStart, CAPTURE)
    container.removeEventListener('compositionend', onEnd, CAPTURE)
    container.removeEventListener('focusout', onFocusOut, CAPTURE)
    composing = false
    void api.terminalComposing(nodeId, false).catch(() => undefined)
  }
}

export const sendTerminalInput = (
  session: TerminalSession,
  isCurrent: () => boolean,
  data: string
) => {
  if (session.hydrating || !isCurrent()) return
  // Kernel headless already answered Kitty/DA/XTVERSION/CPR directly at the PTY; forwarding
  // renderer replies would send conflicting flags or cursor positions twice.
  if (isKernelAnsweredTerminalReply(data)) return
  session.imeContext?.onTerminalData(data)
  void api.terminalInput(session.nodeId, data).catch(() => undefined)
}

const suppressLinkMouseReport = (session: TerminalSession) => {
  const screenElement = session.term.element?.querySelector('.xterm-screen')
  if (!screenElement) return
  // Registered after term.open() so Linkifier's own mousedown on `.xterm-screen` runs first;
  // stopping propagation here keeps `.xterm` MouseService from reporting link clicks to TUIs.
  screenElement.addEventListener('mousedown', (event) => {
    if (!(event instanceof MouseEvent)) return
    if (
      shouldSuppressTerminalMouseReport(event, {
        platform: api.platform,
        hoveringLink: screenElement.classList.contains('xterm-cursor-pointer'),
        mouseTrackingActive: session.term.modes.mouseTrackingMode !== 'none',
      })
    ) {
      event.preventDefault()
      event.stopPropagation()
      focusTerminal(session)
    }
  })
}

const readClipboardText = async (): Promise<string> => {
  // WKWebView silently rejects readText() from contextmenu and shows a blocking "Paste" menu from
  // keydown for cross-app clipboards, so read through the native host directly there.
  if (isWKWebView()) return (await api.readClipboardText().catch(() => '')) || ''
  // Chromium resolves "" for image-only clipboards (e.g. Win+Shift+S); fall back on denial/empty.
  const webText = navigator.clipboard?.readText
    ? await navigator.clipboard.readText().catch(() => '')
    : ''
  if (webText) return webText
  return (await api.readClipboardText().catch(() => '')) || ''
}

const createPasteClipboard = (options: TerminalInputOptions) => {
  const { session, isCurrent, isActive, getTarget, getPresets, getProjectRootDir, sendInput } =
    options
  const canPaste = () => (isActive ? isActive() : isCurrent())
  return async (fallbackData?: string, pasteOptions?: { imageOnly?: boolean }) => {
    if (!pasteOptions?.imageOnly) {
      const text = await readClipboardText()
      if (!canPaste()) return
      if (text) {
        session.term.paste(text)
        return
      }
    }
    const target = getTarget()
    const image = await api
      .readClipboardImage({ taskId: target?.taskId ?? null })
      .catch((): ClipboardImageResult => ({ hasImage: false }))
    if (!canPaste()) {
      if (image.hasImage && image.filePath) {
        void api.releaseClipboardImage({ filePath: image.filePath }).catch(() => undefined)
      }
      return
    }
    if (image.hasImage && image.filePath) {
      const preset = target
        ? getPresets()?.find((candidate) => candidate.id === target.presetId)
        : undefined
      const projectRootDir = getProjectRootDir()
      const action = resolveImagePaste({
        presetId: target?.presetId ?? null,
        basePresetId: preset?.base_preset_id ?? null,
        command: target?.startupCommand || preset?.command || null,
        platform: api.platform,
        kittyKeyboard: isKittyKeyboardActive(session.kitty.flags),
        imagePath: image.filePath,
        relativePath: image.relativePath,
        preferRelativePath: !projectRootDir || !target?.cwd || target.cwd === projectRootDir,
      })
      if (action.type === 'send') {
        sendInput(action.data)
        void api.releaseClipboardImage({ filePath: image.filePath }).catch(() => undefined)
        return
      }
      if (action.type === 'paste-text') {
        session.term.paste(action.text)
        return
      }
    }
    if (fallbackData) sendInput(fallbackData)
  }
}

export const attachTerminalInput = (options: TerminalInputOptions) => {
  const { session, sendInput } = options
  const { term } = session
  const mirrorContext = api.platform === 'darwin'
  const getKittyFlags = () => session.kitty.flags
  session.imeContext = isWKWebView()
    ? attachTerminalImeContext(term, mirrorContext, getKittyFlags, { deferredKeys: false })
    : attachTerminalImeContext(term, mirrorContext, getKittyFlags)
  suppressLinkMouseReport(session)

  const copySelection = () => {
    const selection = term.getSelection()
    const clipboard = navigator.clipboard
    if (!selection || !clipboard?.writeText) return
    // Keep the selection when the write fails (e.g. WKWebView denial) so the user can retry.
    void clipboard
      .writeText(selection)
      .then(() => term.clearSelection())
      .catch(() => undefined)
  }
  const pasteClipboard = createPasteClipboard(options)

  // Capture phase on host runs before xterm's bubble `contextmenu` on `term.element`, which on
  // macOS (`rightClickSelectsWord`) would otherwise select the clicked word first and turn a
  // no-selection right-click paste into a copy.
  session.host.addEventListener(
    'contextmenu',
    (event) => {
      if (term.modes.mouseTrackingMode !== 'none') return
      event.preventDefault()
      event.stopPropagation()
      if (term.hasSelection()) copySelection()
      else void pasteClipboard()
    },
    true
  )
  // Native Edit > Paste (menu.rs) can consume Cmd+V before JS keydown and dispatch only a DOM
  // `paste`. xterm stops propagation on `paste` and only pastes `getData('text/plain')`, so listen
  // in capture and defer to xterm whenever it would paste text (never double-paste); otherwise
  // (image-only clipboards, including apps that attach an empty text flavor) run image paste.
  session.host.addEventListener(
    'paste',
    (event) => {
      const data = event.clipboardData
      if (!data || data.getData('text/plain')) return
      event.preventDefault()
      event.stopPropagation()
      void pasteClipboard(undefined, { imageOnly: true })
    },
    true
  )
  term.textarea?.addEventListener('blur', () => {
    resetHandledShortcutTracker(session.handledKeys)
  })

  term.attachCustomKeyEventHandler((event) => {
    trackTerminalKeydown(event, session.handledKeys)
    if (shouldSuppressFollowUpKeyEvent(event, session.handledKeys)) {
      event.preventDefault()
      event.stopPropagation()
      return false
    }
    if (shouldSuppressUnpairedKittyKeyup(event, session.handledKeys, getKittyFlags())) {
      event.preventDefault()
      event.stopPropagation()
      return false
    }
    if (session.imeContext && !session.imeContext.handleKeyEvent(event)) {
      return false
    }
    const action = resolveTerminalShortcut(event, {
      platform: api.platform,
      hasSelection: term.hasSelection(),
      kittyFlags: session.kitty.flags,
    })
    if (action.type === 'passthrough') return true
    event.preventDefault()
    event.stopPropagation()
    markShortcutKeyHandled(event, session.handledKeys)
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
