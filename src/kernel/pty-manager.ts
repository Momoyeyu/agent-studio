import { execFile } from 'node:child_process'
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { delimiter, dirname, join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import type { SerializeAddon as XtermSerializeAddon } from '@xterm/addon-serialize'
import type {
  Terminal as HeadlessTerminal,
  ITerminalAddon as HeadlessTerminalAddon,
} from '@xterm/headless'
import {
  isBackspaceSeq,
  isDraftClearControlSeq,
  isForwardDeleteSeq,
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
  PresetCapabilities,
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
import type { StudioDb } from './db.ts'
import {
  detectInteractivePrompt,
  encodeTerminalKey,
  type InteractivePromptMatch,
  isAgentBusyScreen,
  isPromptReady,
  NodeInputWriter,
} from './input-writer.ts'
import { mergeEnvPath, resolveTaskDir } from './paths.ts'
import {
  buildNodeLaunch,
  inferPresetFromStartupCommand,
  resolveLaunchForPlatform,
  resolvePreset,
  toPtySpawnArgs,
} from './presets.ts'
import {
  extractSessionIdFromCommand,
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
const ACTIVE_CHECK_INTERVAL_MS = 300
const QUIET_SETTLE_MS = 1100
const INTERRUPT_RECHECK_MS = 350
const ACTIVE_STREAM_CHARS_THRESHOLD = 80
const USER_ECHO_WINDOW_MS = 900
const RESIZE_REDRAW_WINDOW_MS = 900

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
  buffer: string
  totalChars: number
  logPath: string
  userStopped: boolean
  exitPromise: Promise<void>
  resolveExit: () => void
  quietTimer: NodeJS.Timeout | null
  activeCheckTimer: NodeJS.Timeout | null
  activeOutputChars: number
  lastResizeAt: number
  lastSubmitAt: number
  abortCapture: AbortController
  sessionCapture: SessionCaptureHandle | null
  lastStatusWrite: number
  userDraftChars: number
  userTyping: boolean
  userComposing: boolean
  lastUserKeyAt: number
  userIdleTimer: NodeJS.Timeout | null
  flushTimer: NodeJS.Timeout | null
  flushingDeferred: boolean
  deferredPrompts: DeferredPrompt[]
  lastInteractionKey: string | null
}

export interface PtyManagerEvents {
  onTerminal: (nodeId: string, data: string, endOffset: number) => void
  onNodesChanged: (taskId: string) => void
  onInteractionChange?: (nodeId: string, detected: InteractivePromptMatch | null) => void
}

export class PtyManager {
  private live = new Map<string, LiveNode>()
  private offsets = new Map<string, number>()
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
    return this.live.has(nodeId)
  }

  flushSessionCapture(nodeId: string): string | null {
    return this.live.get(nodeId)?.sessionCapture?.flushNow() ?? null
  }

  getLogFileInfo(node: AgentNode): { path: string; bytes: number } {
    const logPath = this.logPathFor(node)
    if (!existsSync(logPath)) return { path: logPath, bytes: 0 }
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

  private logPathFor(node: AgentNode): string {
    const task = this.db.getTask(node.task_id)
    if (!task) throw new Error(`Task not found: ${node.task_id}`)
    const project = this.db.getProject(task.project_id)
    if (!project) throw new Error(`Project not found: ${task.project_id}`)
    return join(resolveTaskDir(project.root_dir, task.id), 'logs', `${node.id}.log`)
  }

  getHistory(node: AgentNode): string {
    const entry = this.live.get(node.id)
    if (entry) return entry.buffer
    const logPath = this.logPathFor(node)
    if (!existsSync(logPath)) return ''
    try {
      const size = statSync(logPath).size
      if (size <= LOG_READ_LIMIT) return readFileSync(logPath, 'utf8')
      const fd = openSync(logPath, 'r')
      try {
        const buf = Buffer.alloc(LOG_READ_LIMIT)
        const bytesRead = readSync(fd, buf, 0, LOG_READ_LIMIT, size - LOG_READ_LIMIT)
        return sliceSafeUtf8Tail(buf.subarray(0, bytesRead), true)
      } finally {
        closeSync(fd)
      }
    } catch {
      return ''
    }
  }

  getSnapshotWithOffset(node: AgentNode): { data: string; total_chars: number } {
    const entry = this.live.get(node.id)
    if (entry) return { data: entry.buffer, total_chars: entry.totalChars }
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
            data: stripTerminalQueries(entry.buffer),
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
            data: stripTerminalQueries(entry.buffer),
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
    const rendered = extractHeadlessLines(entry.headless, lines)
    if (rendered.trim()) return rendered
    return summarizeTerminalTail(entry.buffer, { lines, maxBytes: 4096 })
  }

  peek(node: AgentNode, lines: number): string {
    if (this.live.has(node.id)) return this.getRenderedScreen(node.id, lines)
    return summarizeTerminalTail(this.getHistory(node), { lines, maxBytes: 4096 })
  }

  async sendKeys(
    nodeId: string,
    input: { keys?: string[]; text?: string; submit?: boolean; delayMs?: number }
  ): Promise<{ sent_steps: number; screen_after: string }> {
    const entry = this.live.get(nodeId)
    if (!entry) throw new Error('Agent is not running; start it first')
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

    for (const key of keys) {
      const encoded = encodeTerminalKey(
        key,
        entry.headless.modes.applicationCursorKeysMode,
        kittyFlags
      )
      await writeStep(encoded, delayMs)
    }
    if (text) {
      const bracketed = text.includes('\n') && entry.headless.modes.bracketedPasteMode
      await writeStep(bracketed ? `${ESC}[200~${text}${ESC}[201~` : text, 120)
      if (input.submit !== false) {
        await writeStep(enterKey, delayMs)
        entry.lastSubmitAt = Date.now()
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 450))
    if (this.live.get(nodeId) !== entry) {
      return { sent_steps: sentSteps, screen_after: '' }
    }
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
    if (this.live.get(nodeId) !== entry) return null
    const detected = detectInteractivePrompt(screen, { preRendered: true })
    const key = detected ? `${detected.kind}\n${detected.label}\n${detected.excerpt}` : null
    if (key !== entry.lastInteractionKey) {
      entry.lastInteractionKey = key
      this.events.onInteractionChange?.(nodeId, detected)
    }
    return detected
  }

  private clearInteraction(nodeId: string, entry: LiveNode) {
    if (entry.lastInteractionKey !== null) {
      entry.lastInteractionKey = null
      this.events.onInteractionChange?.(nodeId, null)
    }
  }

  private setStatus(nodeId: string, status: AgentNode['status'], exitCode?: number | null) {
    const node = this.db.getNode(nodeId)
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

  async start(nodeId: string, options?: { excludeSessionIds?: string[] }): Promise<void> {
    const node = this.db.getNode(nodeId)
    if (!node) throw new Error(`Node not found: ${nodeId}`)

    const existing = this.live.get(nodeId)
    if (existing) {
      if (this.isPidAlive(existing.proc.pid)) {
        const liveStatus = isPromptReady(existing.buffer.slice(-16384), existing.capabilities)
          ? 'idle'
          : 'running'
        this.db.updateNode(nodeId, {
          status: liveStatus,
          exit_code: null,
          last_active_at: Date.now(),
        })
        this.events.onNodesChanged(node.task_id)
        return
      }
      // Clean up stale entry whose process already vanished without firing onExit.
      this.live.delete(nodeId)
      this.clearInteraction(nodeId, existing)
      this.cleanupEntryTimers(existing)
      this.failDeferredPrompts(existing, new Error('Agent process exited'))
    }

    if (!existsSync(node.cwd)) {
      this.db.updateNode(nodeId, { status: 'exited', exit_code: -1 })
      this.events.onNodesChanged(node.task_id)
      throw new Error(`工作目录不存在：${node.cwd}`)
    }

    const launch = buildNodeLaunch(this.db, node, { resume: true })
    const logPath = this.logPathFor(node)
    mkdirSync(dirname(logPath), { recursive: true })

    // Resolve preset object (if any) so session capture can discover wrapper-isolated homes
    let resolvedPreset = null
    if (node.startup_command?.trim()) {
      resolvedPreset = inferPresetFromStartupCommand(
        this.db.listPresets(),
        node.startup_command
      ).preset
    }
    if (!resolvedPreset && node.preset_id && node.preset_id !== 'custom') {
      try {
        resolvedPreset = resolvePreset(this.db, node.preset_id).preset
      } catch {
        resolvedPreset = null
      }
    }

    const startedAt = Date.now()
    const abortCapture = new AbortController()
    let liveBuffer = ''
    let sessionCapture: SessionCaptureHandle | null = null

    // Snapshot pre-existing session files BEFORE spawning the PTY to eliminate startup races.
    const initialFromCmd = extractSessionIdFromCommand(node.startup_command)
    if (!node.session_id && initialFromCmd) {
      this.db.updateNode(nodeId, { session_id: initialFromCmd })
      this.events.onNodesChanged(node.task_id)
    } else if (!node.session_id) {
      sessionCapture = startSessionCapture({
        spec: launch.capabilities?.session_capture,
        brand: launch.brand,
        preset: resolvedPreset,
        cwd: node.cwd,
        startedAt,
        getOutput: () => liveBuffer,
        signal: abortCapture.signal,
        excludeSessionIds: options?.excludeSessionIds,
        onCapture: (sessionId) => {
          this.db.updateNode(nodeId, { session_id: sessionId })
          this.events.onNodesChanged(node.task_id)
        },
      })
    }

    const nodeEnv = this.getEnvForNode(node)
    const baseEnv: NodeJS.ProcessEnv = { ...process.env }
    const prependPaths: string[] = []
    for (const source of [nodeEnv, launch.env]) {
      for (const [key, value] of Object.entries(source)) {
        if (value === undefined) continue
        if (key.toLowerCase() === 'path') {
          prependPaths.push(...value.split(delimiter).filter(Boolean))
        } else {
          baseEnv[key] = value
        }
      }
    }
    const env = mergeEnvPath(baseEnv, prependPaths) as Record<string, string>
    env.TERM = 'xterm-256color'
    env.COLORTERM = 'truecolor'
    delete env.COLUMNS
    delete env.LINES
    const locale = env.LC_ALL || env.LC_CTYPE || env.LANG || ''
    if (!/utf-?8/i.test(locale)) {
      if (!env.LANG || /^(?:C|POSIX)$/i.test(env.LANG)) env.LANG = 'en_US.UTF-8'
      if (process.platform === 'darwin' && (!env.LC_CTYPE || /^(?:C|POSIX)$/i.test(env.LC_CTYPE))) {
        env.LC_CTYPE = 'UTF-8'
      }
    }

    const platformLaunch = resolveLaunchForPlatform(launch, env)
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
      buffer: '',
      totalChars: this.offsets.get(nodeId) ?? 0,
      logPath,
      userStopped: false,
      exitPromise,
      resolveExit,
      quietTimer: null,
      activeCheckTimer: null,
      activeOutputChars: 0,
      lastResizeAt: 0,
      lastSubmitAt: 0,
      abortCapture,
      sessionCapture,
      lastStatusWrite: 0,
      userDraftChars: 0,
      userTyping: false,
      userComposing: false,
      lastUserKeyAt: 0,
      userIdleTimer: null,
      flushTimer: null,
      flushingDeferred: false,
      deferredPrompts: [],
      lastInteractionKey: null,
      writer: null as unknown as NodeInputWriter,
    }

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
          const start = Math.max(0, offset - (entry.totalChars - entry.buffer.length))
          return entry.buffer.slice(start)
        },
        getTail: () => entry.buffer.slice(-16384),
        getScreen: () => extractHeadlessViewportText(entry.headless),
        isBracketedPasteEnabled: () => entry.headless.modes.bracketedPasteMode,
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
    entry.buffer = TERMINAL_SESSION_RESET
    liveBuffer = entry.buffer
    entry.totalChars += TERMINAL_SESSION_RESET.length
    this.offsets.set(nodeId, entry.totalChars)
    this.events.onTerminal(nodeId, TERMINAL_SESSION_RESET, entry.totalChars)
    this.setStatus(nodeId, 'starting', null)

    proc.onData((data) => {
      if (this.live.get(nodeId) !== entry) return
      const out = entry.emittedReset ? data : `${TERMINAL_MODE_RESET}${data}`
      entry.emittedReset = true
      entry.headless.write(out)
      const combined = entry.buffer + out
      entry.buffer =
        combined.length > BUFFER_LIMIT
          ? trimRingBuffer(combined, Math.floor(BUFFER_LIMIT / 2))
          : combined
      liveBuffer = entry.buffer
      entry.totalChars += out.length
      this.offsets.set(nodeId, entry.totalChars)
      try {
        appendFileSync(logPath, data)
      } catch {
        // Best-effort disk log; ring buffer still serves live viewers.
      }
      this.events.onTerminal(nodeId, out, entry.totalChars)

      const now = Date.now()
      const liveNode = this.db.getNode(nodeId)
      if (liveNode && (liveNode.status === 'stopped' || liveNode.status === 'exited')) {
        this.setStatus(nodeId, 'running', null)
      } else if (now - entry.lastStatusWrite > 1000) {
        entry.lastStatusWrite = now
        this.db.updateNode(nodeId, { last_active_at: now })
      }

      if (liveNode?.status === 'idle') {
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
          }, ACTIVE_CHECK_INTERVAL_MS)
        }
      } else if (liveNode?.status === 'starting') {
        if (!entry.activeCheckTimer) {
          entry.activeCheckTimer = setTimeout(() => {
            entry.activeCheckTimer = null
            this.evaluateScreenStatus(nodeId, entry, 'active')
          }, ACTIVE_CHECK_INTERVAL_MS)
        }
      }

      if (entry.quietTimer) clearTimeout(entry.quietTimer)
      entry.quietTimer = setTimeout(() => {
        entry.quietTimer = null
        this.evaluateScreenStatus(nodeId, entry, 'quiet')
      }, QUIET_SETTLE_MS)
    })

    proc.onExit(({ exitCode }) => {
      entry.resolveExit()
      if (this.live.get(nodeId) !== entry) return
      this.live.delete(nodeId)
      this.clearInteraction(nodeId, entry)
      this.cleanupEntryTimers(entry)
      this.failDeferredPrompts(entry, new Error(`Agent exited (${exitCode})`))
      appendFileSync(
        logPath,
        `${TERMINAL_MODE_RESET}\r\n\x1b[2m── exited (${exitCode}) ──\x1b[0m\r\n`
      )
      this.setStatus(nodeId, entry.userStopped ? 'stopped' : 'exited', exitCode)
    })
  }

  private evaluateScreenStatus(nodeId: string, entry: LiveNode, mode: 'active' | 'quiet') {
    if (this.live.get(nodeId) !== entry) return
    try {
      entry.headless.write('', () => {
        if (this.live.get(nodeId) !== entry) return
        let current: AgentNode | undefined
        try {
          current = this.db.getNode(nodeId)
        } catch {
          return
        }
        if (!current) return
        const screen = extractHeadlessViewportText(entry.headless)
        const busy = isAgentBusyScreen(screen, { preRendered: true })
        const ready = !busy && isPromptReady(screen, entry.capabilities, { preRendered: true })
        const now = Date.now()

        if (mode === 'active') {
          if (busy) {
            entry.activeOutputChars = 0
            this.setStatus(nodeId, 'running', null)
            return
          }
          const isEchoOrResize =
            entry.userComposing ||
            now - entry.lastUserKeyAt < USER_ECHO_WINDOW_MS ||
            now - entry.lastResizeAt < RESIZE_REDRAW_WINDOW_MS
          if (
            current.status === 'idle' &&
            !ready &&
            !isEchoOrResize &&
            entry.activeOutputChars >= ACTIVE_STREAM_CHARS_THRESHOLD
          ) {
            entry.activeOutputChars = 0
            this.setStatus(nodeId, 'running', null)
          }
          return
        }

        this.detectInteraction(nodeId, entry, screen)

        if (busy) {
          entry.activeOutputChars = 0
          this.setStatus(nodeId, 'running', null)
          return
        }
        if (ready) {
          entry.activeOutputChars = 0
          const clearExitCode =
            current.status === 'starting' ||
            current.status === 'stopped' ||
            current.status === 'exited'
          this.setStatus(nodeId, 'idle', clearExitCode ? null : undefined)
          return
        }
        if (
          current.status === 'starting' ||
          current.status === 'stopped' ||
          current.status === 'exited'
        ) {
          this.setStatus(nodeId, 'running', null)
        }
      })
    } catch {
      // Headless terminal may already be disposing.
    }
  }

  private cleanupEntryTimers(entry: LiveNode) {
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
    if (!entry) return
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
      while (this.live.get(nodeId) === entry && entry.deferredPrompts.length > 0) {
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
    if (!entry) throw new Error('Agent is not running; start it first')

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
    if (!entry) return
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

  private trackUserTerminalInput(entry: LiveNode, data: string) {
    if (!data || isTerminalProtocolReply(data) || isKittyKeyReleaseSeq(data)) return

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

    // Plain Enter (or single-line command ending with Enter outside bracketed paste) submits draft.
    if (this.isDirectSubmitInput(data)) {
      clearIdle()
      entry.userDraftChars = 0
      entry.userTyping = false
      entry.userComposing = false
      entry.lastUserKeyAt = Date.now()
      if (entry.deferredPrompts.length > 0) {
        this.scheduleDeferredFlush(entry.nodeId, FLUSH_AFTER_SUBMIT_MS)
      }
      return
    }

    // Ctrl+C / Ctrl+U / Ctrl+D / Ctrl+S / standalone Esc (legacy or Kitty CSI u) clears/stashes draft.
    if (isDraftClearControlSeq(data)) {
      clearIdle()
      entry.userDraftChars = 0
      entry.userTyping = false
      entry.userComposing = false
      entry.lastUserKeyAt = Date.now()
      if (entry.deferredPrompts.length > 0) {
        this.scheduleDeferredFlush(entry.nodeId, FLUSH_AFTER_CLEAR_MS)
      }
      return
    }

    // Shift+Enter / Alt+Enter / Ctrl+J adds a newline inside the active draft.
    if (isModifiedNewlineSeq(data)) {
      clearIdle()
      clearFlush()
      entry.userDraftChars = Math.max(1, entry.userDraftChars + 1)
      entry.userTyping = true
      entry.lastUserKeyAt = Date.now()
      return
    }

    // Backspace / Forward Delete
    if (isBackspaceSeq(data) || isForwardDeleteSeq(data)) {
      clearFlush()
      const deletions = Math.max(1, (data.match(DELETE_KEYS_MATCH_RE) ?? []).length)
      entry.userDraftChars = Math.max(0, entry.userDraftChars - deletions)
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
      return
    }

    // Arrow/cursor navigation (Up arrow can recall shell/CLI history into the input box).
    if (CURSOR_NAV_RE.test(data)) {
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
      return
    }

    // Bracketed paste or normal printable text (ASCII / Unicode / CJK).
    const hadBracketedPaste = data.includes('\u001b[200~')
    const stripped = stripTerminalInputControls(data)
    const printable = [...stripped].length

    if (printable > 0 || (hadBracketedPaste && /[\r\n]/.test(data))) {
      clearIdle()
      clearFlush()
      entry.userDraftChars += Math.max(1, printable)
      entry.userTyping = true
      entry.lastUserKeyAt = Date.now()
    }
  }

  writeInput(nodeId: string, data: string) {
    const entry = this.live.get(nodeId)
    if (!entry) throw new Error('Agent is not running')
    entry.writer.writeUserInput(data, () => {
      if (this.live.get(nodeId) !== entry) return
      this.trackUserTerminalInput(entry, data)
      if (this.isDirectSubmitInput(data)) {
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
      } else if (isDraftClearControlSeq(data)) {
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

  async stop(nodeId: string) {
    const entry = this.live.get(nodeId)
    if (!entry) {
      const node = this.db.getNode(nodeId)
      if (node && node.status !== 'stopped') {
        this.db.updateNode(nodeId, { status: 'stopped' })
        this.events.onNodesChanged(node.task_id)
      }
      return
    }
    entry.userStopped = true
    this.live.delete(nodeId)
    this.clearInteraction(nodeId, entry)
    this.cleanupEntryTimers(entry)
    this.failDeferredPrompts(entry, new Error('Agent stopped'))
    const resetOffset = (this.offsets.get(nodeId) ?? entry.totalChars) + TERMINAL_MODE_RESET.length
    this.offsets.set(nodeId, resetOffset)
    this.events.onTerminal(nodeId, TERMINAL_MODE_RESET, resetOffset)
    const isWindows = process.platform === 'win32'
    const pid = entry.proc.pid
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
    this.setStatus(nodeId, 'stopped', null)
  }

  async stopAll() {
    await Promise.all([...this.live.keys()].map((id) => this.stop(id)))
  }
}
