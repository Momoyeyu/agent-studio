import type { IPty } from '@lydell/node-pty'
import type { SerializeAddon as XtermSerializeAddon } from '@xterm/addon-serialize'
import type { Terminal as HeadlessTerminal } from '@xterm/headless'
import type { RecentPromptRecord } from '../shared/session-prompts.ts'
import type { NodeStatus, PresetCapabilities, SessionIssue } from '../shared/types.ts'
import type { InteractivePromptMatch, NodeInputWriter } from './input-writer.ts'
import type { SubmitPromptOutcome } from './interrupt-delivery.ts'
import type { SessionCaptureHandle } from './session-capture.ts'

export const HEADLESS_SCROLLBACK = 5000
export const DEFAULT_COLS = 120
export const DEFAULT_ROWS = 32

export const ACTIVE_CHECK_INTERVAL_MS = 300
export const ACTIVE_CHECK_BG_INTERVAL_MS = 800
export const ACTIVE_STREAM_CHARS_THRESHOLD = 80
export const QUIET_SETTLE_MS = 1100
export const INTERRUPT_RECHECK_MS = 350
export const USER_ECHO_WINDOW_MS = 900
export const RESIZE_REDRAW_WINDOW_MS = 900
export const FLUSH_AFTER_SUBMIT_MS = 800
export const FLUSH_AFTER_CLEAR_MS = 450
export const USER_COMPOSING_TIMEOUT_MS = 120000
export const SESSION_SWITCH_WINDOW_MS = 120000

export const isPendingSessionSwitch = (switchAt: number, now = Date.now()): boolean =>
  switchAt > 0 && now - switchAt < SESSION_SWITCH_WINDOW_MS

export interface DeferredPrompt {
  text: string
  // Human Chat sends skip waitForPrompt on flush so they never wait for idle.
  direct?: boolean
  // Direct user prompts carry their `messages.id` so a steer promotion can claim this entry.
  messageId?: string
  // Claimed by a steer promotion inside the writer queue; flush must skip it silently.
  claimed?: boolean
  readyTimeoutMs?: number
  strictReady?: boolean
  settleMs?: number
  // 'owned': retry Enter only on proof the composer still holds this paste (never on silence).
  verifySubmit?: boolean | 'owned'
  protectVisibleDraft?: boolean
  onBlockerChange?: (reason: string | null) => void
  onSending?: () => void
  onDelivered?: () => void
  onFailed?: (error: unknown) => void
  onOutcome?: (outcome: SubmitPromptOutcome) => void
}

export interface PtyStartOptions {
  excludeSessionIds?: string[]
  /** A switch or return crosses a session boundary. Never replay the predecessor's screen. */
  freshScreen?: boolean
}

