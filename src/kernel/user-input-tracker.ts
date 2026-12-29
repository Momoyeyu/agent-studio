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
  isWordDeleteSeq,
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
const USER_UNKNOWN_DRAFT_RECHECK_MS = 1500
const CTRL_X_CHORD_WINDOW_MS = 3000
const MAX_PROMPT_DRAFT_CHARS = 16384

const CURSOR_NAV_RE = new RegExp(
  `^(?:${ESC}\\[[ABCDHF]|${ESC}O[ABCDHF]|${ESC}\\[1;[\\d:]+[ABCDHF]|${ESC}\\[(?:57350|57351|57352|57353|57354|57355|57356|57357)(?:;[\\d:]+)?u|${ESC}[bf]|\\x01|\\x05|\\x17)$`,
  'u'
)
const HISTORY_UP_RE = new RegExp(
  `^(?:${ESC}\\[A|${ESC}OA|${ESC}\\[1;1(?::1)?A|${ESC}\\[57352(?:;1(?::[12])?)?u)$`,
  'u'
)
const SIMPLE_CURSOR_RE = new RegExp(
  `^(?:${ESC}(?:\\[|O)([CDHF])|${ESC}\\[1;1(?::[12])?([CDHF])|${ESC}\\[(5735[0167])(?:;1(?::[12])?)?u)$`,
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

const updateDraft = (
  liveNode: LiveNode,
  chars: string[],
  cursor: number,
  limit = Math.max(MAX_PROMPT_DRAFT_CHARS, liveNode.userDraftChars)
) => {
  const removed = Math.max(0, chars.length - limit)
  liveNode.promptDraft = chars.slice(removed).join('')
  liveNode.draftCursor = Math.max(0, cursor - removed)
  liveNode.userDraftChars = chars.length - removed
  liveNode.draftSlashCommand = liveNode.promptDraft.trimStart().startsWith('/')
}

const insertDraft = (liveNode: LiveNode, rawText: string) => {
  if (!rawText || liveNode.draftCursor === null) return
  const text = rawText
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(stripTerminalInputControls)
    .join('\n')
  const cursor = liveNode.draftCursor
  const chars = [...liveNode.promptDraft]
  const inserted = [...text]
  updateDraft(
    liveNode,
    [...chars.slice(0, cursor), ...inserted, ...chars.slice(cursor)],
    cursor + inserted.length
  )
}

export const restoreTrackedDraft = (liveNode: LiveNode, text: string): void => {
  const chars = [...text]
  updateDraft(liveNode, chars, chars.length, chars.length)
  liveNode.userTyping = true
}

export class UserInputTracker {
  constructor(
    private readonly sessions: SessionBindingArbiter,
    private readonly isCurrent: (entry: LiveNode) => boolean,
    private readonly scheduleDeferredFlush: (nodeId: string, delayMs: number) => void,
    private readonly onDraftChange?: (
      liveNode: LiveNode,
      kind: 'edit' | 'submit' | 'clear'
    ) => void,
    private readonly hasScreenDraft: (liveNode: LiveNode) => boolean = () => true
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
    this.armUnknownDraftRecheck(liveNode)
  }

  // Once a nav key (Cmd+Left/Right, Ctrl+A/E/W, history Up/Down, modified arrows) drops cursor
  // tracking, keystrokes can no longer prove the composer is empty. Re-sync against the rendered
  // composer after a short keystroke pause so a deleted draft never latches `userTyping` forever,
  // while a genuinely recalled or edited draft keeps its protection.
  private armUnknownDraftRecheck(liveNode: LiveNode): void {
    if (!liveNode.userTyping || liveNode.draftCursor !== null) return
    clearTimer(liveNode, 'userIdleTimer')
    liveNode.userIdleTimer = setTimeout(() => {
      liveNode.userIdleTimer = null
      if (!this.isCurrent(liveNode)) return
      if (!liveNode.userTyping || liveNode.userComposing || liveNode.draftCursor !== null) return
      if (this.hasScreenDraft(liveNode)) return
      const hadDraft = liveNode.promptDraft.length > 0 || liveNode.userDraftChars > 0
      liveNode.promptDraft = ''
      liveNode.userTyping = false
      liveNode.userDraftChars = 0
      liveNode.draftCursor = 0
      liveNode.draftSlashCommand = false
      if (hadDraft) this.onDraftChange?.(liveNode, 'clear')
      this.flushIfQueued(liveNode, 120)
    }, USER_UNKNOWN_DRAFT_RECHECK_MS)
    liveNode.userIdleTimer.unref?.()
  }

  private resetDraft(liveNode: LiveNode): void {
    clearTimer(liveNode, 'userIdleTimer')
    clearComposing(liveNode)
    liveNode.draftSlashCommand = false
    liveNode.promptDraft = ''
    liveNode.draftCursor = 0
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
    const submittedDraft = liveNode.draftCursor === null ? '' : liveNode.promptDraft
    this.resetDraft(liveNode)
    if (submittedDraft) {
      this.sessions.recordSubmittedPrompt(liveNode, submittedDraft)
    } else if (wasSlash) {
      this.sessions.noteSessionProbe(liveNode)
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

    // Shortcut prefixes can bring up a session picker. Probe without enabling weak claims.
    if (data.includes('\x0e') || data.includes('\x18') || isCtrlNSeq(data) || isCtrlXSeq(data)) {
      this.sessions.noteSessionProbe(liveNode)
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
      insertDraft(liveNode, submitPrefix)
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
      insertDraft(liveNode, '\n')
      return null
    }

    // Word deletes (Option+Backspace, modified Backspace/Delete) remove an unknown span: keep
    // protection, drop exact cursor tracking, and let the screen recheck release an empty composer.
    if (isWordDeleteSeq(data)) {
      this.markDraftActive(liveNode)
      liveNode.draftCursor = null
      this.armUnknownDraftRecheck(liveNode)
      return null
    }

    const backspace = isBackspaceSeq(data)
    if (backspace || isForwardDeleteSeq(data)) {
      this.trackDelete(liveNode, data, backspace)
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

  private trackDelete(liveNode: LiveNode, data: string, backspace: boolean): void {
    this.markDraftActive(liveNode)
    const cursor = liveNode.draftCursor
    if (cursor === null) return
    const deletions = Math.max(1, (data.match(DELETE_KEYS_MATCH_RE) ?? []).length)
    const chars = [...liveNode.promptDraft]
    const start = backspace ? Math.max(0, cursor - deletions) : cursor
    chars.splice(start, backspace ? cursor - start : deletions)
    updateDraft(liveNode, chars, start)
    if (chars.length === 0) this.scheduleEmptyDraftRelease(liveNode)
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
    if (HISTORY_UP_RE.test(data)) {
      this.markDraftActive(liveNode)
      liveNode.userDraftChars = Math.max(1, liveNode.userDraftChars)
    } else if (liveNode.userTyping) {
      clearTimer(liveNode, 'flushTimer')
      liveNode.lastUserKeyAt = Date.now()
    }
    const cursor = liveNode.draftCursor
    if (cursor !== null) {
      const key = SIMPLE_CURSOR_RE.exec(data)?.slice(1).find(Boolean)
      if (key === 'D' || key === '57350') liveNode.draftCursor = Math.max(0, cursor - 1)
      else if (key === 'C' || key === '57351')
        liveNode.draftCursor = Math.min(liveNode.userDraftChars, cursor + 1)
      else if ((key === 'H' || key === '57356') && !liveNode.promptDraft.includes('\n'))
        liveNode.draftCursor = 0
      else if ((key === 'F' || key === '57357') && !liveNode.promptDraft.includes('\n'))
        liveNode.draftCursor = liveNode.userDraftChars
      else liveNode.draftCursor = null
    }
    this.armUnknownDraftRecheck(liveNode)
  }

  private trackPrintable(liveNode: LiveNode, data: string): void {
    const hadBracketedPaste = data.includes('\u001b[200~')
    const stripped = stripTerminalInputControls(data)
    const printable = [...stripped].length
    if (printable === 0 && !(hadBracketedPaste && /[\r\n]/.test(data))) return
    this.markDraftActive(liveNode)
    insertDraft(liveNode, data)
  }
}
