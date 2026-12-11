import { execFile } from 'node:child_process'
import {
  appendFile,
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { delimiter, dirname, join, resolve } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import type { SerializeAddon as XtermSerializeAddon } from '@xterm/addon-serialize'
import type {
  Terminal as HeadlessTerminal,
  ITerminalAddon as HeadlessTerminalAddon,
} from '@xterm/headless'
import {
  matchRecentSessionPrompt,
  normalizeSessionPromptText,
  type RecentPromptRecord,
} from '../shared/session-prompts.ts'
import {
  isBackspaceSeq,
  isCtrlEnterSeq,
  isCtrlNSeq,
  isCtrlSSeq,
  isCtrlXSeq,
  isCtrlXSubmitSeq,
  isDraftClearControlSeq,
  isForwardDeleteSeq,
  isKernelAnsweredTerminalReply,
  isKittyKeyReleaseSeq,
  isModifiedNewlineSeq,
  isSubmitEnterSeq,
  isTerminalProtocolReply,
  stripTerminalInputControls,
  TERMINAL_MODE_RESET,
  TERMINAL_SESSION_RESET,
} from '../shared/terminal.ts'
import type {
  AgentNode,
  NodeStatus,
  PresetCapabilities,
  RecoveryEntry,
  TerminalKittyState,
  TerminalSnapshot,
} from '../shared/types.ts'
import {
  sliceSafeUtf8Tail,
  stripAnsi,
  stripTerminalQueries,
  summarizeTerminalTail,
  trimRingBuffer,
} from './ansi.ts'
import { CodexNoDaemonProbe } from './codex-daemon.ts'
import { hasResumableSession, recoveryPriority, type StudioDb } from './db.ts'
import { sanitizeInheritedEnv } from './inherited-env.ts'
import {
  analyzeRenderedScreen,
  detectInteractivePrompt,
  encodeTerminalKey,
  encodeTerminalKeySteps,
  type InteractivePromptMatch,
  isPromptReady,
  NodeInputWriter,
} from './input-writer.ts'
import { detectStaticNodeModel } from './model-discovery.ts'
import { mergeEnvPath, resolveTaskDir, sanitizeStaleLoopbackProxyEnv } from './paths.ts'
import {
  buildNodeLaunch,
  resolveLaunchForPlatform,
  resolveSessionCapturePreset,
  toPtySpawnArgs,
} from './presets.ts'
import {
  extractSessionIdFromCommand,
  type SessionCaptureCandidate,
  type SessionCaptureHandle,
  startSessionCapture,
} from './session-capture.ts'

const require = createRequire(import.meta.url)
const { spawn: ptySpawn } = require('@lydell/node-pty') as typeof import('@lydell/node-pty')
const { Terminal: HeadlessTerminalCtor } =
  require('@xterm/headless') as typeof import('@xterm/headless')
const { SerializeAddon: SerializeAddonCtor } =
  require('@xterm/addon-serialize') as typeof import('@xterm/addon-serialize')

const BUFFER_LIMIT = 256 * 1024
const LOG_READ_LIMIT = 96 * 1024
const HEADLESS_SCROLLBACK = 5000
const DEFAULT_COLS = 120
const DEFAULT_ROWS = 32
const SNAPSHOT_FLUSH_TIMEOUT_MS = 2000
const USER_EMPTY_GRACE_MS = 1500
const FLUSH_AFTER_SUBMIT_MS = 800
const FLUSH_AFTER_CLEAR_MS = 450
const CTRL_X_CHORD_WINDOW_MS = 3000
const ACTIVE_CHECK_INTERVAL_MS = 300
const QUIET_SETTLE_MS = 1100
const INTERRUPT_RECHECK_MS = 350
const ACTIVE_STREAM_CHARS_THRESHOLD = 80
const USER_ECHO_WINDOW_MS = 900
const RESIZE_REDRAW_WINDOW_MS = 900
const LAST_ACTIVE_WRITE_THROTTLE_MS = 5000
const LOG_FLUSH_INTERVAL_MS = 50
const LOG_FLUSH_BYTES = 32 * 1024
const TERMINAL_COALESCE_MS = 16
const TERMINAL_IMMEDIATE_CHARS = 16 * 1024
const TERMINAL_ECHO_IMMEDIATE_MS = 150
const HEADLESS_BG_BATCH_MS = 60
const HEADLESS_BG_IMMEDIATE_CHARS = 32 * 1024
const ACTIVE_CHECK_BG_INTERVAL_MS = 800
const SESSION_SWITCH_WINDOW_MS = 120000
const SESSION_SIGNAL_FLUSH_MS = 350
const STARTUP_SESSION_BIND_WINDOW_MS = 8000

const killProcessTreeWindows = (pid: number): Promise<void> =>
  new Promise((resolveKill) => {
    if (!Number.isInteger(pid) || pid <= 0) {
      resolveKill()
      return
    }
    execFile(
      'taskkill',
      ['/pid', String(pid), '/T', '/F'],
      { windowsHide: true, timeout: 5000 },
      () => resolveKill()
    )
  })

const firstParamNumber = (value: number | number[] | undefined, fallback: number): number => {
  if (Array.isArray(value)) return value[0] ?? fallback
  return value ?? fallback
}

const findTailLineStart = (buf: Buffer, maxLines: number): number => {
  let pos = buf.length
  while (pos > 0) {
    const c = buf[pos - 1] ?? 0
    if (c !== 10 && c !== 13 && c !== 32 && c !== 9 && c !== 12 && c !== 11) break
    pos -= 1
  }
  // Extra line margin keeps blank-line runs inside the window so summarizeTerminalTail never needs earlier bytes.
  for (let seen = 0; seen < maxLines + 32 && pos > 0; seen += 1) {
    const nl = buf.lastIndexOf(10, pos - 1)
    if (nl < 0) return 0
    pos = nl
  }
  return pos > 0 || buf[0] === 10 ? pos + 1 : 0
}

export const shouldAutoContinueNode = (input: {
  status: NodeStatus
  busyScreen: boolean
  readyPrompt: boolean
  hadInteraction: boolean
  hasResumableSession: boolean
}): boolean => {
  if (input.hadInteraction) return false
  if (!input.hasResumableSession) return false
  if (input.busyScreen) return true
  if (input.status === 'running' && !input.readyPrompt) return true
  return false
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })

const extractHeadlessViewportText = (headless: HeadlessTerminal): string => {
  const buf = headless.buffer.active
  const lines: string[] = []
  for (let row = 0; row < headless.rows; row += 1) {
    const line = buf.getLine(buf.baseY + row)
    lines.push(line ? line.translateToString(true) : '')
  }
  return lines.join('\n')
}

const capUtf8Tail = (text: string, maxBytes: number): string => {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (Buffer.byteLength(text.slice(-mid), 'utf8') <= maxBytes) lo = mid
    else hi = mid - 1
  }
  let start = text.length - lo
  if (start > 0) {
    const code = text.charCodeAt(start)
    if (code >= 0xdc00 && code <= 0xdfff) start += 1
  }
  return `…\n${text.slice(start)}`
}

const extractHeadlessLines = (headless: HeadlessTerminal, maxLines: number): string => {
  const buf = headless.buffer.active
  let endRow = -1
  for (let row = headless.rows - 1; row >= 0; row -= 1) {
    const line = buf.getLine(buf.baseY + row)
    if (line && line.translateToString(true).trim().length > 0) {
      endRow = buf.baseY + row
      break
    }
  }
  if (endRow < 0) return ''
  const limit = Math.max(1, Math.min(maxLines, 500))
  const minRow = buf.type === 'alternate' ? buf.baseY : 0
  const startRow = Math.max(minRow, endRow - limit + 1)
  const lines: string[] = []
  for (let y = startRow; y <= endRow; y += 1) {
    const line = buf.getLine(y)
    lines.push(line ? line.translateToString(true) : '')
  }
  while (lines.length > 0 && (lines[0] ?? '').trim().length === 0) lines.shift()
  return capUtf8Tail(lines.join('\n'), 8192)
}

const ESC = '\u001b'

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
const KITTY_STACK_LIMIT = 16

export type { RecentPromptRecord } from '../shared/session-prompts.ts'

export interface SessionPeerState {
  nodeId: string
  brand: string
  startedAt: number
  boundSessionId: string | null
  boundAt: number
  hasCapturedSessionSinceStart: boolean
  lastSessionSignalAt: number
  pendingSwitchAt?: number
  lastPromptSubmitAt?: number
  expectedInitialSessionId?: string | null
  recentPrompts?: readonly RecentPromptRecord[]
}

const RESUME_IN_PLACE_BRANDS = new Set(['agy', 'gemini', 'qwen', 'kimi', 'opencode'])
const SESSION_CLOCK_SKEW_MS = 2000
const EXPECTED_SESSION_GRACE_MS = 15000
const RECENT_PROMPT_LIMIT = 6
const MAX_PROMPT_DRAFT_CHARS = 16384

const isPeerSwitchPending = (peer: SessionPeerState, now: number): boolean => {
  if (!peer.boundSessionId || peer.lastSessionSignalAt <= 0) return false
  const unsettled =
    peer.pendingSwitchAt !== undefined
      ? peer.pendingSwitchAt > 0
      : peer.boundAt <= peer.lastSessionSignalAt
  return unsettled && now - peer.lastSessionSignalAt < SESSION_SWITCH_WINDOW_MS
}

const isPeerInitialPending = (
  peer: SessionPeerState,
  candidateMtimeMs: number,
  now: number
): boolean => {
  if (peer.boundSessionId || peer.hasCapturedSessionSinceStart) return false
  if (now - peer.startedAt >= SESSION_SWITCH_WINDOW_MS) return false
  if (candidateMtimeMs < peer.startedAt - SESSION_CLOCK_SKEW_MS) return false
  if (peer.expectedInitialSessionId && now - peer.startedAt < EXPECTED_SESSION_GRACE_MS) {
    return false
  }
  const startedRecently = now - peer.startedAt < EXPECTED_SESSION_GRACE_MS
  const lastInputAt = peer.lastPromptSubmitAt ?? 0
  const activeInput = lastInputAt >= peer.startedAt && now - lastInputAt < SESSION_SWITCH_WINDOW_MS
  return startedRecently || activeInput
}

const isPeerStartupResumePending = (peer: SessionPeerState, now: number): boolean =>
  Boolean(peer.boundSessionId) &&
  !peer.hasCapturedSessionSinceStart &&
  !RESUME_IN_PLACE_BRANDS.has(peer.brand) &&
  peer.lastSessionSignalAt < peer.startedAt &&
  now - peer.startedAt < STARTUP_SESSION_BIND_WINDOW_MS

