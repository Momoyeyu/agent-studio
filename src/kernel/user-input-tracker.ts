import {
  isBackspaceSeq,
  isCtrlEnterSeq,
  isCtrlNSeq,
  isCtrlSSeq,
  isCtrlXSeq,
  isCtrlXSubmitSeq,
  isDraftClearControlSeq,
  isForwardDeleteSeq,
  isKittyKeyReleaseSeq,
  isModifiedNewlineSeq,
  isSubmitEnterSeq,
  isTerminalProtocolReply,
  stripTerminalInputControls,
} from '../shared/terminal.ts'
import {
  clearComposing,
  clearTimer,
  FLUSH_AFTER_CLEAR_MS,
  FLUSH_AFTER_SUBMIT_MS,
  type LiveNode,
} from './pty-types.ts'
import type { SessionBindingArbiter } from './session-binding.ts'

const ESC = '\u001b'
const USER_EMPTY_GRACE_MS = 1500
const CTRL_X_CHORD_WINDOW_MS = 3000

const CURSOR_NAV_RE = new RegExp(
  `^(?:${ESC}\\[[ABCDHF]|${ESC}O[ABCDHF]|${ESC}\\[1;[\\d:]+[ABCDHF]|${ESC}\\[(?:57350|57351|57352|57353|57354|57355|57356|57357)(?:;[\\d:]+)?u|${ESC}[bf]|\\x01|\\x05|\\x17)$`,
  'u'
)
const HISTORY_UP_RE = new RegExp(
  `^(?:${ESC}\\[A|${ESC}OA|${ESC}\\[1;1(?::1)?A|${ESC}\\[57352(?:;1(?::[12])?)?u)$`,
  'u'
)
const DELETE_KEYS_MATCH_RE = new RegExp(
  `\\x7f|\\x08|${ESC}\\[(?:127|8|57349)(?:;[\\d:]+)?u|${ESC}\\[3(?:;[\\d:]+)?~`,
  'gu'
)
const TRAILING_KEY_SEQ_RE = new RegExp(`(${ESC}\\[[\\d;:]*[u~])$`, 'u')
const TRAILING_CR_RE = new RegExp(`(?:^|[^${ESC}])\\r$`, 'u')

export const isDirectSubmitInput = (data: string): boolean => {
  if (!data || isTerminalProtocolReply(data) || isKittyKeyReleaseSeq(data)) return false
  if (isSubmitEnterSeq(data)) return true
  if (data.includes('\u001b[200~') || isModifiedNewlineSeq(data)) return false
  if (TRAILING_CR_RE.test(data)) return true
  const trailing = data.match(TRAILING_KEY_SEQ_RE)?.[1]
  return trailing ? isSubmitEnterSeq(trailing) : false
}

const extractDirectSubmitText = (data: string): string | null => {
  if (!isDirectSubmitInput(data)) return null
  if (isSubmitEnterSeq(data)) return ''
  if (TRAILING_CR_RE.test(data)) return data.slice(0, -1)
  const trailing = data.match(TRAILING_KEY_SEQ_RE)?.[1]
  return trailing ? data.slice(0, -trailing.length) : ''
}

export class UserInputTracker {
  constructor(
    private readonly sessions: SessionBindingArbiter,
    private readonly isCurrent: (entry: LiveNode) => boolean,
    private readonly scheduleDeferredFlush: (nodeId: string, delayMs: number) => void,
    private readonly onDraftChange?: (liveNode: LiveNode, kind: 'edit' | 'submit' | 'clear') => void
  ) {}

  private flushIfQueued(liveNode: LiveNode, delayMs: number): void {
    if (liveNode.deferredPrompts.length > 0) {
      this.scheduleDeferredFlush(liveNode.nodeId, delayMs)
    }
  }

  private markDraftActive(liveNode: LiveNode): void {
    clearTimer(liveNode, 'userIdleTimer')
    clearTimer(liveNode, 'flushTimer')
    liveNode.userTyping = true
    liveNode.lastUserKeyAt = Date.now()
  }

  private resetDraft(liveNode: LiveNode): void {
    clearTimer(liveNode, 'userIdleTimer')
    clearComposing(liveNode)
    liveNode.draftSlashCommand = false
    liveNode.promptDraft = ''
    liveNode.userDraftChars = 0
    liveNode.userTyping = false
    liveNode.lastUserKeyAt = Date.now()
  }

  // Composing clears `userIdleTimer`; if the user had just deleted a draft to empty before
  // composing, re-arm the empty-draft grace so `userTyping` cannot stay stuck after composing ends.
  endComposing(liveNode: LiveNode): void {
    clearComposing(liveNode)
    if (!liveNode.userTyping) {
      this.flushIfQueued(liveNode, FLUSH_AFTER_CLEAR_MS)
    } else if (liveNode.userDraftChars === 0 && !liveNode.promptDraft) {
      this.scheduleEmptyDraftRelease(liveNode)
    }
  }

  private finishDraftSubmit(liveNode: LiveNode): void {
    const wasSlash = liveNode.draftSlashCommand
    const submittedDraft = liveNode.promptDraft
    this.resetDraft(liveNode)
    if (submittedDraft) {
      this.sessions.recordSubmittedPrompt(liveNode, submittedDraft)
    } else if (wasSlash) {
      this.sessions.noteSessionSwitchSignal(liveNode)
    }
    this.flushIfQueued(liveNode, FLUSH_AFTER_SUBMIT_MS)
  }

