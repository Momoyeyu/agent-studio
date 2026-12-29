import { randomUUID } from 'node:crypto'
import { closeSync, fstatSync, mkdirSync, openSync, readSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { TERMINAL_MODE_RESET } from '../shared/terminal.ts'
import type { AgentNode, TerminalSnapshot } from '../shared/types.ts'
import {
  sliceSafeUtf8Tail,
  stripTerminalQueries,
  summarizeTerminalTail,
  trimRingBuffer,
} from './ansi.ts'
import type { StudioDb } from './db.ts'
import type { HeadlessScreenManager } from './headless-screen.ts'
import { resolveTaskStorageDir } from './paths.ts'
import { PtyLogWriter } from './pty-log-writer.ts'
import { clearTimer, type LiveNode, type PtyManagerEvents } from './pty-types.ts'

const BUFFER_LIMIT = 256 * 1024
const LOG_READ_LIMIT = 96 * 1024
const TERMINAL_COALESCE_MS = 16
const TERMINAL_IMMEDIATE_CHARS = 64 * 1024
const TERMINAL_ECHO_IMMEDIATE_MS = 150

const formatNotice = (text: string): string =>
  `${TERMINAL_MODE_RESET}\r\n\u001b[2m── ${text} ──\u001b[0m\r\n`

export const findTailLineStart = (buf: Buffer, maxLines: number): number => {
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

export class PtyOutputPipeline {
  readonly bootId = randomUUID()
  // Monotonic per-node char offsets survive PTY restarts so renderer baseOffset dedup never drops output.
  readonly offsets = new Map<string, number>()
  private readonly logs = new PtyLogWriter()

  constructor(
    private readonly db: StudioDb,
    private readonly onTerminal: PtyManagerEvents['onTerminal'],
    private readonly getLiveNode: (nodeId: string) => LiveNode | undefined
  ) {}

  recordOffset(nodeId: string, offset: number): void {
    this.offsets.set(nodeId, offset)
  }

  appendBuffer(liveNode: LiveNode, chunk: string): void {
    if (!chunk) return
    liveNode.bufferChunks.push(chunk)
    liveNode.bufferChars += chunk.length
    if (liveNode.bufferChars <= BUFFER_LIMIT) return
    const target = Math.floor(BUFFER_LIMIT / 2)
    // Drop the prefix once. Repeated shift() moves the remaining array for every tiny PTY write.
    let start = 0
    for (const part of liveNode.bufferChunks) {
      if (liveNode.bufferChars - part.length < target) break
      liveNode.bufferChars -= part.length
      start++
    }
    if (start) liveNode.bufferChunks = liveNode.bufferChunks.slice(start)
    if (liveNode.bufferChars > BUFFER_LIMIT) {
      const trimmed = trimRingBuffer(this.bufferText(liveNode), target)
      liveNode.bufferChunks = trimmed ? [trimmed] : []
      liveNode.bufferChars = trimmed.length
    }
  }

  bufferText(liveNode: LiveNode): string {
    if (liveNode.bufferChunks.length === 0) return ''
    return liveNode.bufferChunks.length === 1
      ? (liveNode.bufferChunks[0] ?? '')
      : liveNode.bufferChunks.join('')
  }

  bufferSince(liveNode: LiveNode, charOffset: number): string {
    return this.bufferTail(liveNode, Math.max(0, liveNode.totalCharOffset - charOffset))
  }

  bufferTail(liveNode: LiveNode, maxChars: number): string {
    if (liveNode.bufferChars <= maxChars) return this.bufferText(liveNode)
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

  queueTerminalEmit(liveNode: LiveNode, data: string): void {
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

  flushTerminalEmit(liveNode: LiveNode): void {
    clearTimer(liveNode, 'terminalFlushTimer')
    if (liveNode.terminalChunks.length === 0) return
    const data =
      liveNode.terminalChunks.length === 1
        ? (liveNode.terminalChunks[0] ?? '')
        : liveNode.terminalChunks.join('')
    liveNode.terminalChunks = []
    liveNode.terminalChars = 0
    this.onTerminal(liveNode.nodeId, data, liveNode.totalCharOffset)
  }

  queueLogWrite(liveNode: Pick<LiveNode, 'nodeId' | 'logPath'>, data: string): void {
    this.logs.queue(liveNode.nodeId, liveNode.logPath, data)
  }

  flushLog(liveNode: LiveNode): void {
    void this.logs.flush(liveNode.nodeId)
  }

  flushPendingLogs(nodeId?: string): Promise<void> {
    return this.logs.flushPending(nodeId)
  }

  markStarted(liveNode: LiveNode, startedAt: number): void {
    const stamp = new Date(startedAt).toISOString()
    this.logs.marker(
      liveNode.nodeId,
      liveNode.logPath,
      `\r\n\x1b[2m── agent-studio started ${stamp} ──\x1b[0m\r\n`
    )
  }

  logPathFor(node: AgentNode, knownStorageDir?: string | null): string {
    const task = knownStorageDir === undefined ? this.db.getTask(node.task_id) : undefined
    const storageDir = task ? resolveTaskStorageDir(task) : knownStorageDir
    if (!storageDir) throw new Error(`Task not found: ${node.task_id}`)
    return join(storageDir, 'logs', `${node.id}.log`)
  }

  getLogFileInfo(node: AgentNode): { path: string; bytes: number } {
    const logPath = this.logPathFor(node)
    try {
      return { path: logPath, bytes: statSync(logPath).size }
    } catch {
      return { path: logPath, bytes: 0 }
    }
  }

  appendNotice(node: AgentNode, text: string): void {
    try {
      const logPath = this.logPathFor(node)
      mkdirSync(dirname(logPath), { recursive: true })
      this.logs.marker(node.id, logPath, formatNotice(text))
    } catch {
      // Best-effort log marker.
    }
  }

  emitLiveNotice(liveNode: LiveNode, text: string): void {
    const payload = formatNotice(text)
    try {
      this.logs.marker(liveNode.nodeId, liveNode.logPath, payload)
    } catch {
      // Best-effort log marker.
    }
    this.appendBuffer(liveNode, payload)
    liveNode.totalCharOffset += payload.length
    this.recordOffset(liveNode.nodeId, liveNode.totalCharOffset)
    this.onTerminal(liveNode.nodeId, payload, liveNode.totalCharOffset)
  }

  readLogTail(logPath: string, limit: number): { buf: Buffer; truncated: boolean } | null {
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
    const liveNode = this.getLiveNode(node.id)
    if (liveNode) return this.bufferText(liveNode)
    const tail = this.readLogTail(this.logPathFor(node), LOG_READ_LIMIT)
    return tail ? sliceSafeUtf8Tail(tail.buf, tail.truncated) : ''
  }

  getSnapshotWithOffset(node: AgentNode): { data: string; total_chars: number } {
    const liveNode = this.getLiveNode(node.id)
    if (liveNode) {
      this.flushTerminalEmit(liveNode)
      return { data: this.bufferText(liveNode), total_chars: liveNode.totalCharOffset }
    }
    const data = this.getHistory(node)
    const base = Math.max(this.offsets.get(node.id) ?? 0, data.length)
    this.offsets.set(node.id, base)
    return { data, total_chars: base }
  }

  async getSnapshotAsync(
    node: AgentNode,
    screen: HeadlessScreenManager
  ): Promise<TerminalSnapshot> {
    const liveNode = this.getLiveNode(node.id)
    if (liveNode) {
      // Capture offset BEFORE scheduling the write barrier so every chunk up to snapOffset is
      // reflected in headless while any chunk arriving after snapOffset stays in renderer pending.
      this.flushTerminalEmit(liveNode)
      screen.flushWrite(liveNode)
      const snapOffset = liveNode.totalCharOffset
      if (liveNode.showDiskTail) return this.diskTailSnapshot(node, snapOffset)
      const serialized = await screen.serializeSnapshot(liveNode)
      if (serialized.ok) {
        return {
          data: serialized.data,
          total_chars: snapOffset,
          cols: serialized.cols,
          rows: serialized.rows,
          serialized: true,
          kitty_flags: serialized.kittyFlags,
          kitty_state: serialized.kittyState,
          boot_id: this.bootId,
        }
      }
    }
    return this.diskSnapshot(node)
  }

  private diskTailSnapshot(node: AgentNode, totalChars: number): TerminalSnapshot {
    const tail = this.readLogTail(this.logPathFor(node), LOG_READ_LIMIT)
    const raw = tail ? sliceSafeUtf8Tail(tail.buf, tail.truncated) : ''
    return { ...this.rawSnapshot(raw, totalChars), startup_preview: true }
  }

  async diskSnapshot(node: AgentNode): Promise<TerminalSnapshot> {
    await this.flushPendingLogs(node.id)
    const raw = this.getHistory(node)
    const base = Math.max(this.offsets.get(node.id) ?? 0, raw.length)
    this.offsets.set(node.id, base)
    return this.rawSnapshot(raw, base)
  }

  private rawSnapshot(raw: string, totalChars: number): TerminalSnapshot {
    const cleaned = stripTerminalQueries(raw)
    return {
      data: cleaned ? `${cleaned}${TERMINAL_MODE_RESET}` : '',
      total_chars: totalChars,
      serialized: false,
      kitty_flags: 0,
      boot_id: this.bootId,
      kitty_state: {
        main_flags: 0,
        main_stack: [],
        alt_flags: 0,
        alt_stack: [],
        alt_active: false,
      },
    }
  }

  peekLog(node: AgentNode, lines: number, storageDir?: string | null): string {
    const maxLines = Math.max(1, Math.min(lines ?? 60, 500))
    const logPath = this.logPathFor(node, storageDir)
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
}