export const shouldDeferSameCwdSessionCandidate = (
  self: SessionPeerState,
  peers: readonly SessionPeerState[],
  candidate: SessionCaptureCandidate,
  now = Date.now()
): boolean => {
  if (candidate.id === self.boundSessionId) return false
  if (peers.length === 0) return false

  // Deterministic fresh launches (--session-id <uuid>) only claim their own transcript while
  // waiting for the initial bind; if a wrapper dropped the flag, fall back to content matching.
  if (self.expectedInitialSessionId && !self.boundSessionId && !self.hasCapturedSessionSinceStart) {
    if (candidate.id === self.expectedInitialSessionId) return false
    if (now - self.startedAt < EXPECTED_SESSION_GRACE_MS) return true
  }

  // Transcript formats that record their fork origin (Codex session_meta) identify the source node.
  if (candidate.parentId) {
    if (candidate.parentId === self.boundSessionId) return false
    if (peers.some((peer) => peer.boundSessionId === candidate.parentId)) return true
  }
  if (candidate.lineageMatch && self.boundSessionId) return false

  const selfInitial = !self.boundSessionId && !self.hasCapturedSessionSinceStart
  const selfSwitch = isPeerSwitchPending(self, now)
  // Sharing a cwd: transcript-lineage forks (--resume, auto-compact) provably belong to this
  // node. agy/gemini/qwen/kimi/opencode resume the exact same session in place rather than
  // forking on startup, so bound nodes on those brands never adopt a sibling's new session.
  const selfResumeWindow =
    Boolean(self.boundSessionId) &&
    !RESUME_IN_PLACE_BRANDS.has(self.brand) &&
    !self.hasCapturedSessionSinceStart &&
    !selfSwitch &&
    candidate.mtimeMs >= self.startedAt - SESSION_CLOCK_SKEW_MS &&
    candidate.mtimeMs < self.startedAt + 10000

  if (!selfInitial && !selfSwitch && !selfResumeWindow) return true
  if (selfSwitch) {
    if (candidate.mtimeMs < self.lastSessionSignalAt - SESSION_CLOCK_SKEW_MS) return true
  } else if (candidate.mtimeMs < self.startedAt - SESSION_CLOCK_SKEW_MS) {
    return true
  }

  const pendingPeers = peers.filter(
    (peer) =>
      isPeerInitialPending(peer, candidate.mtimeMs, now) ||
      isPeerSwitchPending(peer, now) ||
      isPeerStartupResumePending(peer, now)
  )

  const promptEvidenceSince = (peer: SessionPeerState): number => {
    const anchor = isPeerSwitchPending(peer, now)
      ? Math.max(peer.startedAt, peer.lastSessionSignalAt)
      : peer.startedAt
    return anchor - SESSION_CLOCK_SKEW_MS
  }

  if (pendingPeers.length > 0 && (candidate.userPrompts?.length ?? 0) > 0) {
    const peerMatched = pendingPeers.some((peer) =>
      matchRecentSessionPrompt(candidate.userPrompts, peer.recentPrompts, promptEvidenceSince(peer))
    )
    if (peerMatched) return true
    const selfMatched = matchRecentSessionPrompt(
      candidate.userPrompts,
      self.recentPrompts,
      promptEvidenceSince(self)
    )
    // Positive match to this node wins immediately; otherwise never steal a sibling's prompt.
    return !selfMatched
  }

  if (pendingPeers.length > 0) {
    // Multiple peers are waiting for an initial bind or /clear switch, and this candidate has
    // no real user prompt yet (e.g. empty /clear transcript). Wait for prompt content or peer
    // elimination instead of coin-flipping on mtime.
    return true
  }

  if (
    candidate.ambiguousBatch &&
    !candidate.lineageMatch &&
    (candidate.userPrompts?.length ?? 0) === 0
  ) {
    return true
  }

  return false
}

interface DeferredPrompt {
  text: string
  onDelivered?: () => void
  onFailed?: (error: unknown) => void
}

interface LiveNode {
  nodeId: string
  taskId: string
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
  emittedReset: boolean
  pendingSnapshots: Set<() => void>
  status: NodeStatus
  bufferChunks: string[]
  bufferChars: number
  totalCharOffset: number
  terminalChunks: string[]
  terminalChars: number
  terminalFlushTimer: NodeJS.Timeout | null
  headlessChunks: string[]
  headlessChars: number
  headlessTimer: NodeJS.Timeout | null
  logPath: string
  logChunks: string[]
  logBytes: number
  logTimer: NodeJS.Timeout | null
  logWriting: boolean
  logDirty: boolean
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
  boundSessionId: string | null
  boundAt: number
  hasCapturedSessionSinceStart: boolean
  lastSessionSignalAt: number
  pendingSwitchAt: number
  lastPromptSubmitAt: number
  expectedInitialSessionId: string | null
  recentPrompts: RecentPromptRecord[]
  promptDraft: string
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
  flushTimer: NodeJS.Timeout | null
  flushingDeferred: boolean
  deferredPrompts: DeferredPrompt[]
  lastInteractionKey: string | null
  activeInteraction: InteractivePromptMatch | null
}

export interface PtyManagerEvents {
  onTerminal: (nodeId: string, data: string, endOffset: number) => void
  onNodesChanged: (taskId: string) => void
  onInteractionChange?: (nodeId: string, detected: InteractivePromptMatch | null) => void
}

export class PtyManager {
  private liveNodes = new Map<string, LiveNode>()
  private charOffsetsByNodeId = new Map<string, number>()
  private cwdStartupChains = new Map<string, Promise<void>>()
  private pendingLogWrites = new Set<{ nodeId: string; done: Promise<void> }>()
  private readonly codexNoDaemonProbe = new CodexNoDaemonProbe()
  private hasFocusSubscriber = false
  private focusedNodeIds = new Set<string>()
  private nodeSizes = new Map<string, { cols: number; rows: number }>()
  private lastKnownSize: { cols: number; rows: number } = {
    cols: DEFAULT_COLS,
    rows: DEFAULT_ROWS,
  }

  constructor(
    private readonly db: StudioDb,
    private readonly events: PtyManagerEvents,
    private readonly getEnvForNode: (node: AgentNode) => Record<string, string>
  ) {}

  isLive(nodeId: string): boolean {
    const liveNode = this.liveNodes.get(nodeId)
    return Boolean(liveNode && !liveNode.userStopped)
  }

  flushSessionCapture(nodeId: string): string | null {
    return this.liveNodes.get(nodeId)?.sessionCapture?.flushNow() ?? null
  }

  private noteSessionSwitchSignal(liveNode: LiveNode) {
    liveNode.lastSessionSignalAt = Date.now()
    liveNode.pendingSwitchAt = liveNode.lastSessionSignalAt
    if (liveNode.sessionFlushTimer) clearTimeout(liveNode.sessionFlushTimer)
    liveNode.sessionFlushTimer = setTimeout(() => {
      liveNode.sessionFlushTimer = null
      if (this.liveNodes.get(liveNode.nodeId) !== liveNode || liveNode.userStopped) return
      liveNode.sessionCapture?.flushNow()
    }, SESSION_SIGNAL_FLUSH_MS)
    liveNode.sessionFlushTimer.unref?.()
  }

  private appendPromptDraft(liveNode: LiveNode, rawText: string) {
    if (!rawText) return
    const cleaned = stripTerminalInputControls(rawText.replace(/\r?\n+/g, ' '))
    if (!cleaned) return
    liveNode.promptDraft = (liveNode.promptDraft + cleaned).slice(-MAX_PROMPT_DRAFT_CHARS)
  }

  private trimPromptDraft(liveNode: LiveNode, count: number) {
    if (!liveNode.promptDraft || count <= 0) return
    const chars = [...liveNode.promptDraft]
    liveNode.promptDraft = chars.slice(0, Math.max(0, chars.length - count)).join('')
  }

  // In-memory only: used to disambiguate concurrent same-cwd transcripts by first user prompt.
  private recordSubmittedPrompt(liveNode: LiveNode, rawText: string) {
    const now = Date.now()
    liveNode.lastPromptSubmitAt = now
    const normalized = normalizeSessionPromptText(rawText)
    if (rawText.trimStart().startsWith('/') || normalized.startsWith('/')) {
      this.noteSessionSwitchSignal(liveNode)
    } else if (normalized.length >= 2) {
      liveNode.recentPrompts.push({ text: normalized, submittedAt: now })
      liveNode.recentPrompts = liveNode.recentPrompts
        .filter((item) => now - item.submittedAt < SESSION_SWITCH_WINDOW_MS)
        .slice(-RECENT_PROMPT_LIMIT)
    }
    if (!liveNode.hasCapturedSessionSinceStart || liveNode.pendingSwitchAt > 0) {
      if (liveNode.promptProbeTimer) clearTimeout(liveNode.promptProbeTimer)
      liveNode.promptProbeTimer = setTimeout(() => {
        liveNode.promptProbeTimer = null
        if (this.liveNodes.get(liveNode.nodeId) !== liveNode || liveNode.userStopped) return
        if (!liveNode.hasCapturedSessionSinceStart || liveNode.pendingSwitchAt > 0) {
          liveNode.sessionCapture?.flushNow()
        }
      }, 900)
      liveNode.promptProbeTimer.unref?.()
    }
  }

  private normalizeCwdKey(cwd: string): string {
    const resolved = resolve(cwd)
    let key: string
    try {
      key = realpathSync(resolved)
    } catch {
      key = resolved
    }
    const trimmed = key.replace(/[\\/]+$/, '')
    key = trimmed || key
    return process.platform === 'win32' ? key.replace(/^\\\\\?\\/, '').toLowerCase() : key
  }

  private isSessionClaimedByOther(nodeId: string, sessionId: string): boolean {
    for (const [otherId, other] of this.liveNodes) {
      if (otherId !== nodeId && other.boundSessionId === sessionId) return true
    }
    const node = this.db.getNode(nodeId)
    if (!node) return false
    const cwdKey = this.normalizeCwdKey(node.cwd)
    for (const other of this.db.listNodes()) {
      if (other.id === nodeId) continue
      if (other.task_id !== node.task_id && this.normalizeCwdKey(other.cwd) !== cwdKey) continue
      if (other.session_id?.trim() === sessionId) return true
    }
    return false
  }

  private shouldDeferSessionCandidate(
    nodeId: string,
    cwd: string,
    candidate: SessionCaptureCandidate
  ): boolean {
    const self = this.liveNodes.get(nodeId)
    if (!self) return false
    const node = this.db.getNode(nodeId)
    if (!node) return false
    const brand = self.capabilities?.brand ?? 'generic'
    const cwdKey = this.normalizeCwdKey(cwd)
    const peers: SessionPeerState[] = []
    for (const [peerId, peer] of this.liveNodes) {
      if (peerId === nodeId || peer.userStopped || !peer.capabilities) continue
      if ((peer.capabilities.brand ?? 'generic') !== brand) continue
      const peerNode = this.db.getNode(peerId)
      if (peerNode && this.normalizeCwdKey(peerNode.cwd) === cwdKey) {
        peers.push({
          nodeId: peer.nodeId,
          brand,
          startedAt: peer.startedAt,
          boundSessionId: peer.boundSessionId,
          boundAt: peer.boundAt,
          hasCapturedSessionSinceStart: peer.hasCapturedSessionSinceStart,
          lastSessionSignalAt: peer.lastSessionSignalAt,
          pendingSwitchAt: peer.pendingSwitchAt,
          lastPromptSubmitAt: peer.lastPromptSubmitAt,
          expectedInitialSessionId: peer.expectedInitialSessionId,
          recentPrompts: peer.recentPrompts,
        })
      }
    }
    return shouldDeferSameCwdSessionCandidate(
      {
        nodeId,
        brand,
        startedAt: self.startedAt,
        boundSessionId: self.boundSessionId,
        boundAt: self.boundAt,
        hasCapturedSessionSinceStart: self.hasCapturedSessionSinceStart,
        lastSessionSignalAt: self.lastSessionSignalAt,
        pendingSwitchAt: self.pendingSwitchAt,
        lastPromptSubmitAt: self.lastPromptSubmitAt,
        expectedInitialSessionId: self.expectedInitialSessionId,
        recentPrompts: self.recentPrompts,
      },
      peers,
      candidate
    )
  }

  setFocusedNodes(ids: ReadonlySet<string>): void {
    this.hasFocusSubscriber = true
    this.focusedNodeIds = new Set(ids)
    for (const id of this.focusedNodeIds) {
      const liveNode = this.liveNodes.get(id)
      if (liveNode) this.flushHeadlessWrite(liveNode)
    }
  }

  clearFocusedNode(): void {
    this.hasFocusSubscriber = false
    this.focusedNodeIds.clear()
    for (const liveNode of this.liveNodes.values()) this.flushHeadlessWrite(liveNode)
  }

  private isBackgroundNode(liveNode: LiveNode): boolean {
    if (!this.hasFocusSubscriber || this.focusedNodeIds.has(liveNode.nodeId)) return false
    return Date.now() - liveNode.lastUserKeyAt >= TERMINAL_ECHO_IMMEDIATE_MS
  }

  private activeCheckIntervalFor(nodeId: string): number {
    return this.hasFocusSubscriber && !this.focusedNodeIds.has(nodeId)
      ? ACTIVE_CHECK_BG_INTERVAL_MS
      : ACTIVE_CHECK_INTERVAL_MS
  }

  private queueHeadlessWrite(liveNode: LiveNode, data: string) {
    if (!data) return
    if (!this.isBackgroundNode(liveNode)) {
      if (liveNode.headlessChunks.length > 0) {
        liveNode.headlessChunks.push(data)
        this.flushHeadlessWrite(liveNode)
      } else {
        liveNode.headless.write(data)
      }
      return
    }
    liveNode.headlessChunks.push(data)
    liveNode.headlessChars += data.length
    if (liveNode.headlessChars >= HEADLESS_BG_IMMEDIATE_CHARS) {
      this.flushHeadlessWrite(liveNode)
      return
    }
    if (!liveNode.headlessTimer) {
      liveNode.headlessTimer = setTimeout(() => {
        liveNode.headlessTimer = null
        if (this.liveNodes.get(liveNode.nodeId) !== liveNode) return
        this.flushHeadlessWrite(liveNode)
      }, HEADLESS_BG_BATCH_MS)
      liveNode.headlessTimer.unref?.()
    }
  }

