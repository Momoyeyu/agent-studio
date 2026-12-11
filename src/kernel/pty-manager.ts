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
  capturedSinceStart: boolean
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
  if (peer.boundSessionId || peer.capturedSinceStart) return false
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
  !peer.capturedSinceStart &&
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
  if (self.expectedInitialSessionId && !self.boundSessionId && !self.capturedSinceStart) {
    if (candidate.id === self.expectedInitialSessionId) return false
    if (now - self.startedAt < EXPECTED_SESSION_GRACE_MS) return true
  }

  // Transcript formats that record their fork origin (Codex session_meta) identify the source node.
  if (candidate.parentId) {
    if (candidate.parentId === self.boundSessionId) return false
    if (peers.some((peer) => peer.boundSessionId === candidate.parentId)) return true
  }
  if (candidate.lineageMatch && self.boundSessionId) return false

  const selfInitial = !self.boundSessionId && !self.capturedSinceStart
  const selfSwitch = isPeerSwitchPending(self, now)
  // Sharing a cwd: transcript-lineage forks (--resume, auto-compact) provably belong to this
  // node. agy/gemini/qwen/kimi/opencode resume the exact same session in place rather than
  // forking on startup, so bound nodes on those brands never adopt a sibling's new session.
  const selfResumeWindow =
    Boolean(self.boundSessionId) &&
    !RESUME_IN_PLACE_BRANDS.has(self.brand) &&
    !self.capturedSinceStart &&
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
  totalChars: number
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
  capturedSinceStart: boolean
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
  private live = new Map<string, LiveNode>()
  private offsets = new Map<string, number>()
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
    const entry = this.live.get(nodeId)
    return Boolean(entry && !entry.userStopped)
  }

  flushSessionCapture(nodeId: string): string | null {
    return this.live.get(nodeId)?.sessionCapture?.flushNow() ?? null
  }

  private noteSessionSwitchSignal(entry: LiveNode) {
    entry.lastSessionSignalAt = Date.now()
    entry.pendingSwitchAt = entry.lastSessionSignalAt
    if (entry.sessionFlushTimer) clearTimeout(entry.sessionFlushTimer)
    entry.sessionFlushTimer = setTimeout(() => {
      entry.sessionFlushTimer = null
      if (this.live.get(entry.nodeId) !== entry || entry.userStopped) return
      entry.sessionCapture?.flushNow()
    }, SESSION_SIGNAL_FLUSH_MS)
    entry.sessionFlushTimer.unref?.()
  }

  private appendPromptDraft(entry: LiveNode, rawText: string) {
    if (!rawText) return
    const cleaned = stripTerminalInputControls(rawText.replace(/\r?\n+/g, ' '))
    if (!cleaned) return
    entry.promptDraft = (entry.promptDraft + cleaned).slice(-MAX_PROMPT_DRAFT_CHARS)
  }

  private trimPromptDraft(entry: LiveNode, count: number) {
    if (!entry.promptDraft || count <= 0) return
    const chars = [...entry.promptDraft]
    entry.promptDraft = chars.slice(0, Math.max(0, chars.length - count)).join('')
  }

  // In-memory only: used to disambiguate concurrent same-cwd transcripts by first user prompt.
  private recordSubmittedPrompt(entry: LiveNode, rawText: string) {
    const now = Date.now()
    entry.lastPromptSubmitAt = now
    const normalized = normalizeSessionPromptText(rawText)
    if (rawText.trimStart().startsWith('/') || normalized.startsWith('/')) {
      this.noteSessionSwitchSignal(entry)
    } else if (normalized.length >= 2) {
      entry.recentPrompts.push({ text: normalized, submittedAt: now })
      entry.recentPrompts = entry.recentPrompts
        .filter((item) => now - item.submittedAt < SESSION_SWITCH_WINDOW_MS)
        .slice(-RECENT_PROMPT_LIMIT)
    }
    if (!entry.capturedSinceStart || entry.pendingSwitchAt > 0) {
      if (entry.promptProbeTimer) clearTimeout(entry.promptProbeTimer)
      entry.promptProbeTimer = setTimeout(() => {
        entry.promptProbeTimer = null
        if (this.live.get(entry.nodeId) !== entry || entry.userStopped) return
        if (!entry.capturedSinceStart || entry.pendingSwitchAt > 0) {
          entry.sessionCapture?.flushNow()
        }
      }, 900)
      entry.promptProbeTimer.unref?.()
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
    for (const [otherId, other] of this.live) {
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
    const self = this.live.get(nodeId)
    if (!self) return false
    const node = this.db.getNode(nodeId)
    if (!node) return false
    const brand = self.capabilities?.brand ?? 'generic'
    const cwdKey = this.normalizeCwdKey(cwd)
    const peers: SessionPeerState[] = []
    for (const [peerId, peer] of this.live) {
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
          capturedSinceStart: peer.capturedSinceStart,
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
        capturedSinceStart: self.capturedSinceStart,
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
      const entry = this.live.get(id)
      if (entry) this.flushHeadlessWrite(entry)
    }
  }

  clearFocusedNode(): void {
    this.hasFocusSubscriber = false
    this.focusedNodeIds.clear()
    for (const entry of this.live.values()) this.flushHeadlessWrite(entry)
  }

  private isBackgroundNode(entry: LiveNode): boolean {
    if (!this.hasFocusSubscriber || this.focusedNodeIds.has(entry.nodeId)) return false
    return Date.now() - entry.lastUserKeyAt >= TERMINAL_ECHO_IMMEDIATE_MS
  }

  private activeCheckIntervalFor(nodeId: string): number {
    return this.hasFocusSubscriber && !this.focusedNodeIds.has(nodeId)
      ? ACTIVE_CHECK_BG_INTERVAL_MS
      : ACTIVE_CHECK_INTERVAL_MS
  }

  private queueHeadlessWrite(entry: LiveNode, data: string) {
    if (!data) return
    if (!this.isBackgroundNode(entry)) {
      if (entry.headlessChunks.length > 0) {
        entry.headlessChunks.push(data)
        this.flushHeadlessWrite(entry)
      } else {
        entry.headless.write(data)
      }
      return
    }
    entry.headlessChunks.push(data)
    entry.headlessChars += data.length
    if (entry.headlessChars >= HEADLESS_BG_IMMEDIATE_CHARS) {
      this.flushHeadlessWrite(entry)
      return
    }
    if (!entry.headlessTimer) {
      entry.headlessTimer = setTimeout(() => {
        entry.headlessTimer = null
        if (this.live.get(entry.nodeId) !== entry) return
        this.flushHeadlessWrite(entry)
      }, HEADLESS_BG_BATCH_MS)
      entry.headlessTimer.unref?.()
    }
  }

  private flushHeadlessWrite(entry: LiveNode) {
    if (entry.headlessTimer) {
      clearTimeout(entry.headlessTimer)
      entry.headlessTimer = null
    }
    if (entry.headlessChunks.length === 0) return
    const data =
      entry.headlessChunks.length === 1
        ? (entry.headlessChunks[0] ?? '')
        : entry.headlessChunks.join('')
    entry.headlessChunks = []
    entry.headlessChars = 0
    try {
      entry.headless.write(data)
    } catch {
      // Headless terminal may already be disposing.
    }
  }

  private appendBufferChunk(entry: LiveNode, chunk: string) {
    if (!chunk) return
    entry.bufferChunks.push(chunk)
    entry.bufferChars += chunk.length
    if (entry.bufferChars <= BUFFER_LIMIT) return
    const target = Math.floor(BUFFER_LIMIT / 2)
    while (
      entry.bufferChunks.length > 1 &&
      entry.bufferChars - (entry.bufferChunks[0]?.length ?? 0) >= target
    ) {
      const dropped = entry.bufferChunks.shift()
      if (dropped) entry.bufferChars -= dropped.length
    }
    if (entry.bufferChars > BUFFER_LIMIT) {
      const trimmed = trimRingBuffer(this.getBufferText(entry), target)
      entry.bufferChunks = trimmed ? [trimmed] : []
      entry.bufferChars = trimmed.length
    }
  }

  private getBufferText(entry: LiveNode): string {
    if (entry.bufferChunks.length === 0) return ''
    return entry.bufferChunks.length === 1
      ? (entry.bufferChunks[0] ?? '')
      : entry.bufferChunks.join('')
  }

  private getBufferTail(entry: LiveNode, maxChars: number): string {
    if (entry.bufferChars <= maxChars) return this.getBufferText(entry)
    let remaining = maxChars
    const parts: string[] = []
    for (let i = entry.bufferChunks.length - 1; i >= 0 && remaining > 0; i -= 1) {
      const chunk = entry.bufferChunks[i] ?? ''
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

  private queueTerminalEmit(entry: LiveNode, data: string) {
    if (!data) return
    entry.terminalChunks.push(data)
    entry.terminalChars += data.length
    const userTypingNow = Date.now() - entry.lastUserKeyAt < TERMINAL_ECHO_IMMEDIATE_MS
    if (userTypingNow || entry.terminalChars >= TERMINAL_IMMEDIATE_CHARS) {
      this.flushTerminalEmit(entry)
      return
    }
    if (!entry.terminalFlushTimer) {
      entry.terminalFlushTimer = setTimeout(() => {
        entry.terminalFlushTimer = null
        this.flushTerminalEmit(entry)
      }, TERMINAL_COALESCE_MS)
      entry.terminalFlushTimer.unref?.()
    }
  }

  private flushTerminalEmit(entry: LiveNode) {
    if (entry.terminalFlushTimer) {
      clearTimeout(entry.terminalFlushTimer)
      entry.terminalFlushTimer = null
    }
    if (entry.terminalChunks.length === 0) return
    const data =
      entry.terminalChunks.length === 1
        ? (entry.terminalChunks[0] ?? '')
        : entry.terminalChunks.join('')
    entry.terminalChunks = []
    entry.terminalChars = 0
    this.events.onTerminal(entry.nodeId, data, entry.totalChars)
  }

  private queueLogWrite(entry: LiveNode, data: string) {
    if (!data) return
    entry.logChunks.push(data)
    entry.logBytes += Buffer.byteLength(data, 'utf8')
    if (entry.logBytes >= LOG_FLUSH_BYTES) {
      this.flushLogAsync(entry)
      return
    }
    if (!entry.logTimer) {
      entry.logTimer = setTimeout(() => {
        entry.logTimer = null
        this.flushLogAsync(entry)
      }, LOG_FLUSH_INTERVAL_MS)
      entry.logTimer.unref?.()
    }
  }

  private writeLogWithRetry(entry: LiveNode, payload: string, retried: boolean): Promise<void> {
    return new Promise<void>((resolve) => {
      appendFile(entry.logPath, payload, (error) => {
        const code = (error as NodeJS.ErrnoException | null)?.code
        if (error && !retried && (code === 'EBUSY' || code === 'EPERM')) {
          console.warn(
            `[pty-manager] transient log write error (${code}) for ${entry.nodeId}; retrying once`
          )
          const timer = setTimeout(() => {
            void this.writeLogWithRetry(entry, payload, true).then(resolve)
          }, 80)
          timer.unref?.()
          return
        }
        if (error) {
          console.warn(`[pty-manager] log write failed for ${entry.nodeId}: ${error.message}`)
        }
        resolve()
      })
    })
  }

  private flushLogAsync(entry: LiveNode) {
    if (entry.logTimer) {
      clearTimeout(entry.logTimer)
      entry.logTimer = null
    }
    if (entry.logWriting) {
      entry.logDirty = true
      return
    }
    if (entry.logChunks.length === 0) return
    const payload =
      entry.logChunks.length === 1 ? (entry.logChunks[0] ?? '') : entry.logChunks.join('')
    entry.logChunks = []
    entry.logBytes = 0
    entry.logDirty = false
    entry.logWriting = true
    const record = { nodeId: entry.nodeId, done: Promise.resolve() }
    record.done = this.writeLogWithRetry(entry, payload, false).finally(() => {
      entry.logWriting = false
      this.pendingLogWrites.delete(record)
      if (entry.logDirty || entry.logChunks.length > 0) {
        this.flushLogAsync(entry)
      }
    })
    this.pendingLogWrites.add(record)
  }

  async flushPendingLogs(nodeId?: string): Promise<void> {
    for (const entry of this.live.values()) {
      if (!nodeId || entry.nodeId === nodeId) this.flushLogAsync(entry)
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
    const entry = this.live.get(node.id)
    if (entry) return this.getBufferText(entry)
    const tail = this.readLogTail(this.logPathFor(node), LOG_READ_LIMIT)
    return tail ? sliceSafeUtf8Tail(tail.buf, tail.truncated) : ''
  }

  getSnapshotWithOffset(node: AgentNode): { data: string; total_chars: number } {
    const entry = this.live.get(node.id)
    if (entry) {
      this.flushTerminalEmit(entry)
      return { data: this.getBufferText(entry), total_chars: entry.totalChars }
    }
    const data = this.getHistory(node)
    const base = Math.max(this.offsets.get(node.id) ?? 0, data.length)
    this.offsets.set(node.id, base)
    return { data, total_chars: base }
  }

  async getSnapshotAsync(node: AgentNode): Promise<TerminalSnapshot> {
    const entry = this.live.get(node.id)
    if (entry) {
      // Capture offset BEFORE scheduling the write barrier so every chunk up to snapOffset is
      // reflected in headless while any chunk arriving after snapOffset stays in renderer pending.
      this.flushTerminalEmit(entry)
      this.flushHeadlessWrite(entry)
      const snapOffset = entry.totalChars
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
          entry.pendingSnapshots.delete(onTeardown)
          resolve(result)
        }
        const onTeardown = () =>
          finish({
            ok: false,
            data: '',
            cols: entry.cols,
            rows: entry.rows,
            kittyFlags: 0,
            kittyState: this.snapshotKittyState(entry),
          })
        entry.pendingSnapshots.add(onTeardown)
        timer = setTimeout(() => {
          finish({
            ok: this.live.get(node.id) === entry,
            data: stripTerminalQueries(this.getBufferText(entry)),
            cols: entry.cols,
            rows: entry.rows,
            kittyFlags: this.currentKittyFlags(entry),
            kittyState: this.snapshotKittyState(entry),
          })
        }, SNAPSHOT_FLUSH_TIMEOUT_MS)
        timer.unref()
        try {
          entry.headless.write('', () => {
            if (this.live.get(node.id) !== entry) {
              finish({
                ok: false,
                data: '',
                cols: entry.cols,
                rows: entry.rows,
                kittyFlags: 0,
                kittyState: this.snapshotKittyState(entry),
              })
              return
            }
            let text = entry.serialize.serialize({
              scrollback: HEADLESS_SCROLLBACK,
              excludeModes: false,
            })
            if (entry.headless.modes.mouseTrackingMode !== 'none') {
              if (entry.sgrMouse) text += '\u001b[?1006h'
              if (entry.sgrPixelsMouse) text += '\u001b[?1016h'
            }
            if (!entry.cursorVisible) {
              text += '\u001b[?25l'
            }
            const kittyFlags = this.currentKittyFlags(entry)
            if (kittyFlags > 0) {
              text += `\u001b[=${kittyFlags};1u`
            }
            finish({
              ok: true,
              data: text,
              cols: entry.headless.cols,
              rows: entry.headless.rows,
              kittyFlags,
              kittyState: this.snapshotKittyState(entry),
            })
          })
        } catch {
          finish({
            ok: this.live.get(node.id) === entry,
            data: stripTerminalQueries(this.getBufferText(entry)),
            cols: entry.cols,
            rows: entry.rows,
            kittyFlags: this.currentKittyFlags(entry),
            kittyState: this.snapshotKittyState(entry),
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
    const base = Math.max(this.offsets.get(node.id) ?? 0, raw.length)
    this.offsets.set(node.id, base)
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

  private currentKittyFlags(entry: LiveNode): number {
    return entry.kittyFlags & 0x1f
  }

  private snapshotKittyState(entry: LiveNode): TerminalKittyState {
    const altActive =
      this.live.get(entry.nodeId) === entry && entry.headless.buffer.active.type === 'alternate'
    return {
      main_flags: (altActive ? entry.kittyMainFlags : entry.kittyFlags) & 0x1f,
      main_stack: [...entry.kittyStackMain],
      alt_flags: (altActive ? entry.kittyFlags : entry.kittyAltFlags) & 0x1f,
      alt_stack: [...entry.kittyStackAlt],
      alt_active: altActive,
    }
  }

  getRenderedScreen(nodeId: string, lines = 32): string {
    const entry = this.live.get(nodeId)
    if (!entry) {
      const node = this.db.getNode(nodeId)
      if (!node) return ''
      return summarizeTerminalTail(this.getHistory(node), { lines, maxBytes: 4096 })
    }
    this.flushHeadlessWrite(entry)
    const rendered = extractHeadlessLines(entry.headless, lines)
    if (rendered.trim()) return rendered
    return summarizeTerminalTail(this.getBufferTail(entry, 32768), { lines, maxBytes: 4096 })
  }

  peek(node: AgentNode, lines: number, rootDir?: string | null): string {
    if (this.live.has(node.id)) return this.getRenderedScreen(node.id, lines)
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
    const entry = this.live.get(nodeId)
    if (!entry || entry.userStopped) throw new Error('Agent is not running; start it first')
    if (
      entry.userTyping ||
      entry.userComposing ||
      (entry.userDraftChars > 0 && Date.now() - entry.lastUserKeyAt < 1200)
    ) {
      throw new Error('用户正在该节点终端输入中，已取消代为按键，请稍后重试')
    }
    const keys = (input.keys ?? []).map((k) => k.trim()).filter(Boolean)
    const text = input.text ?? ''
    if (keys.length === 0 && !text) throw new Error('No keys or text provided')
    const delayMs = Math.max(20, Math.min(1000, Math.round(input.delayMs ?? 90)))
    const kittyFlags = this.currentKittyFlags(entry)
    const enterKey = encodeTerminalKey('enter', false, kittyFlags)
    let sentSteps = 0

    const writeStep = async (data: string, waitMs: number) => {
      if (this.live.get(nodeId) !== entry) throw new Error('Agent is not running')
      entry.proc.write(data)
      sentSteps += 1
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs))
    }

    const steps = encodeTerminalKeySteps(
      keys,
      entry.headless.modes.applicationCursorKeysMode,
      kittyFlags
    )
    for (const encoded of steps) {
      if (isCtrlNSeq(encoded) || isCtrlXSeq(encoded)) {
        this.noteSessionSwitchSignal(entry)
      }
      if (isCtrlXSeq(encoded)) {
        entry.pendingCtrlXAt = Date.now()
      } else if (isCtrlSSeq(encoded) || isCtrlEnterSeq(encoded) || isSubmitEnterSeq(encoded)) {
        entry.pendingCtrlXAt = 0
      }
      await writeStep(encoded, delayMs)
    }
    if (text) {
      const bracketed = text.includes('\n') && entry.headless.modes.bracketedPasteMode
      await writeStep(bracketed ? `${ESC}[200~${text}${ESC}[201~` : text, 120)
      if (input.submit !== false) {
        await writeStep(enterKey, delayMs)
        entry.lastSubmitAt = Date.now()
        this.recordSubmittedPrompt(entry, text)
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 450))
    if (this.live.get(nodeId) !== entry) {
      return { sent_steps: sentSteps, screen_after: '' }
    }
    this.flushHeadlessWrite(entry)
    const screenAfter = await new Promise<string>((resolve) => {
      let settled = false
      const finish = (value: string) => {
        if (settled) return
        settled = true
        resolve(value)
      }
      const timer = setTimeout(() => finish(extractHeadlessLines(entry.headless, 40)), 1500)
      timer.unref()
      try {
        entry.headless.write('', () => {
          clearTimeout(timer)
          finish(extractHeadlessLines(entry.headless, 40))
        })
      } catch {
        clearTimeout(timer)
        finish('')
      }
    })
    if (this.live.get(nodeId) === entry) {
      entry.activeOutputChars = 0
      this.detectInteraction(nodeId, entry, screenAfter)
      this.evaluateScreenStatus(nodeId, entry, 'quiet')
      if (entry.deferredPrompts.length > 0 && !this.isUserTyping(nodeId)) {
        this.scheduleDeferredFlush(nodeId, FLUSH_AFTER_SUBMIT_MS)
      }
    }
    return { sent_steps: sentSteps, screen_after: screenAfter }
  }

  private detectInteraction(
    nodeId: string,
    entry: LiveNode,
    screen: string
  ): InteractivePromptMatch | null {
    if (this.live.get(nodeId) !== entry || entry.userStopped) return null
    return this.setInteraction(
      nodeId,
      entry,
      detectInteractivePrompt(screen, { preRendered: true })
    )
  }

  private setInteraction(
    nodeId: string,
    entry: LiveNode,
    detected: InteractivePromptMatch | null
  ): InteractivePromptMatch | null {
    entry.activeInteraction = detected
    const key = detected ? `${detected.kind}\n${detected.label}\n${detected.excerpt}` : null
    if (key !== entry.lastInteractionKey) {
      entry.lastInteractionKey = key
      this.events.onInteractionChange?.(nodeId, detected)
    }
    return detected
  }

  private clearInteraction(nodeId: string, entry: LiveNode) {
    entry.activeInteraction = null
    if (entry.lastInteractionKey !== null) {
      entry.lastInteractionKey = null
      this.events.onInteractionChange?.(nodeId, null)
    }
  }

  private setStatus(nodeId: string, status: AgentNode['status'], exitCode?: number | null) {
    const entry = this.live.get(nodeId)
    if (entry) entry.status = status
    const node = this.db.getNodeStatus(nodeId)
    if (!node || (node.status === status && exitCode === undefined)) return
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
    for (const [peerId, peer] of this.live) {
      if (peerId === nodeId || peer.taskId !== taskId) continue
      if (peer.userStopped || peer.disposed || !peer.capabilities?.resume_args) continue
      if (peer.expectedInitialSessionId && !peer.boundSessionId) continue
      const peerBrand = peer.capabilities.brand ?? 'generic'
      if (peer.boundSessionId && RESUME_IN_PLACE_BRANDS.has(peerBrand)) continue
      if (peer.capturedSinceStart || now - peer.startedAt >= STARTUP_SESSION_BIND_WINDOW_MS) {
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

    const existing = this.live.get(nodeId)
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
      // Take over from a stale or user-stopping entry; its live.get(nodeId) === entry guard is now void.
      if (this.live.get(nodeId) === existing) this.live.delete(nodeId)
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
    let entryRef: LiveNode | null = null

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
      getChildPid: () => entryRef?.proc.pid,
      getOutput: () => (entryRef ? this.getBufferText(entryRef) : ''),
      getOutputLength: () => entryRef?.totalChars ?? 0,
      signal: abortCapture.signal,
      excludeSessionIds: options?.excludeSessionIds,
      isSessionClaimed: (sessionId) => this.isSessionClaimedByOther(nodeId, sessionId),
      shouldDeferNewSession: (candidate) =>
        this.shouldDeferSessionCandidate(nodeId, node.cwd, candidate),
      onCapture: (sessionId) => {
        const currentEntry = this.live.get(nodeId)
        if (entryRef && (entryRef.disposed || (currentEntry && currentEntry !== entryRef))) return
        if (entryRef) {
          const changed = entryRef.boundSessionId !== sessionId
          entryRef.boundSessionId = sessionId
          entryRef.boundAt = Date.now()
          entryRef.capturedSinceStart = true
          if (changed) entryRef.pendingSwitchAt = 0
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
            const currentEntry = this.live.get(nodeId)
            if (entryRef && (entryRef.disposed || (currentEntry && currentEntry !== entryRef))) {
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

    const entry: LiveNode = {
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
      totalChars: this.offsets.get(nodeId) ?? 0,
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
      capturedSinceStart: false,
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
    entryRef = entry

    // Answer identity/keyboard/cursor queries (Kitty CSI ? u, XTVERSION, DA, CPR) directly
    // from the kernel's headless terminal so background or not-yet-hydrated nodes negotiate
    // extended keys within the CLI's startup probe window. OSC theme queries stay with the renderer.
    headless.onData((reply) => {
      if (this.live.get(nodeId) !== entry || entry.userStopped) return
      if (!isKernelAnsweredTerminalReply(reply)) return
      try {
        entry.proc.write(reply)
      } catch {
        // Process may have exited between liveness check and reply.
      }
    })

    // Track DEC private modes that @xterm/addon-serialize@0.14 does not serialize yet.
    headless.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => {
      for (const p of params) {
        if (p === 1006) entry.sgrMouse = true
        else if (p === 1016) entry.sgrPixelsMouse = true
        else if (p === 25) entry.cursorVisible = true
        else if (
          (p === 47 || p === 1047 || p === 1049) &&
          headless.buffer.active.type !== 'alternate'
        ) {
          entry.kittyMainFlags = entry.kittyFlags
          entry.kittyFlags = entry.kittyAltFlags
        }
      }
      return false
    })
    headless.parser.registerCsiHandler({ prefix: '?', final: 'l' }, (params) => {
      for (const p of params) {
        if (p === 1006) entry.sgrMouse = false
        else if (p === 1016) entry.sgrPixelsMouse = false
        else if (p === 25) entry.cursorVisible = false
        else if (
          (p === 47 || p === 1047 || p === 1049) &&
          headless.buffer.active.type === 'alternate'
        ) {
          entry.kittyAltFlags = entry.kittyFlags
          entry.kittyFlags = entry.kittyMainFlags
        }
      }
      return false
    })
    headless.parser.registerCsiHandler({ prefix: '>', final: 'u' }, (params) => {
      const flags = firstParamNumber(params[0], 0) || 0
      const stack =
        entry.headless.buffer.active.type === 'alternate'
          ? entry.kittyStackAlt
          : entry.kittyStackMain
      if (stack.length >= KITTY_STACK_LIMIT) stack.shift()
      stack.push(entry.kittyFlags)
      entry.kittyFlags = flags
      return false
    })
    headless.parser.registerCsiHandler({ prefix: '<', final: 'u' }, (params) => {
      const count = Math.max(1, firstParamNumber(params[0], 1) || 1)
      const stack =
        entry.headless.buffer.active.type === 'alternate'
          ? entry.kittyStackAlt
          : entry.kittyStackMain
      for (let i = 0; i < count; i += 1) {
        if (stack.length === 0) {
          entry.kittyFlags = 0
          break
        }
        entry.kittyFlags = stack.pop() ?? 0
      }
      return false
    })
    headless.parser.registerCsiHandler({ prefix: '=', final: 'u' }, (params) => {
      const flags = firstParamNumber(params[0], 0) || 0
      const mode = params.length > 1 ? firstParamNumber(params[1], 1) || 1 : 1
      if (mode === 1) entry.kittyFlags = flags
      else if (mode === 2) entry.kittyFlags |= flags
      else if (mode === 3) entry.kittyFlags &= ~flags
      return false
    })
    const resetKittyKeyboard = () => {
      entry.kittyFlags = 0
      entry.kittyMainFlags = 0
      entry.kittyAltFlags = 0
      entry.kittyStackMain.length = 0
      entry.kittyStackAlt.length = 0
    }
    headless.parser.registerCsiHandler({ intermediates: '!', final: 'p' }, () => {
      entry.sgrMouse = false
      entry.sgrPixelsMouse = false
      entry.cursorVisible = true
      resetKittyKeyboard()
      return false
    })
    headless.parser.registerEscHandler({ final: 'c' }, () => {
      entry.sgrMouse = false
      entry.sgrPixelsMouse = false
      entry.cursorVisible = true
      resetKittyKeyboard()
      return false
    })

    entry.writer = new NodeInputWriter(
      {
        isAlive: () => this.live.get(nodeId) === entry,
        write: (data) => proc.write(data),
        getOutputLength: () => entry.totalChars,
        getOutputSince: (offset) => {
          const retained = entry.bufferChars
          const start = Math.max(0, offset - (entry.totalChars - retained))
          if (start === 0) return this.getBufferText(entry)
          return this.getBufferTail(entry, Math.max(0, retained - start))
        },
        getTail: () => this.getBufferTail(entry, 16384),
        getScreen: () => {
          this.flushHeadlessWrite(entry)
          return extractHeadlessViewportText(entry.headless)
        },
        isBracketedPasteEnabled: () => entry.headless.modes.bracketedPasteMode,
        onPromptSubmitted: (text) => {
          if (this.live.get(nodeId) !== entry) return
          this.recordSubmittedPrompt(entry, text)
        },
      },
      launch.capabilities
    )

    this.live.set(nodeId, entry)
    appendFileSync(
      logPath,
      `\r\n\x1b[2m── agent-studio started ${new Date(startedAt).toISOString()} ──\x1b[0m\r\n`
    )
    entry.emittedReset = true
    entry.headless.write(TERMINAL_SESSION_RESET)
    this.appendBufferChunk(entry, TERMINAL_SESSION_RESET)
    entry.totalChars += TERMINAL_SESSION_RESET.length
    this.offsets.set(nodeId, entry.totalChars)
    this.events.onTerminal(nodeId, TERMINAL_SESSION_RESET, entry.totalChars)
    this.setStatus(nodeId, 'starting', null)

    proc.onData((data) => {
      if (this.live.get(nodeId) !== entry) return
      const out = entry.emittedReset ? data : `${TERMINAL_MODE_RESET}${data}`
      entry.emittedReset = true
      this.queueHeadlessWrite(entry, out)
      this.appendBufferChunk(entry, out)
      entry.totalChars += out.length
      this.offsets.set(nodeId, entry.totalChars)
      this.queueLogWrite(entry, data)
      this.queueTerminalEmit(entry, out)
      if (entry.userStopped) return

      const now = Date.now()
      const liveStatus = entry.status
      if (liveStatus === 'stopped' || liveStatus === 'exited') {
        this.setStatus(nodeId, 'running', null)
      } else if (now - entry.lastStatusWrite > LAST_ACTIVE_WRITE_THROTTLE_MS) {
        entry.lastStatusWrite = now
        this.db.updateNode(nodeId, { last_active_at: now })
      }

      if (liveStatus === 'idle') {
        const isEchoOrResize =
          entry.userComposing ||
          now - entry.lastUserKeyAt < USER_ECHO_WINDOW_MS ||
          now - entry.lastResizeAt < RESIZE_REDRAW_WINDOW_MS
        if (!isEchoOrResize) {
          entry.activeOutputChars += stripAnsi(data).replace(/\s+/g, '').length
        }
        if (!entry.activeCheckTimer) {
          entry.activeCheckTimer = setTimeout(() => {
            entry.activeCheckTimer = null
            this.evaluateScreenStatus(nodeId, entry, 'active')
          }, this.activeCheckIntervalFor(nodeId))
          entry.activeCheckTimer.unref?.()
        }
      } else if (liveStatus === 'starting') {
        if (!entry.activeCheckTimer) {
          entry.activeCheckTimer = setTimeout(() => {
            entry.activeCheckTimer = null
            this.evaluateScreenStatus(nodeId, entry, 'active')
          }, this.activeCheckIntervalFor(nodeId))
          entry.activeCheckTimer.unref?.()
        }
      }

      if (entry.quietTimer) clearTimeout(entry.quietTimer)
      entry.quietTimer = setTimeout(() => {
        entry.quietTimer = null
        this.evaluateScreenStatus(nodeId, entry, 'quiet')
      }, QUIET_SETTLE_MS)
      entry.quietTimer.unref?.()
    })

    proc.onExit(({ exitCode }) => {
      entry.exitCode = exitCode
      entry.resolveExit()
      this.flushTerminalEmit(entry)
      if (this.live.get(nodeId) !== entry) {
        if (entry.userStopped && !this.live.has(nodeId)) {
          const current = this.db.getNode(nodeId)
          if (current?.status === 'stopped' && current.exit_code === null) {
            this.db.updateNode(nodeId, { exit_code: exitCode })
          }
        }
        this.cleanupEntryTimers(entry)
        return
      }
      if (entry.userStopped) {
        this.queueLogWrite(
          entry,
          `${TERMINAL_MODE_RESET}\r\n\x1b[2m── exited (${exitCode}) ──\x1b[0m\r\n`
        )
        if (!entry.stopPromise) this.finalizeStoppedEntry(nodeId, entry)
        return
      }
      this.live.delete(nodeId)
      this.clearInteraction(nodeId, entry)
      this.queueLogWrite(
        entry,
        `${TERMINAL_MODE_RESET}\r\n\x1b[2m── exited (${exitCode}) ──\x1b[0m\r\n`
      )
      this.cleanupEntryTimers(entry)
      this.failDeferredPrompts(entry, new Error(`Agent exited (${exitCode})`))
      this.setStatus(nodeId, 'exited', exitCode)
    })
  }

  private evaluateScreenStatus(nodeId: string, entry: LiveNode, mode: 'active' | 'quiet') {
    if (this.live.get(nodeId) !== entry || entry.userStopped) return
    this.flushHeadlessWrite(entry)
    try {
      entry.headless.write('', () => {
        if (this.live.get(nodeId) !== entry || entry.userStopped) return
        const currentStatus = entry.status
        const screen = extractHeadlessViewportText(entry.headless)
        const { prompt, busy, ready } = analyzeRenderedScreen(screen, entry.capabilities)
        const now = Date.now()

        if (mode === 'active') {
          if (busy) {
            if (entry.activeInteraction) this.clearInteraction(nodeId, entry)
            entry.activeOutputChars = 0
            this.setStatus(nodeId, 'running', null)
            return
          }
          const isEchoOrResize =
            entry.userComposing ||
            now - entry.lastUserKeyAt < USER_ECHO_WINDOW_MS ||
            now - entry.lastResizeAt < RESIZE_REDRAW_WINDOW_MS
          if (
            currentStatus === 'idle' &&
            !ready &&
            !isEchoOrResize &&
            entry.activeOutputChars >= ACTIVE_STREAM_CHARS_THRESHOLD
          ) {
            entry.activeOutputChars = 0
            this.setStatus(nodeId, 'running', null)
          }
          return
        }

        if (busy) {
          this.clearInteraction(nodeId, entry)
          entry.activeOutputChars = 0
          this.setStatus(nodeId, 'running', null)
          return
        }

        if (ready) {
          this.clearInteraction(nodeId, entry)
          entry.activeOutputChars = 0
          if (
            currentStatus === 'starting' ||
            !entry.capturedSinceStart ||
            (entry.lastSessionSignalAt > 0 &&
              now - entry.lastSessionSignalAt < SESSION_SWITCH_WINDOW_MS)
          ) {
            entry.sessionCapture?.flushNow()
          }
          const clearExitCode =
            currentStatus === 'starting' ||
            currentStatus === 'stopped' ||
            currentStatus === 'exited'
          this.setStatus(nodeId, 'idle', clearExitCode ? null : undefined)
          return
        }

        this.setInteraction(nodeId, entry, prompt)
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

  private clearActivityTimers(entry: LiveNode) {
    if (entry.quietTimer) {
      clearTimeout(entry.quietTimer)
      entry.quietTimer = null
    }
    if (entry.activeCheckTimer) {
      clearTimeout(entry.activeCheckTimer)
      entry.activeCheckTimer = null
    }
    if (entry.userIdleTimer) {
      clearTimeout(entry.userIdleTimer)
      entry.userIdleTimer = null
    }
    if (entry.flushTimer) {
      clearTimeout(entry.flushTimer)
      entry.flushTimer = null
    }
    if (entry.sessionFlushTimer) {
      clearTimeout(entry.sessionFlushTimer)
      entry.sessionFlushTimer = null
    }
    if (entry.promptProbeTimer) {
      clearTimeout(entry.promptProbeTimer)
      entry.promptProbeTimer = null
    }
  }

  private cleanupEntryTimers(entry: LiveNode) {
    this.flushTerminalEmit(entry)
    this.flushLogAsync(entry)
    this.flushHeadlessWrite(entry)
    this.clearActivityTimers(entry)
    entry.sessionCapture?.stop()
    entry.abortCapture.abort()
    for (const release of [...entry.pendingSnapshots]) {
      try {
        release()
      } catch {
        // Ignore snapshot release errors during teardown.
      }
    }
    entry.pendingSnapshots.clear()
    if (entry.disposed) return
    entry.disposed = true
    try {
      entry.serialize.dispose()
    } catch {
      // Ignore already-disposed addon.
    }
    try {
      entry.headless.dispose()
    } catch {
      // Ignore already-disposed headless terminal.
    }
  }

  private failDeferredPrompts(entry: LiveNode, error: Error) {
    for (const item of entry.deferredPrompts.splice(0)) {
      try {
        item.onFailed?.(error)
      } catch {
        // Ignore callback failure during teardown.
      }
    }
  }

  isUserTyping(nodeId: string): boolean {
    const entry = this.live.get(nodeId)
    if (!entry) return false
    return entry.userComposing || entry.userTyping
  }

  getDeferredPromptCount(nodeId: string): number {
    return this.live.get(nodeId)?.deferredPrompts.length ?? 0
  }

  setUserComposing(nodeId: string, composing: boolean) {
    const entry = this.live.get(nodeId)
    if (!entry || entry.userStopped) return
    entry.userComposing = composing
    if (composing) {
      entry.lastUserKeyAt = Date.now()
      if (entry.flushTimer) {
        clearTimeout(entry.flushTimer)
        entry.flushTimer = null
      }
      if (entry.userIdleTimer) {
        clearTimeout(entry.userIdleTimer)
        entry.userIdleTimer = null
      }
    } else if (!entry.userTyping && entry.deferredPrompts.length > 0) {
      this.scheduleDeferredFlush(nodeId, FLUSH_AFTER_CLEAR_MS)
    }
  }

  private scheduleDeferredFlush(nodeId: string, delayMs: number) {
    const entry = this.live.get(nodeId)
    if (!entry || entry.deferredPrompts.length === 0) return
    if (entry.flushTimer) clearTimeout(entry.flushTimer)
    entry.flushTimer = setTimeout(() => {
      entry.flushTimer = null
      void this.flushDeferredPrompts(nodeId)
    }, delayMs)
  }

  private async flushDeferredPrompts(nodeId: string) {
    const entry = this.live.get(nodeId)
    if (!entry || entry.flushingDeferred) return
    if (this.isUserTyping(nodeId)) return
    entry.flushingDeferred = true
    try {
      while (
        this.live.get(nodeId) === entry &&
        !entry.userStopped &&
        entry.deferredPrompts.length > 0
      ) {
        if (this.isUserTyping(nodeId)) break
        const next = entry.deferredPrompts.shift()
        if (!next) break
        let deferredAgain = false
        try {
          await entry.writer.enqueue(async () => {
            if (this.live.get(nodeId) !== entry) {
              throw new Error('Agent is not running')
            }
            if (this.isUserTyping(nodeId)) {
              entry.deferredPrompts.unshift(next)
              deferredAgain = true
              return
            }
            await entry.writer.waitForPrompt(8000)
            if (this.isUserTyping(nodeId)) {
              entry.deferredPrompts.unshift(next)
              deferredAgain = true
              return
            }
            await entry.writer.submitPromptNow(next.text)
            entry.lastSubmitAt = Date.now()
            entry.activeOutputChars = 0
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
      entry.flushingDeferred = false
    }
  }

  async waitUntilReady(nodeId: string, timeoutMs = 10000): Promise<void> {
    const entry = this.live.get(nodeId)
    if (!entry) throw new Error('Agent is not running; start it first')
    await entry.writer.waitForPrompt(timeoutMs)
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
    const entry = this.live.get(nodeId)
    if (!entry || entry.userStopped) throw new Error('Agent is not running; start it first')

    if (!options.interrupt && (this.isUserTyping(nodeId) || entry.deferredPrompts.length > 0)) {
      entry.deferredPrompts.push({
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
      entry.userDraftChars = 0
      entry.userTyping = false
      entry.userComposing = false
    }

    let result: 'delivered' | 'queued' = 'delivered'
    await entry.writer.enqueue(async () => {
      if (this.live.get(nodeId) !== entry) throw new Error('Agent is not running; start it first')
      if (options.interrupt) {
        entry.writer.writeRaw('\u001b')
        await new Promise((r) => setTimeout(r, 300))
      }
      const deadline = Date.now() + (options.readyTimeoutMs ?? 8000)
      const maxAttempts = options.verifySubmit ? 3 : 1
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const remaining = Math.max(1000, deadline - Date.now())
        await entry.writer.waitForPrompt({
          timeoutMs: remaining,
          strictReady: options.strictReady,
          settleMs: options.settleMs,
          onBlockerChange: options.onBlockerChange,
        })
        if (!options.interrupt && this.isUserTyping(nodeId)) {
          entry.deferredPrompts.push({
            text,
            onDelivered: options.onDelivered,
            onFailed: options.onFailed,
          })
          result = 'queued'
          return
        }
        options.onSending?.()
        const submitResult = await entry.writer.submitPromptNow(text, {
          verifySubmit: options.verifySubmit,
        })
        if (!submitResult.blockedBy) {
          entry.lastSubmitAt = Date.now()
          entry.activeOutputChars = 0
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
    const entry = this.live.get(nodeId)
    if (!entry || entry.userStopped) return
    entry.userDraftChars = 0
    entry.userTyping = false
    entry.userComposing = false
    await entry.writer.interrupt()
    if (this.live.get(nodeId) !== entry) return
    this.evaluateScreenStatus(nodeId, entry, 'quiet')
    if (entry.quietTimer) clearTimeout(entry.quietTimer)
    entry.quietTimer = setTimeout(() => {
      entry.quietTimer = null
      this.evaluateScreenStatus(nodeId, entry, 'quiet')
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

  private trackUserTerminalInput(entry: LiveNode, data: string): 'submit' | 'clear' | null {
    if (!data || isTerminalProtocolReply(data) || isKittyKeyReleaseSeq(data)) return null

    // Ctrl+N / Ctrl+X (OpenCode leader, new-session shortcuts) may start a fresh session.
    if (data.includes('\x0e') || data.includes('\x18') || isCtrlNSeq(data) || isCtrlXSeq(data)) {
      this.noteSessionSwitchSignal(entry)
    }

    const now = Date.now()
    const inCtrlXChord =
      entry.pendingCtrlXAt > 0 && now - entry.pendingCtrlXAt <= CTRL_X_CHORD_WINDOW_MS
    entry.pendingCtrlXAt = isCtrlXSeq(data) ? now : 0

    const clearIdle = () => {
      if (entry.userIdleTimer) {
        clearTimeout(entry.userIdleTimer)
        entry.userIdleTimer = null
      }
    }
    const clearFlush = () => {
      if (entry.flushTimer) {
        clearTimeout(entry.flushTimer)
        entry.flushTimer = null
      }
    }
    const finishDraftSubmit = () => {
      clearIdle()
      const wasSlash = entry.draftSlashCommand
      const submittedDraft = entry.promptDraft
      entry.promptDraft = ''
      if (submittedDraft) {
        this.recordSubmittedPrompt(entry, submittedDraft)
      } else if (wasSlash) {
        this.noteSessionSwitchSignal(entry)
      }
      entry.draftSlashCommand = false
      entry.userDraftChars = 0
      entry.userTyping = false
      entry.userComposing = false
      entry.lastUserKeyAt = Date.now()
      if (entry.deferredPrompts.length > 0) {
        this.scheduleDeferredFlush(entry.nodeId, FLUSH_AFTER_SUBMIT_MS)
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
      this.appendPromptDraft(entry, submitPrefix)
      finishDraftSubmit()
      return 'submit'
    }

    // Ctrl+C / Ctrl+U / Ctrl+D / Ctrl+S / standalone Esc (legacy or Kitty CSI u) clears/stashes draft.
    if (isDraftClearControlSeq(data)) {
      clearIdle()
      entry.draftSlashCommand = false
      entry.promptDraft = ''
      entry.userDraftChars = 0
      entry.userTyping = false
      entry.userComposing = false
      entry.lastUserKeyAt = Date.now()
      if (entry.deferredPrompts.length > 0) {
        this.scheduleDeferredFlush(entry.nodeId, FLUSH_AFTER_CLEAR_MS)
      }
      return 'clear'
    }

    // Shift+Enter / Alt+Enter / Ctrl+J adds a newline inside the active draft.
    if (isModifiedNewlineSeq(data)) {
      clearIdle()
      clearFlush()
      this.appendPromptDraft(entry, ' ')
      entry.userDraftChars = Math.max(1, entry.userDraftChars + 1)
      entry.userTyping = true
      entry.lastUserKeyAt = Date.now()
      return null
    }

    // Backspace / Forward Delete
    if (isBackspaceSeq(data) || isForwardDeleteSeq(data)) {
      clearFlush()
      const deletions = Math.max(1, (data.match(DELETE_KEYS_MATCH_RE) ?? []).length)
      this.trimPromptDraft(entry, deletions)
      entry.userDraftChars = Math.max(0, entry.userDraftChars - deletions)
      if (entry.userDraftChars === 0) entry.draftSlashCommand = false
      entry.lastUserKeyAt = Date.now()
      if (entry.userDraftChars > 0) {
        clearIdle()
        entry.userTyping = true
      } else {
        entry.userTyping = true
        clearIdle()
        entry.userIdleTimer = setTimeout(() => {
          entry.userIdleTimer = null
          if (this.live.get(entry.nodeId) !== entry) return
          if (entry.userDraftChars === 0 && !entry.userComposing) {
            entry.userTyping = false
            if (entry.deferredPrompts.length > 0) {
              this.scheduleDeferredFlush(entry.nodeId, 120)
            }
          }
        }, USER_EMPTY_GRACE_MS)
      }
      return null
    }

    // Arrow/cursor navigation (Up arrow can recall shell/CLI history into the input box).
    if (CURSOR_NAV_RE.test(data)) {
      entry.promptDraft = ''
      if (HISTORY_UP_RE.test(data)) {
        clearIdle()
        clearFlush()
        entry.userDraftChars = Math.max(1, entry.userDraftChars)
        entry.userTyping = true
        entry.lastUserKeyAt = Date.now()
      } else if (entry.userTyping) {
        clearFlush()
        entry.lastUserKeyAt = Date.now()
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
      if (entry.userDraftChars === 0) {
        entry.draftSlashCommand = stripped.trimStart().startsWith('/')
      }
      this.appendPromptDraft(entry, hadBracketedPaste ? data.replace(/\r?\n+/g, ' ') : data)
      entry.userDraftChars += Math.max(1, printable)
      entry.userTyping = true
      entry.lastUserKeyAt = Date.now()
    }
    return null
  }

  writeInput(nodeId: string, data: string) {
    const entry = this.live.get(nodeId)
    if (!entry || entry.userStopped) throw new Error('Agent is not running')
    if (data && !isTerminalProtocolReply(data) && !isKittyKeyReleaseSeq(data)) {
      entry.userInputSeq += 1
    }
    entry.writer.writeUserInput(data, () => {
      if (this.live.get(nodeId) !== entry) return
      const tracked = this.trackUserTerminalInput(entry, data)
      if (tracked === 'submit' || this.isDirectSubmitInput(data)) {
        entry.lastSubmitAt = Date.now()
        entry.lastUserKeyAt = 0
        entry.activeOutputChars = 0
        this.setStatus(nodeId, 'running')
        // Ensure pressing Enter on an empty prompt (which may emit zero PTY bytes) settles back to idle.
        if (entry.quietTimer) clearTimeout(entry.quietTimer)
        entry.quietTimer = setTimeout(() => {
          entry.quietTimer = null
          if (this.live.get(nodeId) !== entry) return
          this.evaluateScreenStatus(nodeId, entry, 'quiet')
        }, QUIET_SETTLE_MS)
      } else if (tracked === 'clear' || isDraftClearControlSeq(data)) {
        if (entry.quietTimer) clearTimeout(entry.quietTimer)
        entry.quietTimer = setTimeout(() => {
          entry.quietTimer = null
          if (this.live.get(nodeId) !== entry) return
          this.evaluateScreenStatus(nodeId, entry, 'quiet')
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
    const entry = this.live.get(nodeId)
    if (!entry) return
    if (entry.cols === nextCols && entry.rows === nextRows) return
    entry.cols = nextCols
    entry.rows = nextRows
    entry.lastResizeAt = Date.now()
    this.flushHeadlessWrite(entry)
    try {
      entry.headless.resize(nextCols, nextRows)
    } catch {
      // Headless terminal may already be disposing.
    }
    try {
      entry.proc.resize(nextCols, nextRows)
    } catch {
      // Process may have exited between isLive and resize.
    }
  }

  captureShutdownRecoverySnapshot(): RecoveryEntry[] {
    const now = Date.now()
    const entries: RecoveryEntry[] = []
    for (const [nodeId, entry] of this.live) {
      if (entry.userStopped) continue
      let node = this.db.getNode(nodeId)
      if (!node) continue
      const task = this.db.getTask(node.task_id)
      if (!task) continue

      entry.sessionCapture?.flushNow()
      node = this.db.getNode(nodeId) ?? node
      if (!node.session_id) {
        const captured = extractSessionIdFromCommand(node.startup_command)
        if (captured) {
          this.db.updateNode(nodeId, { session_id: captured })
          node = this.db.getNode(nodeId) ?? { ...node, session_id: captured }
        }
      }

      this.flushHeadlessWrite(entry)
      const screen = extractHeadlessViewportText(entry.headless)
      const {
        prompt,
        busy: busyScreen,
        ready: readyPrompt,
      } = analyzeRenderedScreen(screen, entry.capabilities)
      const hadInteraction = Boolean(entry.activeInteraction) || Boolean(prompt)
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

  async waitForNodeReadyForContinue(
    nodeId: string,
    timeoutMs = 25000
  ): Promise<{
    ready: boolean
    reason?: 'stopped' | 'interaction' | 'user_input' | 'already_busy' | 'timeout'
  }> {
    const entry = this.live.get(nodeId)
    if (!entry || entry.userStopped) return { ready: false, reason: 'stopped' }
    const startedAt = Date.now()
    const baselineSeq = entry.userInputSeq

    try {
      await entry.writer.waitForPrompt({ timeoutMs, settleMs: 900 })
    } catch {
      if (this.live.get(nodeId) !== entry || entry.userStopped) {
        return { ready: false, reason: 'stopped' }
      }
    }
    if (this.live.get(nodeId) !== entry || entry.userStopped) {
      return { ready: false, reason: 'stopped' }
    }

    this.flushHeadlessWrite(entry)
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
        entry.headless.write('', () => {
          clearTimeout(timer)
          finish()
        })
      } catch {
        clearTimeout(timer)
        finish()
      }
    })
    if (this.live.get(nodeId) !== entry || entry.userStopped) {
      return { ready: false, reason: 'stopped' }
    }
    const screen = extractHeadlessViewportText(entry.headless)
    const { prompt, busy, ready } = analyzeRenderedScreen(screen, entry.capabilities)
    if (entry.activeInteraction || prompt) {
      return { ready: false, reason: 'interaction' }
    }
    if (entry.userInputSeq > baselineSeq || entry.lastUserKeyAt > startedAt) {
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
    const entry = this.live.get(nodeId)
    if (!entry || entry.userStopped) return false
    return entry.writer.enqueue(async () => {
      if (this.live.get(nodeId) !== entry || entry.userStopped) return false
      const result = await entry.writer.submitPromptNow('continue', { verifySubmit: true })
      if (result.blockedBy || this.live.get(nodeId) !== entry || entry.userStopped) return false
      entry.lastSubmitAt = Date.now()
      entry.activeOutputChars = 0
      this.setStatus(nodeId, 'running')
      return true
    })
  }

  private finalizeStoppedEntry(nodeId: string, entry: LiveNode) {
    this.flushTerminalEmit(entry)
    this.flushHeadlessWrite(entry)
    if (this.live.get(nodeId) !== entry) {
      this.cleanupEntryTimers(entry)
      return
    }
    this.live.delete(nodeId)
    this.clearInteraction(nodeId, entry)
    this.cleanupEntryTimers(entry)
    const resetOffset = (this.offsets.get(nodeId) ?? entry.totalChars) + TERMINAL_MODE_RESET.length
    this.offsets.set(nodeId, resetOffset)
    this.events.onTerminal(nodeId, TERMINAL_MODE_RESET, resetOffset)
    this.setStatus(nodeId, 'stopped', entry.exitCode ?? null)
  }

  async stop(nodeId: string, options?: { graceful?: boolean; waitMs?: number }): Promise<void> {
    const entry = this.live.get(nodeId)
    if (!entry) {
      const node = this.db.getNode(nodeId)
      if (node && node.status !== 'stopped') {
        this.db.updateNode(nodeId, { status: 'stopped' })
        this.events.onNodesChanged(node.task_id)
      }
      return
    }
    if (entry.stopPromise) return entry.stopPromise
    entry.userStopped = true
    this.clearActivityTimers(entry)
    this.clearInteraction(nodeId, entry)
    this.failDeferredPrompts(entry, new Error('Agent stopped'))
    entry.sessionCapture?.flushNow()
    const run = this.runStop(nodeId, entry, options).finally(() => {
      entry.stopPromise = null
    })
    entry.stopPromise = run
    return run
  }

  private async runStop(
    nodeId: string,
    entry: LiveNode,
    options?: { graceful?: boolean; waitMs?: number }
  ): Promise<void> {
    const isWindows = process.platform === 'win32'
    const pid = entry.proc.pid

    if (options?.graceful) {
      const waitMs = options.waitMs ?? (isWindows ? 1500 : 3000)
      if (isWindows) {
        try {
          entry.proc.write('\x03')
        } catch {
          // Already gone.
        }
        const secondCtrlC = setTimeout(() => {
          if (!this.isPidAlive(pid)) return
          try {
            entry.proc.write('\x03')
          } catch {
            // Already gone.
          }
        }, 250)
        secondCtrlC.unref?.()
        await Promise.race([entry.exitPromise, sleep(waitMs)])
        clearTimeout(secondCtrlC)
        if (this.isPidAlive(pid)) {
          try {
            entry.proc.kill()
          } catch {
            // Already gone.
          }
          await killProcessTreeWindows(pid)
          await Promise.race([entry.exitPromise, sleep(250)])
        }
      } else {
        try {
          if (pid > 0) {
            try {
              process.kill(-pid, 'SIGTERM')
            } catch {
              entry.proc.kill('SIGTERM')
            }
          } else {
            entry.proc.kill('SIGTERM')
          }
        } catch {
          // Already gone.
        }
        await Promise.race([entry.exitPromise, sleep(waitMs)])
        if (this.isPidAlive(pid)) {
          try {
            process.kill(-pid, 'SIGKILL')
          } catch {
            try {
              entry.proc.kill('SIGKILL')
            } catch {
              // Already reaped.
            }
          }
          await Promise.race([entry.exitPromise, sleep(250)])
        }
      }
      this.finalizeStoppedEntry(nodeId, entry)
      return
    }

    try {
      if (!isWindows && pid > 0) {
        try {
          process.kill(-pid, 'SIGHUP')
        } catch {
          entry.proc.kill()
        }
      } else {
        entry.proc.kill()
      }
    } catch {
      // Already gone.
    }
    setTimeout(() => {
      if (isWindows) {
        if (this.isPidAlive(pid)) void killProcessTreeWindows(pid)
      } else {
        try {
          entry.proc.kill('SIGKILL')
        } catch {
          // Already reaped.
        }
      }
    }, 1500).unref()
    await Promise.race([
      entry.exitPromise,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 450)
        timer.unref?.()
      }),
    ])
    if (isWindows && this.isPidAlive(pid)) {
      await killProcessTreeWindows(pid)
    }
    this.finalizeStoppedEntry(nodeId, entry)
  }

  async stopAll(options?: { graceful?: boolean; waitMs?: number }) {
    await Promise.all([...this.live.keys()].map((id) => this.stop(id, options)))
    await this.flushPendingLogs()
  }
}