  track(liveNode: LiveNode, data: string): 'submit' | 'clear' | null {
    const before = liveNode.promptDraft
    const result = this.trackKey(liveNode, data)
    if (result === 'submit' || result === 'clear') {
      this.onDraftChange?.(liveNode, result)
    } else if (liveNode.promptDraft !== before) {
      this.onDraftChange?.(liveNode, 'edit')
    }
    return result
  }

  private trackKey(liveNode: LiveNode, data: string): 'submit' | 'clear' | null {
    if (!data || isTerminalProtocolReply(data) || isKittyKeyReleaseSeq(data)) return null

    // Ctrl+N / Ctrl+X (OpenCode leader, new-session shortcuts) may start a fresh session.
    if (data.includes('\x0e') || data.includes('\x18') || isCtrlNSeq(data) || isCtrlXSeq(data)) {
      this.sessions.noteSessionSwitchSignal(liveNode)
    }

    const now = Date.now()
    const inCtrlXChord =
      liveNode.pendingCtrlXAt > 0 && now - liveNode.pendingCtrlXAt <= CTRL_X_CHORD_WINDOW_MS
    liveNode.pendingCtrlXAt = isCtrlXSeq(data) ? now : 0

    // Ctrl+Enter, Ctrl+X Ctrl+S, or Ctrl+X Enter submits/flushes the CLI queue immediately
    // rather than stashing the draft like standalone Ctrl+S.
    if (
      isCtrlEnterSeq(data) ||
      isCtrlXSubmitSeq(data) ||
      (inCtrlXChord && (isCtrlSSeq(data) || isSubmitEnterSeq(data)))
    ) {
      this.finishDraftSubmit(liveNode)
      return 'submit'
    }

    // Plain Enter (or single-line command ending with Enter outside bracketed paste) submits draft.
    const submitPrefix = extractDirectSubmitText(data)
    if (submitPrefix !== null) {
      this.sessions.appendPromptDraft(liveNode, submitPrefix)
      this.finishDraftSubmit(liveNode)
      return 'submit'
    }

    // Ctrl+C / Ctrl+U / Ctrl+D / Ctrl+S / standalone Esc (legacy or Kitty CSI u) clears/stashes draft.
    if (isDraftClearControlSeq(data)) {
      this.resetDraft(liveNode)
      this.flushIfQueued(liveNode, FLUSH_AFTER_CLEAR_MS)
      return 'clear'
    }

    // Shift+Enter / Alt+Enter / Ctrl+J adds a newline inside the active draft.
    if (isModifiedNewlineSeq(data)) {
      this.markDraftActive(liveNode)
      this.sessions.appendPromptDraft(liveNode, '\n')
      liveNode.userDraftChars = Math.max(1, liveNode.userDraftChars + 1)
      return null
    }

    if (isBackspaceSeq(data) || isForwardDeleteSeq(data)) {
      this.trackDelete(liveNode, data)
      return null
    }

    // Arrow/cursor navigation (Up arrow can recall shell/CLI history into the input box).
    if (CURSOR_NAV_RE.test(data)) {
      this.trackCursorNav(liveNode, data)
      return null
    }

    this.trackPrintable(liveNode, data)
    return null
  }

  private trackDelete(liveNode: LiveNode, data: string): void {
    clearTimer(liveNode, 'flushTimer')
    const deletions = Math.max(1, (data.match(DELETE_KEYS_MATCH_RE) ?? []).length)
    this.sessions.trimPromptDraft(liveNode, deletions)
    liveNode.userDraftChars = Math.max(0, liveNode.userDraftChars - deletions)
    if (liveNode.userDraftChars === 0) liveNode.draftSlashCommand = false
    liveNode.lastUserKeyAt = Date.now()
    liveNode.userTyping = true
    clearTimer(liveNode, 'userIdleTimer')
    if (liveNode.userDraftChars > 0) return
    this.scheduleEmptyDraftRelease(liveNode)
  }

  private scheduleEmptyDraftRelease(liveNode: LiveNode): void {
    clearTimer(liveNode, 'userIdleTimer')
    liveNode.userIdleTimer = setTimeout(() => {
      liveNode.userIdleTimer = null
      if (!this.isCurrent(liveNode)) return
      if (liveNode.userDraftChars === 0 && !liveNode.userComposing) {
        liveNode.userTyping = false
        this.flushIfQueued(liveNode, 120)
      }
    }, USER_EMPTY_GRACE_MS)
  }

  private trackCursorNav(liveNode: LiveNode, data: string): void {
    liveNode.promptDraft = ''
    if (HISTORY_UP_RE.test(data)) {
      this.markDraftActive(liveNode)
      liveNode.userDraftChars = Math.max(1, liveNode.userDraftChars)
    } else if (liveNode.userTyping) {
      clearTimer(liveNode, 'flushTimer')
      liveNode.lastUserKeyAt = Date.now()
    }
  }

  private trackPrintable(liveNode: LiveNode, data: string): void {
    const hadBracketedPaste = data.includes('\u001b[200~')
    const stripped = stripTerminalInputControls(data)
    const printable = [...stripped].length
    if (printable === 0 && !(hadBracketedPaste && /[\r\n]/.test(data))) return
    this.markDraftActive(liveNode)
    if (liveNode.userDraftChars === 0) {
      liveNode.draftSlashCommand = stripped.trimStart().startsWith('/')
    }
    this.sessions.appendPromptDraft(
      liveNode,
      hadBracketedPaste ? data.replace(/\r\n?/g, '\n') : data
    )
    liveNode.userDraftChars += Math.max(1, printable)
  }
}