  private flushHeadlessWrite(liveNode: LiveNode) {
    if (liveNode.headlessTimer) {
      clearTimeout(liveNode.headlessTimer)
      liveNode.headlessTimer = null
    }
    if (liveNode.headlessChunks.length === 0) return
    const data =
      liveNode.headlessChunks.length === 1
        ? (liveNode.headlessChunks[0] ?? '')
        : liveNode.headlessChunks.join('')
    liveNode.headlessChunks = []
    liveNode.headlessChars = 0
    try {
      liveNode.headless.write(data)
    } catch {
      // Headless terminal may already be disposing.
    }
  }

  private appendBufferChunk(liveNode: LiveNode, chunk: string) {
    if (!chunk) return
    liveNode.bufferChunks.push(chunk)
    liveNode.bufferChars += chunk.length
    if (liveNode.bufferChars <= BUFFER_LIMIT) return
    const target = Math.floor(BUFFER_LIMIT / 2)
    while (
      liveNode.bufferChunks.length > 1 &&
      liveNode.bufferChars - (liveNode.bufferChunks[0]?.length ?? 0) >= target
    ) {
      const dropped = liveNode.bufferChunks.shift()
      if (dropped) liveNode.bufferChars -= dropped.length
    }
    if (liveNode.bufferChars > BUFFER_LIMIT) {
      const trimmed = trimRingBuffer(this.getBufferText(liveNode), target)
      liveNode.bufferChunks = trimmed ? [trimmed] : []
      liveNode.bufferChars = trimmed.length
    }
  }

  private getBufferText(liveNode: LiveNode): string {
    if (liveNode.bufferChunks.length === 0) return ''
    return liveNode.bufferChunks.length === 1
      ? (liveNode.bufferChunks[0] ?? '')
      : liveNode.bufferChunks.join('')
  }

  private getBufferTail(liveNode: LiveNode, maxChars: number): string {
    if (liveNode.bufferChars <= maxChars) return this.getBufferText(liveNode)
    let remaining = maxChars
    const parts: string[] = []
    for (let i = liveNode.bufferChunks.length - 1; i >= 0 && remaining > 0; i -= 1) {
      const chunk = liveNode.bufferChunks[i] ?? ''
      if (chunk.length <= remaining) {
        parts.push(chunk)
        remaining -= chunk.length
      } else {
        parts.push(chunk.slice(chunk.length - remaining))
        remaining = 0
      }
    }
    parts.reverse()
    return parts.length === 1 ? (parts[0] ?? '') : parts.join('')
  }

  private queueTerminalEmit(liveNode: LiveNode, data: string) {
    if (!data) return
    liveNode.terminalChunks.push(data)
    liveNode.terminalChars += data.length
    const userTypingNow = Date.now() - liveNode.lastUserKeyAt < TERMINAL_ECHO_IMMEDIATE_MS
    if (userTypingNow || liveNode.terminalChars >= TERMINAL_IMMEDIATE_CHARS) {
      this.flushTerminalEmit(liveNode)
      return
    }
    if (!liveNode.terminalFlushTimer) {
      liveNode.terminalFlushTimer = setTimeout(() => {
        liveNode.terminalFlushTimer = null
        this.flushTerminalEmit(liveNode)
      }, TERMINAL_COALESCE_MS)
      liveNode.terminalFlushTimer.unref?.()
    }
  }

  private flushTerminalEmit(liveNode: LiveNode) {
    if (liveNode.terminalFlushTimer) {
      clearTimeout(liveNode.terminalFlushTimer)
      liveNode.terminalFlushTimer = null
    }
    if (liveNode.terminalChunks.length === 0) return
    const data =
      liveNode.terminalChunks.length === 1
        ? (liveNode.terminalChunks[0] ?? '')
        : liveNode.terminalChunks.join('')
    liveNode.terminalChunks = []
    liveNode.terminalChars = 0
    this.events.onTerminal(liveNode.nodeId, data, liveNode.totalCharOffset)
  }

  private queueLogWrite(liveNode: LiveNode, data: string) {
    if (!data) return
    liveNode.logChunks.push(data)
    liveNode.logBytes += Buffer.byteLength(data, 'utf8')
    if (liveNode.logBytes >= LOG_FLUSH_BYTES) {
      this.flushLogAsync(liveNode)
      return
    }
    if (!liveNode.logTimer) {
      liveNode.logTimer = setTimeout(() => {
        liveNode.logTimer = null
        this.flushLogAsync(liveNode)
      }, LOG_FLUSH_INTERVAL_MS)
      liveNode.logTimer.unref?.()
    }
  }

  private writeLogWithRetry(liveNode: LiveNode, payload: string, retried: boolean): Promise<void> {
    return new Promise<void>((resolve) => {
      appendFile(liveNode.logPath, payload, (error) => {
        const code = (error as NodeJS.ErrnoException | null)?.code
        if (error && !retried && (code === 'EBUSY' || code === 'EPERM')) {
          console.warn(
            `[pty-manager] transient log write error (${code}) for ${liveNode.nodeId}; retrying once`
          )
          const timer = setTimeout(() => {
            void this.writeLogWithRetry(liveNode, payload, true).then(resolve)
          }, 80)
          timer.unref?.()
          return
        }
        if (error) {
          console.warn(`[pty-manager] log write failed for ${liveNode.nodeId}: ${error.message}`)
        }
        resolve()
      })
    })
  }

  private flushLogAsync(liveNode: LiveNode) {
    if (liveNode.logTimer) {
      clearTimeout(liveNode.logTimer)
      liveNode.logTimer = null
    }
    if (liveNode.logWriting) {
      liveNode.logDirty = true
      return
    }
    if (liveNode.logChunks.length === 0) return
    const payload =
      liveNode.logChunks.length === 1 ? (liveNode.logChunks[0] ?? '') : liveNode.logChunks.join('')
    liveNode.logChunks = []
    liveNode.logBytes = 0
    liveNode.logDirty = false
    liveNode.logWriting = true
    const record = { nodeId: liveNode.nodeId, done: Promise.resolve() }
    record.done = this.writeLogWithRetry(liveNode, payload, false).finally(() => {
      liveNode.logWriting = false
      this.pendingLogWrites.delete(record)
      if (liveNode.logDirty || liveNode.logChunks.length > 0) {
        this.flushLogAsync(liveNode)
      }
    })
    this.pendingLogWrites.add(record)
  }