export interface LiveNode {
  nodeId: string
  taskId: string
  incarnation: number
  proc: IPty
  writer: NodeInputWriter
  capabilities: PresetCapabilities | null
  cols: number
  rows: number
  headless: HeadlessTerminal
  serialize: XtermSerializeAddon
  sgrMouse: boolean
  sgrPixelsMouse: boolean
  cursorVisible: boolean
  kittyFlags: number
  kittyMainFlags: number
  kittyAltFlags: number
  kittyStackMain: number[]
  kittyStackAlt: number[]
  showDiskTail: boolean
  pendingSnapshots: Set<() => void>
  status: NodeStatus
  claudeWaiting: boolean
  bufferChunks: string[]
  bufferChars: number
  totalCharOffset: number
  terminalChunks: string[]
  terminalChars: number
  terminalFlushTimer: NodeJS.Timeout | null
  headlessChunks: string[]
  headlessChars: number
  headlessWritesPending: number
  headlessTimer: NodeJS.Timeout | null
  logPath: string
  userStopped: boolean
  disposed: boolean
  exitCode: number | null
  exitPromise: Promise<void>
  resolveExit: () => void
  stopPromise: Promise<void> | null
  quietTimer: NodeJS.Timeout | null
  activeCheckTimer: NodeJS.Timeout | null
  activeOutputChars: number
  lastResizeAt: number
  lastSubmitAt: number
  abortCapture: AbortController
  sessionCapture: SessionCaptureHandle | null
  startedAt: number
  lastOutputAt: number
  boundSessionId: string | null
  boundFile: string | null
  boundAt: number
  hasCapturedSessionSinceStart: boolean
  lastSessionSignalAt: number
  pendingSwitchAt: number
  lastPromptSubmitAt: number
  expectedInitialSessionId: string | null
  pinnedInitialSession: boolean
  recentPrompts: RecentPromptRecord[]
  promptDraft: string
  hasUnsubmittedPaste: boolean
  draftCursor: number | null
  sessionFlushTimer: NodeJS.Timeout | null
  promptProbeTimer: NodeJS.Timeout | null
  draftSlashCommand: boolean
  lastStatusWrite: number
  userDraftChars: number
  userTyping: boolean
  userComposing: boolean
  lastUserKeyAt: number
  pendingCtrlXAt: number
  userInputSeq: number
  userIdleTimer: NodeJS.Timeout | null
  composingTimer: NodeJS.Timeout | null
  flushTimer: NodeJS.Timeout | null
  flushingDeferred: boolean
  deferredPrompts: DeferredPrompt[]
  // The entry `flush` already shifted out and is delivering now (no longer in `deferredPrompts`).
  activeDeferred: DeferredPrompt | null
  lastInteractionKey: string | null
  sampledInteractionKey: string | null
  activeInteraction: InteractivePromptMatch | null
}

export type LiveNodeLookup = Pick<Map<string, LiveNode>, 'get' | 'has' | 'values' | 'entries'>

export interface PtyManagerEvents {
  onTerminal: (nodeId: string, data: string, endOffset: number) => void
  onNodesChanged: (taskId: string) => void
  onInteractionChange?: (
    nodeId: string,
    detected: InteractivePromptMatch | null,
    previous: InteractivePromptMatch | null
  ) => void
  onDraftRestored?: (nodeId: string, taskId: string, chars: number) => void
  onInputRejected?: (nodeId: string, message: string) => void
  onTerminalResize?: (nodeId: string, cols: number, rows: number) => void
  onSessionIssue?: (nodeId: string, issue: SessionIssue, holderName?: string) => void
  onUserMessageChange?: (taskId: string, nodeId: string) => void
}

export const isCurrentLiveNode = (live: LiveNodeLookup, entry: LiveNode): boolean =>
  live.get(entry.nodeId) === entry

export const hasUnsubmittedDraft = (liveNode: LiveNode): boolean =>
  liveNode.userDraftChars > 0 || Boolean(liveNode.promptDraft) || liveNode.draftSlashCommand

export const hasProtectedInput = (liveNode: LiveNode): boolean =>
  liveNode.userComposing ||
  liveNode.userTyping ||
  liveNode.hasUnsubmittedPaste ||
  hasUnsubmittedDraft(liveNode)

type LiveNodeTimerKey = {
  [K in keyof LiveNode]: LiveNode[K] extends NodeJS.Timeout | null ? K : never
}[keyof LiveNode]

export const clearTimer = (entry: LiveNode, key: LiveNodeTimerKey): void => {
  const timer = entry[key]
  if (timer) clearTimeout(timer)
  entry[key] = null
}

export const clearComposing = (entry: LiveNode): void => {
  clearTimer(entry, 'composingTimer')
  entry.userComposing = false
}

// Safety net: a WebView blur/crash can drop `compositionend`, which would otherwise leave
// `userComposing` true forever and wedge every non-interrupt delivery as `user_typing`.
export const syncComposingWatchdog = (
  live: LiveNodeLookup,
  entry: LiveNode,
  composing: boolean,
  onExpire: (nodeId: string) => void
): void => {
  clearTimer(entry, 'composingTimer')
  if (!composing) return
  entry.composingTimer = setTimeout(() => {
    entry.composingTimer = null
    if (!isCurrentLiveNode(live, entry) || !entry.userComposing) return
    onExpire(entry.nodeId)
  }, USER_COMPOSING_TIMEOUT_MS)
  entry.composingTimer.unref?.()
}