  async flushPendingLogs(nodeId?: string): Promise<void> {
    for (const liveNode of this.liveNodes.values()) {
      if (!nodeId || liveNode.nodeId === nodeId) this.flushLogAsync(liveNode)
    }
    const waitAll = (async () => {
      while (true) {
        const batch = [...this.pendingLogWrites]
          .filter((item) => !nodeId || item.nodeId === nodeId)
          .map((item) => item.done)
        if (batch.length === 0) return
        await Promise.all(batch)
      }
    })()
    let timer: NodeJS.Timeout | null = null
    try {
      await Promise.race([
        waitAll,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 1500)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  getLogFileInfo(node: AgentNode): { path: string; bytes: number } {
    const logPath = this.logPathFor(node)
    try {
      return { path: logPath, bytes: statSync(logPath).size }
    } catch {
      return { path: logPath, bytes: 0 }
    }
  }

  appendNotice(node: AgentNode, text: string) {
    const logPath = this.logPathFor(node)
    const payload = `${TERMINAL_MODE_RESET}\r\n\u001b[2m── ${text} ──\u001b[0m\r\n`
    try {
      mkdirSync(dirname(logPath), { recursive: true })
      appendFileSync(logPath, payload)
    } catch {
      // Best-effort log marker.
    }
  }

  private logPathFor(node: AgentNode, knownRootDir?: string | null): string {
    const rootDir = knownRootDir !== undefined ? knownRootDir : this.db.getTaskRootDir(node.task_id)
    if (!rootDir) throw new Error(`Task not found: ${node.task_id}`)
    return join(resolveTaskDir(rootDir, node.task_id), 'logs', `${node.id}.log`)
  }

  private readLogTail(logPath: string, limit: number): { buf: Buffer; truncated: boolean } | null {
    try {
      const fd = openSync(logPath, 'r')
      try {
        const size = fstatSync(fd).size
        if (size === 0) return null
        const length = Math.min(size, limit)
        const buf = Buffer.allocUnsafe(length)
        const bytesRead = readSync(fd, buf, 0, length, size - length)
        return { buf: buf.subarray(0, bytesRead), truncated: size > length }
      } finally {
        closeSync(fd)
      }
    } catch {
      return null
    }
  }

  getHistory(node: AgentNode): string {
    const liveNode = this.liveNodes.get(node.id)
    if (liveNode) return this.getBufferText(liveNode)
    const tail = this.readLogTail(this.logPathFor(node), LOG_READ_LIMIT)
    return tail ? sliceSafeUtf8Tail(tail.buf, tail.truncated) : ''
  }

  getSnapshotWithOffset(node: AgentNode): { data: string; total_chars: number } {
    const liveNode = this.liveNodes.get(node.id)
    if (liveNode) {
      this.flushTerminalEmit(liveNode)
      return { data: this.getBufferText(liveNode), total_chars: liveNode.totalCharOffset }
    }
    const data = this.getHistory(node)
    const base = Math.max(this.charOffsetsByNodeId.get(node.id) ?? 0, data.length)
    this.charOffsetsByNodeId.set(node.id, base)
    return { data, total_chars: base }
  }

  async getSnapshotAsync(node: AgentNode): Promise<TerminalSnapshot> {
    const liveNode = this.liveNodes.get(node.id)
    if (liveNode) {
      // Capture offset BEFORE scheduling the write barrier so every chunk up to snapOffset is
      // reflected in headless while any chunk arriving after snapOffset stays in renderer pending.
      this.flushTerminalEmit(liveNode)
      this.flushHeadlessWrite(liveNode)
      const snapOffset = liveNode.totalCharOffset
      const serialized = await new Promise<{
        ok: boolean
        data: string
        cols: number
        rows: number
        kittyFlags: number
        kittyState: TerminalKittyState
      }>((resolve) => {
        let settled = false
        let timer: NodeJS.Timeout | null = null
        const finish = (result: {
          ok: boolean
          data: string
          cols: number
          rows: number
          kittyFlags: number
          kittyState: TerminalKittyState
        }) => {
          if (settled) return
          settled = true
          if (timer) clearTimeout(timer)
          liveNode.pendingSnapshots.delete(onTeardown)
          resolve(result)
        }
        const onTeardown = () =>
          finish({
            ok: false,
            data: '',
            cols: liveNode.cols,
            rows: liveNode.rows,
            kittyFlags: 0,
            kittyState: this.snapshotKittyState(liveNode),
          })
        liveNode.pendingSnapshots.add(onTeardown)
        timer = setTimeout(() => {
          finish({
            ok: this.liveNodes.get(node.id) === liveNode,
            data: stripTerminalQueries(this.getBufferText(liveNode)),
            cols: liveNode.cols,
            rows: liveNode.rows,
            kittyFlags: this.currentKittyFlags(liveNode),
            kittyState: this.snapshotKittyState(liveNode),
          })
        }, SNAPSHOT_FLUSH_TIMEOUT_MS)
        timer.unref()
        try {
          liveNode.headless.write('', () => {
            if (this.liveNodes.get(node.id) !== liveNode) {
              finish({
                ok: false,
                data: '',
                cols: liveNode.cols,
                rows: liveNode.rows,
                kittyFlags: 0,
                kittyState: this.snapshotKittyState(liveNode),
              })
              return
            }
            let text = liveNode.serialize.serialize({
              scrollback: HEADLESS_SCROLLBACK,
              excludeModes: false,
            })
            if (liveNode.headless.modes.mouseTrackingMode !== 'none') {
              if (liveNode.sgrMouse) text += '\u001b[?1006h'
              if (liveNode.sgrPixelsMouse) text += '\u001b[?1016h'
            }
            if (!liveNode.cursorVisible) {
              text += '\u001b[?25l'
            }
            const kittyFlags = this.currentKittyFlags(liveNode)
            if (kittyFlags > 0) {
              text += `\u001b[=${kittyFlags};1u`
            }
            finish({
              ok: true,
              data: text,
              cols: liveNode.headless.cols,
              rows: liveNode.headless.rows,
              kittyFlags,
              kittyState: this.snapshotKittyState(liveNode),
            })
          })
        } catch {
          finish({
            ok: this.liveNodes.get(node.id) === liveNode,
            data: stripTerminalQueries(this.getBufferText(liveNode)),
            cols: liveNode.cols,
            rows: liveNode.rows,
            kittyFlags: this.currentKittyFlags(liveNode),
            kittyState: this.snapshotKittyState(liveNode),
          })
        }
      })
      if (serialized.ok) {
        return {
          data: serialized.data,
          total_chars: snapOffset,
          cols: serialized.cols,
          rows: serialized.rows,
          serialized: true,
          kitty_flags: serialized.kittyFlags,
          kitty_state: serialized.kittyState,
        }
      }
    }

    await this.flushPendingLogs(node.id)
    const raw = this.getHistory(node)
    const cleaned = stripTerminalQueries(raw)
    const data = cleaned ? `${cleaned}${TERMINAL_MODE_RESET}` : ''
    const base = Math.max(this.charOffsetsByNodeId.get(node.id) ?? 0, raw.length)
    this.charOffsetsByNodeId.set(node.id, base)
    return {
      data,
      total_chars: base,
      serialized: false,
      kitty_flags: 0,
      kitty_state: {
        main_flags: 0,
        main_stack: [],
        alt_flags: 0,
        alt_stack: [],
        alt_active: false,
      },
    }
  }

  private currentKittyFlags(liveNode: LiveNode): number {
    return liveNode.kittyFlags & 0x1f
  }

  private snapshotKittyState(liveNode: LiveNode): TerminalKittyState {
    const altActive =
      this.liveNodes.get(liveNode.nodeId) === liveNode &&
      liveNode.headless.buffer.active.type === 'alternate'
    return {
      main_flags: (altActive ? liveNode.kittyMainFlags : liveNode.kittyFlags) & 0x1f,
      main_stack: [...liveNode.kittyStackMain],
      alt_flags: (altActive ? liveNode.kittyFlags : liveNode.kittyAltFlags) & 0x1f,
      alt_stack: [...liveNode.kittyStackAlt],
      alt_active: altActive,
    }
  }

  getRenderedScreen(nodeId: string, lines = 32): string {
    const liveNode = this.liveNodes.get(nodeId)
    if (!liveNode) {
      const node = this.db.getNode(nodeId)
      if (!node) return ''
      return summarizeTerminalTail(this.getHistory(node), { lines, maxBytes: 4096 })
    }
    this.flushHeadlessWrite(liveNode)
    const rendered = extractHeadlessLines(liveNode.headless, lines)
    if (rendered.trim()) return rendered
    return summarizeTerminalTail(this.getBufferTail(liveNode, 32768), { lines, maxBytes: 4096 })
  }

  peek(node: AgentNode, lines: number, rootDir?: string | null): string {
    if (this.liveNodes.has(node.id)) return this.getRenderedScreen(node.id, lines)
    const maxLines = Math.max(1, Math.min(lines ?? 60, 500))
    const logPath = this.logPathFor(node, rootDir)
    let tail = this.readLogTail(logPath, Math.min(LOG_READ_LIMIT, Math.max(32768, maxLines * 256)))
    let start = tail ? findTailLineStart(tail.buf, maxLines) : 0
    if (tail?.truncated && start === 0) {
      tail = this.readLogTail(logPath, LOG_READ_LIMIT)
      start = tail ? findTailLineStart(tail.buf, maxLines) : 0
    }
    if (!tail) return ''
    const raw =
      tail.truncated && start === 0
        ? sliceSafeUtf8Tail(tail.buf, true)
        : tail.buf.subarray(start).toString('utf8')
    return summarizeTerminalTail(raw, { lines: maxLines, maxBytes: 4096 })
  }

  async sendKeys(
    nodeId: string,
    input: { keys?: string[]; text?: string; submit?: boolean; delayMs?: number }
  ): Promise<{ sent_steps: number; screen_after: string }> {
    const liveNode = this.liveNodes.get(nodeId)
    if (!liveNode || liveNode.userStopped) throw new Error('Agent is not running; start it first')
    if (
      liveNode.userTyping ||
      liveNode.userComposing ||
      (liveNode.userDraftChars > 0 && Date.now() - liveNode.lastUserKeyAt < 1200)
    ) {
      throw new Error('用户正在该节点终端输入中，已取消代为按键，请稍后重试')
    }
    const keys = (input.keys ?? []).map((k) => k.trim()).filter(Boolean)
    const text = input.text ?? ''
    if (keys.length === 0 && !text) throw new Error('No keys or text provided')
    const delayMs = Math.max(20, Math.min(1000, Math.round(input.delayMs ?? 90)))
    const kittyFlags = this.currentKittyFlags(liveNode)
    const enterKey = encodeTerminalKey('enter', false, kittyFlags)
    let sentSteps = 0

    const writeStep = async (data: string, waitMs: number) => {
      if (this.liveNodes.get(nodeId) !== liveNode) throw new Error('Agent is not running')
      liveNode.proc.write(data)
      sentSteps += 1
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs))
    }

    const steps = encodeTerminalKeySteps(
      keys,
      liveNode.headless.modes.applicationCursorKeysMode,
      kittyFlags
    )
    for (const encoded of steps) {
      if (isCtrlNSeq(encoded) || isCtrlXSeq(encoded)) {
        this.noteSessionSwitchSignal(liveNode)
      }
      if (isCtrlXSeq(encoded)) {
        liveNode.pendingCtrlXAt = Date.now()
      } else if (isCtrlSSeq(encoded) || isCtrlEnterSeq(encoded) || isSubmitEnterSeq(encoded)) {
        liveNode.pendingCtrlXAt = 0
      }
      await writeStep(encoded, delayMs)
    }
    if (text) {
      const bracketed = text.includes('\n') && liveNode.headless.modes.bracketedPasteMode
      await writeStep(bracketed ? `${ESC}[200~${text}${ESC}[201~` : text, 120)
      if (input.submit !== false) {
        await writeStep(enterKey, delayMs)
        liveNode.lastSubmitAt = Date.now()
        this.recordSubmittedPrompt(liveNode, text)
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 450))
    if (this.liveNodes.get(nodeId) !== liveNode) {
      return { sent_steps: sentSteps, screen_after: '' }
    }
    this.flushHeadlessWrite(liveNode)
    const screenAfter = await new Promise<string>((resolve) => {
      let settled = false
      const finish = (value: string) => {
        if (settled) return
        settled = true
        resolve(value)
      }
      const timer = setTimeout(() => finish(extractHeadlessLines(liveNode.headless, 40)), 1500)
      timer.unref()
      try {
        liveNode.headless.write('', () => {
          clearTimeout(timer)
          finish(extractHeadlessLines(liveNode.headless, 40))
        })
      } catch {
        clearTimeout(timer)
        finish('')
      }
    })
    if (this.liveNodes.get(nodeId) === liveNode) {
      liveNode.activeOutputChars = 0
      this.detectInteraction(nodeId, liveNode, screenAfter)
      this.evaluateScreenStatus(nodeId, liveNode, 'quiet')
      if (liveNode.deferredPrompts.length > 0 && !this.isUserTyping(nodeId)) {
        this.scheduleDeferredFlush(nodeId, FLUSH_AFTER_SUBMIT_MS)
      }
    }
    return { sent_steps: sentSteps, screen_after: screenAfter }
  }

  private detectInteraction(
    nodeId: string,
    liveNode: LiveNode,
    screen: string
  ): InteractivePromptMatch | null {
    if (this.liveNodes.get(nodeId) !== liveNode || liveNode.userStopped) return null
    return this.setInteraction(
      nodeId,
      liveNode,
      detectInteractivePrompt(screen, { preRendered: true })
    )
  }

  private setInteraction(
    nodeId: string,
    liveNode: LiveNode,
    detected: InteractivePromptMatch | null
  ): InteractivePromptMatch | null {
    liveNode.activeInteraction = detected
    const key = detected ? `${detected.kind}\n${detected.label}\n${detected.excerpt}` : null
    if (key !== liveNode.lastInteractionKey) {
      liveNode.lastInteractionKey = key
      this.events.onInteractionChange?.(nodeId, detected)
    }
    return detected
  }

  private clearInteraction(nodeId: string, liveNode: LiveNode) {
    liveNode.activeInteraction = null
    if (liveNode.lastInteractionKey !== null) {
      liveNode.lastInteractionKey = null
      this.events.onInteractionChange?.(nodeId, null)
    }
  }

  private setStatus(nodeId: string, status: AgentNode['status'], exitCode?: number | null) {
    const liveNode = this.liveNodes.get(nodeId)
    if (liveNode) liveNode.status = status
    const node = this.db.getNodeStatus(nodeId)
    if (
      !node ||
      (node.status === status && (exitCode === undefined || node.exit_code === exitCode))
    ) {
      return
    }
    this.db.updateNode(nodeId, {
      status,
      ...(exitCode !== undefined ? { exit_code: exitCode } : {}),
      last_active_at: Date.now(),
    })
    this.events.onNodesChanged(node.task_id)
  }

  private isPidAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false
    try {
      process.kill(pid, 0)
      return true
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code === 'EPERM'
    }
  }

  private hasUnsettledSameCwdPeer(nodeId: string, taskId: string, cwdKey: string): boolean {
    const now = Date.now()
    for (const [peerId, peer] of this.liveNodes) {
      if (peerId === nodeId || peer.taskId !== taskId) continue
      if (peer.userStopped || peer.disposed || !peer.capabilities?.resume_args) continue
      if (peer.expectedInitialSessionId && !peer.boundSessionId) continue
      const peerBrand = peer.capabilities.brand ?? 'generic'
      if (peer.boundSessionId && RESUME_IN_PLACE_BRANDS.has(peerBrand)) continue
      if (
        peer.hasCapturedSessionSinceStart ||
        now - peer.startedAt >= STARTUP_SESSION_BIND_WINDOW_MS
      ) {
        continue
      }
      const peerNode = this.db.getNode(peerId)
      if (peerNode && this.normalizeCwdKey(peerNode.cwd) === cwdKey) return true
    }
    return false
  }

  // Same-cwd CLIs share one session directory; serialize their initial spawn until each peer
  // binds its own startup transcript so concurrent crash recovery cannot swap session_ids.
  private async withSameCwdStartupLock<T>(
    nodeId: string,
    taskId: string,
    cwd: string,
    run: () => Promise<T>
  ): Promise<T> {
    const cwdKey = this.normalizeCwdKey(cwd)
    const key = `${taskId}\0${cwdKey}`
    const previous = this.cwdStartupChains.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => current)
    this.cwdStartupChains.set(key, tail)
    await previous
    try {
      const deadline = Date.now() + STARTUP_SESSION_BIND_WINDOW_MS
      while (Date.now() < deadline && this.hasUnsettledSameCwdPeer(nodeId, taskId, cwdKey)) {
        await new Promise<void>((resolve) => setTimeout(resolve, 60))
      }
      return await run()
    } finally {
      release()
      if (this.cwdStartupChains.get(key) === tail) this.cwdStartupChains.delete(key)
    }
  }

  async start(nodeId: string, options?: { excludeSessionIds?: string[] }): Promise<void> {
    const node = this.db.getNode(nodeId)
    if (!node) throw new Error(`Node not found: ${nodeId}`)
    const launch = buildNodeLaunch(this.db, node, { resume: true })
    if (!launch.capabilities?.resume_args || launch.freshSessionId) {
      return this.startNodeProcess(nodeId, launch, options)
    }
    return this.withSameCwdStartupLock(nodeId, node.task_id, node.cwd, () =>
      this.startNodeProcess(nodeId, launch, options)
    )
  }

  private async startNodeProcess(
    nodeId: string,
    launch: ReturnType<typeof buildNodeLaunch>,
    options?: { excludeSessionIds?: string[] }
  ): Promise<void> {
    const node = this.db.getNode(nodeId)
    if (!node) throw new Error(`Node not found: ${nodeId}`)

    const existing = this.liveNodes.get(nodeId)
    if (existing) {
      if (!existing.userStopped && this.isPidAlive(existing.proc.pid)) {
        const liveStatus = isPromptReady(this.getBufferTail(existing, 16384), existing.capabilities)
          ? 'idle'
          : 'running'
        existing.status = liveStatus
        this.db.updateNode(nodeId, {
          status: liveStatus,
          exit_code: null,
          last_active_at: Date.now(),
        })
        this.events.onNodesChanged(node.task_id)
        return
      }
      // Take over from a stale or user-stopping liveNode; its liveNodes.get(nodeId) === liveNode guard is now void.
      if (this.liveNodes.get(nodeId) === existing) this.liveNodes.delete(nodeId)
      this.clearInteraction(nodeId, existing)
      this.cleanupEntryTimers(existing)
      this.failDeferredPrompts(existing, new Error('Agent process exited'))
    }

    if (!existsSync(node.cwd)) {
      this.db.updateNode(nodeId, { status: 'exited', exit_code: -1 })
      this.events.onNodesChanged(node.task_id)
      throw new Error(`工作目录不存在：${node.cwd}`)
    }

    const logPath = this.logPathFor(node)
    mkdirSync(dirname(logPath), { recursive: true })

    // Resolve preset (or synthetic wrapper preset from startup_command) so session capture can
    // discover wrapper-isolated homes such as harness config dirs.
    const presets = this.db.listPresets()
    const resolvedPreset = resolveSessionCapturePreset(this.db, node, launch.brand, presets)

    if (!node.model?.trim() && node.detected_model_source !== 'session') {
      const staticModel = detectStaticNodeModel(this.db, node, presets)
      if (
        staticModel !== (node.detected_model ?? null) ||
        (staticModel && node.detected_model_source !== 'config')
      ) {
        this.db.updateNode(nodeId, {
          detected_model: staticModel,
          detected_model_source: staticModel ? 'config' : null,
        })
        this.events.onNodesChanged(node.task_id)
      }
    }

    const startedAt = Date.now()
    const abortCapture = new AbortController()
    let liveNodeRef: LiveNode | null = null

    // Snapshot pre-existing session files BEFORE spawning the PTY to eliminate startup races,
    // and keep tracking for the whole PTY lifetime so --resume forks and /clear update session_id.
    const initialFromCmd = extractSessionIdFromCommand(node.startup_command)
    const initialSessionId = node.session_id?.trim() || initialFromCmd || null
    if (!node.session_id && initialFromCmd) {
      this.db.updateNode(nodeId, { session_id: initialFromCmd })
      this.events.onNodesChanged(node.task_id)
    }
    const sessionCapture = startSessionCapture({
      spec: launch.capabilities?.session_capture,
      brand: launch.brand,
      preset: resolvedPreset,
      cwd: node.cwd,
      startedAt,
      initialSessionId,
      expectedInitialSessionId: launch.freshSessionId ?? null,
      getChildPid: () => liveNodeRef?.proc.pid,
      getOutput: () => (liveNodeRef ? this.getBufferText(liveNodeRef) : ''),
      getOutputLength: () => liveNodeRef?.totalCharOffset ?? 0,
      signal: abortCapture.signal,
      excludeSessionIds: options?.excludeSessionIds,
      isSessionClaimed: (sessionId) => this.isSessionClaimedByOther(nodeId, sessionId),
      shouldDeferNewSession: (candidate) =>
        this.shouldDeferSessionCandidate(nodeId, node.cwd, candidate),
      onCapture: (sessionId) => {
        const currentLiveNode = this.liveNodes.get(nodeId)
        if (
          liveNodeRef &&
          (liveNodeRef.disposed || (currentLiveNode && currentLiveNode !== liveNodeRef))
        )
          return
        if (liveNodeRef) {
          const changed = liveNodeRef.boundSessionId !== sessionId
          liveNodeRef.boundSessionId = sessionId
          liveNodeRef.boundAt = Date.now()
          liveNodeRef.hasCapturedSessionSinceStart = true
          if (changed) liveNodeRef.pendingSwitchAt = 0
        }
        const current = this.db.getNode(nodeId)
        if (current && current.session_id !== sessionId) {
          this.db.updateNode(nodeId, { session_id: sessionId })
          this.events.onNodesChanged(current.task_id)
        }
      },
      onModelDetected: node.model?.trim()
        ? undefined
        : (model) => {
            const currentLiveNode = this.liveNodes.get(nodeId)
            if (
              liveNodeRef &&
              (liveNodeRef.disposed || (currentLiveNode && currentLiveNode !== liveNodeRef))
            ) {
              return
            }
            const current = this.db.getNode(nodeId)
            if (!current || current.model?.trim()) return
            if (current.detected_model === model && current.detected_model_source === 'session') {
              return
            }
            this.db.updateNode(nodeId, {
              detected_model: model,
              detected_model_source: 'session',
            })
            this.events.onNodesChanged(current.task_id)
          },
    })

    const nodeEnv = this.getEnvForNode(node)
    const baseEnv: NodeJS.ProcessEnv = sanitizeInheritedEnv(process.env, {
      allAgentStudioKeys: true,
    })
    const explicitEnvKeys = new Set<string>()
    const prependPaths: string[] = []
    for (const source of [nodeEnv, launch.env]) {
      for (const [key, value] of Object.entries(source)) {
        if (value === undefined) continue
        if (key.toLowerCase() === 'path') {
          prependPaths.push(...value.split(delimiter).filter(Boolean))
        } else {
          baseEnv[key] = value
          explicitEnvKeys.add(key)
        }
      }
    }
    const mergedEnv = mergeEnvPath(baseEnv, prependPaths) as Record<string, string>
    mergedEnv.TERM = 'xterm-256color'
    mergedEnv.COLORTERM = 'truecolor'
    delete mergedEnv.COLUMNS
    delete mergedEnv.LINES
    const locale = mergedEnv.LC_ALL || mergedEnv.LC_CTYPE || mergedEnv.LANG || ''
    if (!/utf-?8/i.test(locale)) {
      if (!mergedEnv.LANG || /^(?:C|POSIX)$/i.test(mergedEnv.LANG)) mergedEnv.LANG = 'en_US.UTF-8'
      if (
        process.platform === 'darwin' &&
        (!mergedEnv.LC_CTYPE || /^(?:C|POSIX)$/i.test(mergedEnv.LC_CTYPE))
      ) {
        mergedEnv.LC_CTYPE = 'UTF-8'
      }
    }
    const env = await sanitizeStaleLoopbackProxyEnv(mergedEnv, explicitEnvKeys)

    const launchArgs = await this.codexNoDaemonProbe.resolveLaunchArgs(launch, {
      startupCommand: node.startup_command,
      env,
      cwd: node.cwd,
    })
    const platformLaunch = resolveLaunchForPlatform({ ...launch, args: launchArgs }, env)
    const initialSize = this.nodeSizes.get(nodeId) ?? this.lastKnownSize
    let proc: IPty
    try {
      proc = ptySpawn(platformLaunch.command, toPtySpawnArgs(platformLaunch), {
        name: 'xterm-256color',
        cols: initialSize.cols,
        rows: initialSize.rows,
        cwd: node.cwd,
        env,
        ...(process.platform === 'win32' ? { useConpty: true } : {}),
      })
    } catch (error) {
      abortCapture.abort()
      sessionCapture?.stop()
      this.db.updateNode(nodeId, { status: 'exited', exit_code: -1 })
      this.events.onNodesChanged(node.task_id)
      throw error
    }

    const headless = new HeadlessTerminalCtor({
      cols: initialSize.cols,
      rows: initialSize.rows,
      scrollback: HEADLESS_SCROLLBACK,
      allowProposedApi: true,
      vtExtensions: {
        kittyKeyboard: true,
      },
    })
    const serialize = new SerializeAddonCtor()
    headless.loadAddon(serialize as unknown as HeadlessTerminalAddon)

    let resolveExit: () => void = () => {}
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve
    })

    const liveNode: LiveNode = {
      nodeId,
      taskId: node.task_id,
      proc,
      capabilities: launch.capabilities,
      cols: initialSize.cols,
      rows: initialSize.rows,
      headless,
      serialize,
      sgrMouse: false,
      sgrPixelsMouse: false,
      cursorVisible: true,
      kittyFlags: 0,
      kittyMainFlags: 0,
      kittyAltFlags: 0,
      kittyStackMain: [],
      kittyStackAlt: [],
      emittedReset: false,
      pendingSnapshots: new Set(),
      status: 'starting',
      bufferChunks: [],
      bufferChars: 0,
      totalCharOffset: this.charOffsetsByNodeId.get(nodeId) ?? 0,
      terminalChunks: [],
      terminalChars: 0,
      terminalFlushTimer: null,
      headlessChunks: [],
      headlessChars: 0,
      headlessTimer: null,
      logPath,
      logChunks: [],
      logBytes: 0,
      logTimer: null,
      logWriting: false,
      logDirty: false,
      userStopped: false,
      disposed: false,
      exitCode: null,
      exitPromise,
      resolveExit,
      stopPromise: null,
      quietTimer: null,
      activeCheckTimer: null,
      activeOutputChars: 0,
      lastResizeAt: 0,
      lastSubmitAt: 0,
      abortCapture,
      sessionCapture,
      startedAt,
      boundSessionId: initialSessionId,
      boundAt: startedAt,
      hasCapturedSessionSinceStart: false,
      lastSessionSignalAt: 0,
      pendingSwitchAt: 0,
      lastPromptSubmitAt: 0,
      expectedInitialSessionId: launch.freshSessionId ?? null,
      recentPrompts: [],
      promptDraft: '',
      sessionFlushTimer: null,
      promptProbeTimer: null,
      draftSlashCommand: false,
      lastStatusWrite: 0,
      userDraftChars: 0,
      userTyping: false,
      userComposing: false,
      lastUserKeyAt: 0,
      pendingCtrlXAt: 0,
      userInputSeq: 0,
      userIdleTimer: null,
      flushTimer: null,
      flushingDeferred: false,
      deferredPrompts: [],
      lastInteractionKey: null,
      activeInteraction: null,
      writer: null as unknown as NodeInputWriter,
    }
    liveNodeRef = liveNode

    // Answer identity/keyboard/cursor queries (Kitty CSI ? u, XTVERSION, DA, CPR) directly
    // from the kernel's headless terminal so background or not-yet-hydrated nodes negotiate
    // extended keys within the CLI's startup probe window. OSC theme queries stay with the renderer.
    headless.onData((reply) => {
      if (this.liveNodes.get(nodeId) !== liveNode || liveNode.userStopped) return
      if (!isKernelAnsweredTerminalReply(reply)) return
      try {
        liveNode.proc.write(reply)
      } catch {
        // Process may have exited between liveness check and reply.
      }
    })

    // Track DEC private modes that @xterm/addon-serialize@0.14 does not serialize yet.
    headless.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => {
      for (const p of params) {
        if (p === 1006) liveNode.sgrMouse = true
        else if (p === 1016) liveNode.sgrPixelsMouse = true
        else if (p === 25) liveNode.cursorVisible = true
        else if (
          (p === 47 || p === 1047 || p === 1049) &&
          headless.buffer.active.type !== 'alternate'
        ) {
          liveNode.kittyMainFlags = liveNode.kittyFlags
          liveNode.kittyFlags = liveNode.kittyAltFlags
        }
      }
      return false
    })
    headless.parser.registerCsiHandler({ prefix: '?', final: 'l' }, (params) => {
      for (const p of params) {
        if (p === 1006) liveNode.sgrMouse = false
        else if (p === 1016) liveNode.sgrPixelsMouse = false
        else if (p === 25) liveNode.cursorVisible = false
        else if (
          (p === 47 || p === 1047 || p === 1049) &&
          headless.buffer.active.type === 'alternate'
        ) {
          liveNode.kittyAltFlags = liveNode.kittyFlags
          liveNode.kittyFlags = liveNode.kittyMainFlags
        }
      }
      return false
    })
    headless.parser.registerCsiHandler({ prefix: '>', final: 'u' }, (params) => {
      const flags = firstParamNumber(params[0], 0) || 0
      const stack =
        liveNode.headless.buffer.active.type === 'alternate'
          ? liveNode.kittyStackAlt
          : liveNode.kittyStackMain
      if (stack.length >= KITTY_STACK_LIMIT) stack.shift()
      stack.push(liveNode.kittyFlags)
      liveNode.kittyFlags = flags
      return false
    })
    headless.parser.registerCsiHandler({ prefix: '<', final: 'u' }, (params) => {
      const count = Math.max(1, firstParamNumber(params[0], 1) || 1)
      const stack =
        liveNode.headless.buffer.active.type === 'alternate'
          ? liveNode.kittyStackAlt
          : liveNode.kittyStackMain
      for (let i = 0; i < count; i += 1) {
        if (stack.length === 0) {
          liveNode.kittyFlags = 0
          break
        }
        liveNode.kittyFlags = stack.pop() ?? 0
      }
      return false
    })
    headless.parser.registerCsiHandler({ prefix: '=', final: 'u' }, (params) => {
      const flags = firstParamNumber(params[0], 0) || 0
      const mode = params.length > 1 ? firstParamNumber(params[1], 1) || 1 : 1
      if (mode === 1) liveNode.kittyFlags = flags
      else if (mode === 2) liveNode.kittyFlags |= flags
      else if (mode === 3) liveNode.kittyFlags &= ~flags
      return false
    })
    const resetKittyKeyboard = () => {
      liveNode.kittyFlags = 0
      liveNode.kittyMainFlags = 0
      liveNode.kittyAltFlags = 0
      liveNode.kittyStackMain.length = 0
      liveNode.kittyStackAlt.length = 0
    }
    headless.parser.registerCsiHandler({ intermediates: '!', final: 'p' }, () => {
      liveNode.sgrMouse = false
      liveNode.sgrPixelsMouse = false
      liveNode.cursorVisible = true
      resetKittyKeyboard()
      return false
    })
    headless.parser.registerEscHandler({ final: 'c' }, () => {
      liveNode.sgrMouse = false
      liveNode.sgrPixelsMouse = false
      liveNode.cursorVisible = true
      resetKittyKeyboard()
      return false
    })

    liveNode.writer = new NodeInputWriter(
      {
        isAlive: () => this.liveNodes.get(nodeId) === liveNode,
        write: (data) => proc.write(data),
        getOutputLength: () => liveNode.totalCharOffset,
        getOutputSince: (offset) => {
          const retained = liveNode.bufferChars
          const start = Math.max(0, offset - (liveNode.totalCharOffset - retained))
          if (start === 0) return this.getBufferText(liveNode)
          return this.getBufferTail(liveNode, Math.max(0, retained - start))
        },
        getTail: () => this.getBufferTail(liveNode, 16384),
        getScreen: () => {
          this.flushHeadlessWrite(liveNode)
          return extractHeadlessViewportText(liveNode.headless)
        },
        isBracketedPasteEnabled: () => liveNode.headless.modes.bracketedPasteMode,
        onPromptSubmitted: (text) => {
          if (this.liveNodes.get(nodeId) !== liveNode) return
          this.recordSubmittedPrompt(liveNode, text)
        },
      },
      launch.capabilities
    )

    this.liveNodes.set(nodeId, liveNode)
    appendFileSync(
      logPath,
      `\r\n\x1b[2m── agent-studio started ${new Date(startedAt).toISOString()} ──\x1b[0m\r\n`
    )
    liveNode.emittedReset = true
    liveNode.headless.write(TERMINAL_SESSION_RESET)
    this.appendBufferChunk(liveNode, TERMINAL_SESSION_RESET)
    liveNode.totalCharOffset += TERMINAL_SESSION_RESET.length
    this.charOffsetsByNodeId.set(nodeId, liveNode.totalCharOffset)
    this.events.onTerminal(nodeId, TERMINAL_SESSION_RESET, liveNode.totalCharOffset)
    this.setStatus(nodeId, 'starting', null)

    proc.onData((data) => {
      if (this.liveNodes.get(nodeId) !== liveNode) return
      const out = liveNode.emittedReset ? data : `${TERMINAL_MODE_RESET}${data}`
      liveNode.emittedReset = true
      this.queueHeadlessWrite(liveNode, out)
      this.appendBufferChunk(liveNode, out)
      liveNode.totalCharOffset += out.length
      this.charOffsetsByNodeId.set(nodeId, liveNode.totalCharOffset)
      this.queueLogWrite(liveNode, data)
      this.queueTerminalEmit(liveNode, out)
      if (liveNode.userStopped) return

      const now = Date.now()
      const liveStatus = liveNode.status
      if (liveStatus === 'stopped' || liveStatus === 'exited') {
        this.setStatus(nodeId, 'running', null)
      } else if (now - liveNode.lastStatusWrite > LAST_ACTIVE_WRITE_THROTTLE_MS) {
        liveNode.lastStatusWrite = now
        this.db.updateNode(nodeId, { last_active_at: now })
      }

      if (liveStatus === 'idle') {
        const isEchoOrResize =
          liveNode.userComposing ||
          now - liveNode.lastUserKeyAt < USER_ECHO_WINDOW_MS ||
          now - liveNode.lastResizeAt < RESIZE_REDRAW_WINDOW_MS
        if (!isEchoOrResize) {
          liveNode.activeOutputChars += stripAnsi(data).replace(/\s+/g, '').length
        }
        if (!liveNode.activeCheckTimer) {
          liveNode.activeCheckTimer = setTimeout(() => {
            liveNode.activeCheckTimer = null
            this.evaluateScreenStatus(nodeId, liveNode, 'active')
          }, this.activeCheckIntervalFor(nodeId))
          liveNode.activeCheckTimer.unref?.()
        }
      } else if (liveStatus === 'starting') {
        if (!liveNode.activeCheckTimer) {
          liveNode.activeCheckTimer = setTimeout(() => {
            liveNode.activeCheckTimer = null
            this.evaluateScreenStatus(nodeId, liveNode, 'active')
          }, this.activeCheckIntervalFor(nodeId))
          liveNode.activeCheckTimer.unref?.()
        }
      }

      if (liveNode.quietTimer) clearTimeout(liveNode.quietTimer)
      liveNode.quietTimer = setTimeout(() => {
        liveNode.quietTimer = null
        this.evaluateScreenStatus(nodeId, liveNode, 'quiet')
      }, QUIET_SETTLE_MS)
      liveNode.quietTimer.unref?.()
    })

    proc.onExit(({ exitCode }) => {
      liveNode.exitCode = exitCode
      liveNode.resolveExit()
      this.flushTerminalEmit(liveNode)
      if (this.liveNodes.get(nodeId) !== liveNode) {
        if (liveNode.userStopped && !this.liveNodes.has(nodeId)) {
          const current = this.db.getNode(nodeId)
          if (current?.status === 'stopped' && current.exit_code === null) {
            this.db.updateNode(nodeId, { exit_code: exitCode })
          }
        }
        this.cleanupEntryTimers(liveNode)
        return
      }
      if (liveNode.userStopped) {
        this.queueLogWrite(
          liveNode,
          `${TERMINAL_MODE_RESET}\r\n\x1b[2m── exited (${exitCode}) ──\x1b[0m\r\n`
        )
        if (!liveNode.stopPromise) this.finalizeStoppedEntry(nodeId, liveNode)
        return
      }
      this.liveNodes.delete(nodeId)
      this.clearInteraction(nodeId, liveNode)
      this.queueLogWrite(
        liveNode,
        `${TERMINAL_MODE_RESET}\r\n\x1b[2m── exited (${exitCode}) ──\x1b[0m\r\n`
      )
      this.cleanupEntryTimers(liveNode)
      this.failDeferredPrompts(liveNode, new Error(`Agent exited (${exitCode})`))
      this.setStatus(nodeId, 'exited', exitCode)
    })
  }

  private evaluateScreenStatus(nodeId: string, liveNode: LiveNode, mode: 'active' | 'quiet') {
    if (this.liveNodes.get(nodeId) !== liveNode || liveNode.userStopped) return
    this.flushHeadlessWrite(liveNode)
    try {
      liveNode.headless.write('', () => {
        if (this.liveNodes.get(nodeId) !== liveNode || liveNode.userStopped) return
        const currentStatus = liveNode.status
        const screen = extractHeadlessViewportText(liveNode.headless)
        const { prompt, busy, ready } = analyzeRenderedScreen(screen, liveNode.capabilities)
        const now = Date.now()

        if (busy) {
          this.clearInteraction(nodeId, liveNode)
          liveNode.activeOutputChars = 0
          this.setStatus(nodeId, 'running', null)
          return
        }

        if (mode === 'active') {
          const isEchoOrResize =
            liveNode.userComposing ||
            now - liveNode.lastUserKeyAt < USER_ECHO_WINDOW_MS ||
            now - liveNode.lastResizeAt < RESIZE_REDRAW_WINDOW_MS
          if (
            currentStatus === 'idle' &&
            !ready &&
            !isEchoOrResize &&
            liveNode.activeOutputChars >= ACTIVE_STREAM_CHARS_THRESHOLD
          ) {
            liveNode.activeOutputChars = 0
            this.setStatus(nodeId, 'running', null)
          }
          return
        }

        if (ready) {
          this.clearInteraction(nodeId, liveNode)
          liveNode.activeOutputChars = 0
          if (
            currentStatus === 'starting' ||
            !liveNode.hasCapturedSessionSinceStart ||
            (liveNode.lastSessionSignalAt > 0 &&
              now - liveNode.lastSessionSignalAt < SESSION_SWITCH_WINDOW_MS)
          ) {
            liveNode.sessionCapture?.flushNow()
          }
          const clearExitCode =
            currentStatus === 'starting' ||
            currentStatus === 'stopped' ||
            currentStatus === 'exited'
          this.setStatus(nodeId, 'idle', clearExitCode ? null : undefined)
          return
        }

        this.setInteraction(nodeId, liveNode, prompt)
        if (
          currentStatus === 'starting' ||
          currentStatus === 'stopped' ||
          currentStatus === 'exited'
        ) {
          this.setStatus(nodeId, 'running', null)
        }
      })
    } catch {
      // Headless terminal may already be disposing.
    }
  }

  private clearActivityTimers(liveNode: LiveNode) {
    if (liveNode.quietTimer) {
      clearTimeout(liveNode.quietTimer)
      liveNode.quietTimer = null
    }
    if (liveNode.activeCheckTimer) {
      clearTimeout(liveNode.activeCheckTimer)
      liveNode.activeCheckTimer = null
    }
    if (liveNode.userIdleTimer) {
      clearTimeout(liveNode.userIdleTimer)
      liveNode.userIdleTimer = null
    }
    if (liveNode.flushTimer) {
      clearTimeout(liveNode.flushTimer)
      liveNode.flushTimer = null
    }
    if (liveNode.sessionFlushTimer) {
      clearTimeout(liveNode.sessionFlushTimer)
      liveNode.sessionFlushTimer = null
    }
    if (liveNode.promptProbeTimer) {
      clearTimeout(liveNode.promptProbeTimer)
      liveNode.promptProbeTimer = null
    }
  }

  private cleanupEntryTimers(liveNode: LiveNode) {
    this.flushTerminalEmit(liveNode)
    this.flushLogAsync(liveNode)
    this.flushHeadlessWrite(liveNode)
    this.clearActivityTimers(liveNode)
    liveNode.sessionCapture?.stop()
    liveNode.abortCapture.abort()
    for (const release of [...liveNode.pendingSnapshots]) {
      try {
        release()
      } catch {
        // Ignore snapshot release errors during teardown.
      }
    }
    liveNode.pendingSnapshots.clear()
    if (liveNode.disposed) return
    liveNode.disposed = true
    try {
      liveNode.serialize.dispose()
    } catch {
      // Ignore already-disposed addon.
    }
    try {
      liveNode.headless.dispose()
    } catch {
      // Ignore already-disposed headless terminal.
    }
  }

  private failDeferredPrompts(liveNode: LiveNode, error: Error) {
    for (const item of liveNode.deferredPrompts.splice(0)) {
      try {
        item.onFailed?.(error)
      } catch {
        // Ignore callback failure during teardown.
      }
    }
  }

  isUserTyping(nodeId: string): boolean {
    const liveNode = this.liveNodes.get(nodeId)
    if (!liveNode) return false
    return liveNode.userComposing || liveNode.userTyping
  }

  getDeferredPromptCount(nodeId: string): number {
    return this.liveNodes.get(nodeId)?.deferredPrompts.length ?? 0
  }

  setUserComposing(nodeId: string, composing: boolean) {
    const liveNode = this.liveNodes.get(nodeId)
    if (!liveNode || liveNode.userStopped) return
    liveNode.userComposing = composing
    if (composing) {
      liveNode.lastUserKeyAt = Date.now()
      if (liveNode.flushTimer) {
        clearTimeout(liveNode.flushTimer)
        liveNode.flushTimer = null
      }
      if (liveNode.userIdleTimer) {
        clearTimeout(liveNode.userIdleTimer)
        liveNode.userIdleTimer = null
      }
    } else if (!liveNode.userTyping && liveNode.deferredPrompts.length > 0) {
      this.scheduleDeferredFlush(nodeId, FLUSH_AFTER_CLEAR_MS)
    }
  }

  private scheduleDeferredFlush(nodeId: string, delayMs: number) {
    const liveNode = this.liveNodes.get(nodeId)
    if (!liveNode || liveNode.deferredPrompts.length === 0) return
    if (liveNode.flushTimer) clearTimeout(liveNode.flushTimer)
    liveNode.flushTimer = setTimeout(() => {
      liveNode.flushTimer = null
      void this.flushDeferredPrompts(nodeId)
    }, delayMs)
  }

  private async flushDeferredPrompts(nodeId: string) {
    const liveNode = this.liveNodes.get(nodeId)
    if (!liveNode || liveNode.flushingDeferred) return
    if (this.isUserTyping(nodeId)) return
    liveNode.flushingDeferred = true
    try {
      while (
        this.liveNodes.get(nodeId) === liveNode &&
        !liveNode.userStopped &&
        liveNode.deferredPrompts.length > 0
      ) {
        if (this.isUserTyping(nodeId)) break
        const next = liveNode.deferredPrompts.shift()
        if (!next) break
        let deferredAgain = false
        try {
          await liveNode.writer.enqueue(async () => {
            if (this.liveNodes.get(nodeId) !== liveNode) {
              throw new Error('Agent is not running')
            }
            if (this.isUserTyping(nodeId)) {
              liveNode.deferredPrompts.unshift(next)
              deferredAgain = true
              return
            }
            await liveNode.writer.waitForPrompt(8000)
            if (this.isUserTyping(nodeId)) {
              liveNode.deferredPrompts.unshift(next)
              deferredAgain = true
              return
            }
            await liveNode.writer.submitPromptNow(next.text)
            liveNode.lastSubmitAt = Date.now()
            liveNode.activeOutputChars = 0
            this.setStatus(nodeId, 'running')
          })
          if (deferredAgain) break
          try {
            next.onDelivered?.()
          } catch {
            // Ignore callback failure during teardown.
          }
        } catch (error) {
          if (!deferredAgain) {
            try {
              next.onFailed?.(error)
            } catch {
              // Ignore callback failure during teardown.
            }
          }
        }
      }
    } finally {
      liveNode.flushingDeferred = false
    }
  }

  async waitUntilReady(nodeId: string, timeoutMs = 10000): Promise<void> {
    const liveNode = this.liveNodes.get(nodeId)
    if (!liveNode) throw new Error('Agent is not running; start it first')
    await liveNode.writer.waitForPrompt(timeoutMs)
  }

  async submitPrompt(
    nodeId: string,
    text: string,
    options: {
      interrupt?: boolean
      readyTimeoutMs?: number
      strictReady?: boolean
      settleMs?: number
      verifySubmit?: boolean
      onBlockerChange?: (reason: string | null) => void
      onSending?: () => void
      onDelivered?: () => void
      onFailed?: (error: unknown) => void
    } = {}
  ): Promise<'delivered' | 'queued'> {
    const liveNode = this.liveNodes.get(nodeId)
    if (!liveNode || liveNode.userStopped) throw new Error('Agent is not running; start it first')

    if (!options.interrupt && (this.isUserTyping(nodeId) || liveNode.deferredPrompts.length > 0)) {
      liveNode.deferredPrompts.push({
        text,
        onDelivered: options.onDelivered,
        onFailed: options.onFailed,
      })
      if (!this.isUserTyping(nodeId)) {
        this.scheduleDeferredFlush(nodeId, 80)
      }
      return 'queued'
    }

    if (options.interrupt) {
      liveNode.userDraftChars = 0
      liveNode.userTyping = false
      liveNode.userComposing = false
    }

    let result: 'delivered' | 'queued' = 'delivered'
    await liveNode.writer.enqueue(async () => {
      if (this.liveNodes.get(nodeId) !== liveNode)
        throw new Error('Agent is not running; start it first')
      if (options.interrupt) {
        liveNode.writer.writeRaw('\u001b')
        await new Promise((r) => setTimeout(r, 300))
      }
      const deadline = Date.now() + (options.readyTimeoutMs ?? 8000)
      const maxAttempts = options.verifySubmit ? 3 : 1
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const remaining = Math.max(1000, deadline - Date.now())
        await liveNode.writer.waitForPrompt({
          timeoutMs: remaining,
          strictReady: options.strictReady,
          settleMs: options.settleMs,
          onBlockerChange: options.onBlockerChange,
        })
        if (!options.interrupt && this.isUserTyping(nodeId)) {
          liveNode.deferredPrompts.push({
            text,
            onDelivered: options.onDelivered,
            onFailed: options.onFailed,
          })
          result = 'queued'
          return
        }
        options.onSending?.()
        const submitResult = await liveNode.writer.submitPromptNow(text, {
          verifySubmit: options.verifySubmit,
        })
        if (!submitResult.blockedBy) {
          liveNode.lastSubmitAt = Date.now()
          liveNode.activeOutputChars = 0
          this.setStatus(nodeId, 'running')
          return
        }
        options.onBlockerChange?.(submitResult.blockedBy)
        if (attempt === maxAttempts - 1) {
          throw new Error(
            `终端出现交互弹窗（${submitResult.blockedBy}），请在终端确认后重试发送接力`
          )
        }
      }
    })
    return result
  }

  async interrupt(nodeId: string) {
    const liveNode = this.liveNodes.get(nodeId)
    if (!liveNode || liveNode.userStopped) return
    liveNode.userDraftChars = 0
    liveNode.userTyping = false
    liveNode.userComposing = false
    await liveNode.writer.interrupt()
    if (this.liveNodes.get(nodeId) !== liveNode) return
    this.evaluateScreenStatus(nodeId, liveNode, 'quiet')
    if (liveNode.quietTimer) clearTimeout(liveNode.quietTimer)
    liveNode.quietTimer = setTimeout(() => {
      liveNode.quietTimer = null
      this.evaluateScreenStatus(nodeId, liveNode, 'quiet')
    }, INTERRUPT_RECHECK_MS)
  }

  private isDirectSubmitInput(data: string): boolean {
    if (!data || isTerminalProtocolReply(data) || isKittyKeyReleaseSeq(data)) return false
    if (isSubmitEnterSeq(data)) return true
    if (data.includes('\u001b[200~') || isModifiedNewlineSeq(data)) return false
    if (TRAILING_CR_RE.test(data)) return true
    const trailing = data.match(TRAILING_KEY_SEQ_RE)?.[1]
    return trailing ? isSubmitEnterSeq(trailing) : false
  }

  private extractDirectSubmitText(data: string): string | null {
    if (!this.isDirectSubmitInput(data)) return null
    if (isSubmitEnterSeq(data)) return ''
    if (TRAILING_CR_RE.test(data)) return data.slice(0, -1)
    const trailing = data.match(TRAILING_KEY_SEQ_RE)?.[1]
    return trailing ? data.slice(0, -trailing.length) : ''
  }

  private trackUserTerminalInput(liveNode: LiveNode, data: string): 'submit' | 'clear' | null {
    if (!data || isTerminalProtocolReply(data) || isKittyKeyReleaseSeq(data)) return null

    // Ctrl+N / Ctrl+X (OpenCode leader, new-session shortcuts) may start a fresh session.
    if (data.includes('\x0e') || data.includes('\x18') || isCtrlNSeq(data) || isCtrlXSeq(data)) {
      this.noteSessionSwitchSignal(liveNode)
    }

    const now = Date.now()
    const inCtrlXChord =
      liveNode.pendingCtrlXAt > 0 && now - liveNode.pendingCtrlXAt <= CTRL_X_CHORD_WINDOW_MS
    liveNode.pendingCtrlXAt = isCtrlXSeq(data) ? now : 0

    const clearIdle = () => {
      if (liveNode.userIdleTimer) {
        clearTimeout(liveNode.userIdleTimer)
        liveNode.userIdleTimer = null
      }
    }
    const clearFlush = () => {
      if (liveNode.flushTimer) {
        clearTimeout(liveNode.flushTimer)
        liveNode.flushTimer = null
      }
    }
    const finishDraftSubmit = () => {
      clearIdle()
      const wasSlash = liveNode.draftSlashCommand
      const submittedDraft = liveNode.promptDraft
      liveNode.promptDraft = ''
      if (submittedDraft) {
        this.recordSubmittedPrompt(liveNode, submittedDraft)
      } else if (wasSlash) {
        this.noteSessionSwitchSignal(liveNode)
      }
      liveNode.draftSlashCommand = false
      liveNode.userDraftChars = 0
      liveNode.userTyping = false
      liveNode.userComposing = false
      liveNode.lastUserKeyAt = Date.now()
      if (liveNode.deferredPrompts.length > 0) {
        this.scheduleDeferredFlush(liveNode.nodeId, FLUSH_AFTER_SUBMIT_MS)
      }
    }

    // Ctrl+Enter, Ctrl+X Ctrl+S, or Ctrl+X Enter submits/flushes the CLI queue immediately
    // rather than stashing the draft like standalone Ctrl+S.
    if (
      isCtrlEnterSeq(data) ||
      isCtrlXSubmitSeq(data) ||
      (inCtrlXChord && (isCtrlSSeq(data) || isSubmitEnterSeq(data)))
    ) {
      finishDraftSubmit()
      return 'submit'
    }

    // Plain Enter (or single-line command ending with Enter outside bracketed paste) submits draft.
    const submitPrefix = this.extractDirectSubmitText(data)
    if (submitPrefix !== null) {
      this.appendPromptDraft(liveNode, submitPrefix)
      finishDraftSubmit()
      return 'submit'
    }

    // Ctrl+C / Ctrl+U / Ctrl+D / Ctrl+S / standalone Esc (legacy or Kitty CSI u) clears/stashes draft.
    if (isDraftClearControlSeq(data)) {
      clearIdle()
      liveNode.draftSlashCommand = false
      liveNode.promptDraft = ''
      liveNode.userDraftChars = 0
      liveNode.userTyping = false
      liveNode.userComposing = false
      liveNode.lastUserKeyAt = Date.now()
      if (liveNode.deferredPrompts.length > 0) {
        this.scheduleDeferredFlush(liveNode.nodeId, FLUSH_AFTER_CLEAR_MS)
      }
      return 'clear'
    }

    // Shift+Enter / Alt+Enter / Ctrl+J adds a newline inside the active draft.
    if (isModifiedNewlineSeq(data)) {
      clearIdle()
      clearFlush()
      this.appendPromptDraft(liveNode, ' ')
      liveNode.userDraftChars = Math.max(1, liveNode.userDraftChars + 1)
      liveNode.userTyping = true
      liveNode.lastUserKeyAt = Date.now()
      return null
    }

    // Backspace / Forward Delete
    if (isBackspaceSeq(data) || isForwardDeleteSeq(data)) {
      clearFlush()
      const deletions = Math.max(1, (data.match(DELETE_KEYS_MATCH_RE) ?? []).length)
      this.trimPromptDraft(liveNode, deletions)
      liveNode.userDraftChars = Math.max(0, liveNode.userDraftChars - deletions)
      if (liveNode.userDraftChars === 0) liveNode.draftSlashCommand = false
      liveNode.lastUserKeyAt = Date.now()
      if (liveNode.userDraftChars > 0) {
        clearIdle()
        liveNode.userTyping = true
      } else {
        liveNode.userTyping = true
        clearIdle()
        liveNode.userIdleTimer = setTimeout(() => {
          liveNode.userIdleTimer = null
          if (this.liveNodes.get(liveNode.nodeId) !== liveNode) return
          if (liveNode.userDraftChars === 0 && !liveNode.userComposing) {
            liveNode.userTyping = false
            if (liveNode.deferredPrompts.length > 0) {
              this.scheduleDeferredFlush(liveNode.nodeId, 120)
            }
          }
        }, USER_EMPTY_GRACE_MS)
      }
      return null
    }

    // Arrow/cursor navigation (Up arrow can recall shell/CLI history into the input box).
    if (CURSOR_NAV_RE.test(data)) {
      liveNode.promptDraft = ''
      if (HISTORY_UP_RE.test(data)) {
        clearIdle()
        clearFlush()
        liveNode.userDraftChars = Math.max(1, liveNode.userDraftChars)
        liveNode.userTyping = true
        liveNode.lastUserKeyAt = Date.now()
      } else if (liveNode.userTyping) {
        clearFlush()
        liveNode.lastUserKeyAt = Date.now()
      }
      return null
    }

    // Bracketed paste or normal printable text (ASCII / Unicode / CJK).
    const hadBracketedPaste = data.includes('\u001b[200~')
    const stripped = stripTerminalInputControls(data)
    const printable = [...stripped].length

    if (printable > 0 || (hadBracketedPaste && /[\r\n]/.test(data))) {
      clearIdle()
      clearFlush()
      if (liveNode.userDraftChars === 0) {
        liveNode.draftSlashCommand = stripped.trimStart().startsWith('/')
      }
      this.appendPromptDraft(liveNode, hadBracketedPaste ? data.replace(/\r?\n+/g, ' ') : data)
      liveNode.userDraftChars += Math.max(1, printable)
      liveNode.userTyping = true
      liveNode.lastUserKeyAt = Date.now()
    }
    return null
  }

  writeInput(nodeId: string, data: string) {
    const liveNode = this.liveNodes.get(nodeId)
    if (!liveNode || liveNode.userStopped) throw new Error('Agent is not running')
    if (data && !isTerminalProtocolReply(data) && !isKittyKeyReleaseSeq(data)) {
      liveNode.userInputSeq += 1
    }
    liveNode.writer.writeUserInput(data, () => {
      if (this.liveNodes.get(nodeId) !== liveNode) return
      const tracked = this.trackUserTerminalInput(liveNode, data)
      if (tracked === 'submit' || this.isDirectSubmitInput(data)) {
        liveNode.lastSubmitAt = Date.now()
        liveNode.lastUserKeyAt = 0
        liveNode.activeOutputChars = 0
        this.setStatus(nodeId, 'running')
        // Ensure pressing Enter on an empty prompt (which may emit zero PTY bytes) settles back to idle.
        if (liveNode.quietTimer) clearTimeout(liveNode.quietTimer)
        liveNode.quietTimer = setTimeout(() => {
          liveNode.quietTimer = null
          if (this.liveNodes.get(nodeId) !== liveNode) return
          this.evaluateScreenStatus(nodeId, liveNode, 'quiet')
        }, QUIET_SETTLE_MS)
      } else if (tracked === 'clear' || isDraftClearControlSeq(data)) {
        if (liveNode.quietTimer) clearTimeout(liveNode.quietTimer)
        liveNode.quietTimer = setTimeout(() => {
          liveNode.quietTimer = null
          if (this.liveNodes.get(nodeId) !== liveNode) return
          this.evaluateScreenStatus(nodeId, liveNode, 'quiet')
        }, INTERRUPT_RECHECK_MS)
      }
    })
  }

  resize(nodeId: string, cols: number, rows: number) {
    if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols < 2 || rows < 2) return
    const nextCols = Math.floor(cols)
    const nextRows = Math.floor(rows)
    this.nodeSizes.set(nodeId, { cols: nextCols, rows: nextRows })
    this.lastKnownSize = { cols: nextCols, rows: nextRows }
    const liveNode = this.liveNodes.get(nodeId)
    if (!liveNode) return
    if (liveNode.cols === nextCols && liveNode.rows === nextRows) return
    liveNode.cols = nextCols
    liveNode.rows = nextRows
    liveNode.lastResizeAt = Date.now()
    this.flushHeadlessWrite(liveNode)
    try {
      liveNode.headless.resize(nextCols, nextRows)
    } catch {
      // Headless terminal may already be disposing.
    }
    try {
      liveNode.proc.resize(nextCols, nextRows)
    } catch {
      // Process may have exited between isLive and resize.
    }
  }

  captureShutdownRecoverySnapshot(): RecoveryEntry[] {
    const now = Date.now()
    const entries: RecoveryEntry[] = []
    for (const [nodeId, liveNode] of this.liveNodes) {
      if (liveNode.userStopped) continue
      let node = this.db.getNode(nodeId)
      if (!node) continue
      const task = this.db.getTask(node.task_id)
      if (!task) continue

      liveNode.sessionCapture?.flushNow()
      node = this.db.getNode(nodeId) ?? node
      if (!node.session_id) {
        const captured = extractSessionIdFromCommand(node.startup_command)
        if (captured) {
          this.db.updateNode(nodeId, { session_id: captured })
          node = this.db.getNode(nodeId) ?? { ...node, session_id: captured }
        }
      }

      this.flushHeadlessWrite(liveNode)
      const screen = extractHeadlessViewportText(liveNode.headless)
      const {
        prompt,
        busy: busyScreen,
        ready: readyPrompt,
      } = analyzeRenderedScreen(screen, liveNode.capabilities)
      const hadInteraction = Boolean(liveNode.activeInteraction) || Boolean(prompt)
      const resumable = hasResumableSession(node)
      const needsContinue = shouldAutoContinueNode({
        status: node.status,
        busyScreen,
        readyPrompt,
        hadInteraction,
        hasResumableSession: resumable,
      })

      entries.push({
        node_id: node.id,
        task_id: node.task_id,
        project_id: task.project_id,
        node_name: node.name,
        source: 'shutdown',
        was_status: node.status,
        needs_continue: needsContinue,
        had_interaction: hadInteraction,
        session_id: node.session_id,
        priority: recoveryPriority(node, needsContinue),
        state: 'pending',
        error: null,
        captured_at: now,
        continued_at: null,
        updated_at: now,
      })
    }
    return entries
  }

  async waitUntilReadyForRecovery(
    nodeId: string,
    timeoutMs = 25000
  ): Promise<{
    ready: boolean
    reason?: 'stopped' | 'interaction' | 'user_input' | 'already_busy' | 'timeout'
  }> {
    const liveNode = this.liveNodes.get(nodeId)
    if (!liveNode || liveNode.userStopped) return { ready: false, reason: 'stopped' }
    const startedAt = Date.now()
    const baselineSeq = liveNode.userInputSeq

    try {
      await liveNode.writer.waitForPrompt({ timeoutMs, settleMs: 900 })
    } catch {
      if (this.liveNodes.get(nodeId) !== liveNode || liveNode.userStopped) {
        return { ready: false, reason: 'stopped' }
      }
    }
    if (this.liveNodes.get(nodeId) !== liveNode || liveNode.userStopped) {
      return { ready: false, reason: 'stopped' }
    }

    this.flushHeadlessWrite(liveNode)
    await new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        resolve()
      }
      const timer = setTimeout(finish, 1000)
      timer.unref?.()
      try {
        liveNode.headless.write('', () => {
          clearTimeout(timer)
          finish()
        })
      } catch {
        clearTimeout(timer)
        finish()
      }
    })
    if (this.liveNodes.get(nodeId) !== liveNode || liveNode.userStopped) {
      return { ready: false, reason: 'stopped' }
    }
    const screen = extractHeadlessViewportText(liveNode.headless)
    const { prompt, busy, ready } = analyzeRenderedScreen(screen, liveNode.capabilities)
    if (liveNode.activeInteraction || prompt) {
      return { ready: false, reason: 'interaction' }
    }
    if (liveNode.userInputSeq > baselineSeq || liveNode.lastUserKeyAt > startedAt) {
      return { ready: false, reason: 'user_input' }
    }
    if (busy) {
      return { ready: false, reason: 'already_busy' }
    }
    if (!ready) {
      return { ready: false, reason: 'timeout' }
    }
    return { ready: true }
  }

  async sendRecoveryContinue(nodeId: string): Promise<boolean> {
    const liveNode = this.liveNodes.get(nodeId)
    if (!liveNode || liveNode.userStopped) return false
    return liveNode.writer.enqueue(async () => {
      if (this.liveNodes.get(nodeId) !== liveNode || liveNode.userStopped) return false
      const result = await liveNode.writer.submitPromptNow('continue', { verifySubmit: true })
      if (result.blockedBy || this.liveNodes.get(nodeId) !== liveNode || liveNode.userStopped)
        return false
      liveNode.lastSubmitAt = Date.now()
      liveNode.activeOutputChars = 0
      this.setStatus(nodeId, 'running')
      return true
    })
  }

  private finalizeStoppedEntry(nodeId: string, liveNode: LiveNode) {
    this.flushTerminalEmit(liveNode)
    this.flushHeadlessWrite(liveNode)
    if (this.liveNodes.get(nodeId) !== liveNode) {
      this.cleanupEntryTimers(liveNode)
      return
    }
    this.liveNodes.delete(nodeId)
    this.clearInteraction(nodeId, liveNode)
    this.cleanupEntryTimers(liveNode)
    const resetOffset =
      (this.charOffsetsByNodeId.get(nodeId) ?? liveNode.totalCharOffset) +
      TERMINAL_MODE_RESET.length
    this.charOffsetsByNodeId.set(nodeId, resetOffset)
    this.events.onTerminal(nodeId, TERMINAL_MODE_RESET, resetOffset)
    this.setStatus(nodeId, 'stopped', liveNode.exitCode ?? null)
  }

  async stop(nodeId: string, options?: { graceful?: boolean; waitMs?: number }): Promise<void> {
    const liveNode = this.liveNodes.get(nodeId)
    if (!liveNode) {
      const node = this.db.getNode(nodeId)
      if (node && node.status !== 'stopped') {
        this.db.updateNode(nodeId, { status: 'stopped' })
        this.events.onNodesChanged(node.task_id)
      }
      return
    }
    if (liveNode.stopPromise) return liveNode.stopPromise
    liveNode.userStopped = true
    this.clearActivityTimers(liveNode)
    this.clearInteraction(nodeId, liveNode)
    this.failDeferredPrompts(liveNode, new Error('Agent stopped'))
    liveNode.sessionCapture?.flushNow()
    const run = this.runStop(nodeId, liveNode, options).finally(() => {
      liveNode.stopPromise = null
    })
    liveNode.stopPromise = run
    return run
  }

  private async runStop(
    nodeId: string,
    liveNode: LiveNode,
    options?: { graceful?: boolean; waitMs?: number }
  ): Promise<void> {
    const isWindows = process.platform === 'win32'
    const pid = liveNode.proc.pid

    if (options?.graceful) {
      const waitMs = options.waitMs ?? (isWindows ? 1500 : 3000)
      if (isWindows) {
        try {
          liveNode.proc.write('\x03')
        } catch {
          // Already gone.
        }
        const secondCtrlC = setTimeout(() => {
          if (!this.isPidAlive(pid)) return
          try {
            liveNode.proc.write('\x03')
          } catch {
            // Already gone.
          }
        }, 250)
        secondCtrlC.unref?.()
        await Promise.race([liveNode.exitPromise, sleep(waitMs)])
        clearTimeout(secondCtrlC)
        if (this.isPidAlive(pid)) {
          try {
            liveNode.proc.kill()
          } catch {
            // Already gone.
          }
          await killProcessTreeWindows(pid)
          await Promise.race([liveNode.exitPromise, sleep(250)])
        }
      } else {
        try {
          if (pid > 0) {
            try {
              process.kill(-pid, 'SIGTERM')
            } catch {
              liveNode.proc.kill('SIGTERM')
            }
          } else {
            liveNode.proc.kill('SIGTERM')
          }
        } catch {
          // Already gone.
        }
        await Promise.race([liveNode.exitPromise, sleep(waitMs)])
        if (this.isPidAlive(pid)) {
          try {
            process.kill(-pid, 'SIGKILL')
          } catch {
            try {
              liveNode.proc.kill('SIGKILL')
            } catch {
              // Already reaped.
            }
          }
          await Promise.race([liveNode.exitPromise, sleep(250)])
        }
      }
      this.finalizeStoppedEntry(nodeId, liveNode)
      return
    }

    try {
      if (!isWindows && pid > 0) {
        try {
          process.kill(-pid, 'SIGHUP')
        } catch {
          liveNode.proc.kill()
        }
      } else {
        liveNode.proc.kill()
      }
    } catch {
      // Already gone.
    }
    setTimeout(() => {
      if (isWindows) {
        if (this.isPidAlive(pid)) void killProcessTreeWindows(pid)
      } else {
        try {
          liveNode.proc.kill('SIGKILL')
        } catch {
          // Already reaped.
        }
      }
    }, 1500).unref()
    await Promise.race([
      liveNode.exitPromise,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 450)
        timer.unref?.()
      }),
    ])
    if (isWindows && this.isPidAlive(pid)) {
      await killProcessTreeWindows(pid)
    }
    this.finalizeStoppedEntry(nodeId, liveNode)
  }

  async stopAll(options?: { graceful?: boolean; waitMs?: number }) {
    await Promise.all([...this.liveNodes.keys()].map((id) => this.stop(id, options)))
    await this.flushPendingLogs()
  }
}
