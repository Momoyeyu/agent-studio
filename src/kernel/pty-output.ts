import { randomUUID } from 'node:crypto'
import {
  appendFile,
  appendFileSync,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  statSync,
} from 'node:fs'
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
import { resolveTaskStorageDir } from './paths.ts'
import { trimOversizedLog } from './pty-log-cap.ts'
import { clearTimer, type LiveNode, type PtyManagerEvents } from './pty-types.ts'

const BUFFER_LIMIT = 256 * 1024
const LOG_READ_LIMIT = 96 * 1024
const LOG_FLUSH_INTERVAL_MS = 50
const LOG_FLUSH_BYTES = 32 * 1024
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
  private pendingLogWrites = new Set<{ nodeId: string; done: Promise<void> }>()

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
    while (
      liveNode.bufferChunks.length > 1 &&
      liveNode.bufferChars - (liveNode.bufferChunks[0]?.length ?? 0) >= target
    ) {
      const dropped = liveNode.bufferChunks.shift()
      if (dropped) liveNode.bufferChars -= dropped.length
    }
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

  queueLogWrite(liveNode: LiveNode, data: string): void {
    if (!data) return
    liveNode.logChunks.push(data)
    liveNode.logBytes += Buffer.byteLength(data, 'utf8')
    if (liveNode.logBytes >= LOG_FLUSH_BYTES) {
      this.flushLog(liveNode)
      return
    }
    if (!liveNode.logTimer) {
      liveNode.logTimer = setTimeout(() => {
        liveNode.logTimer = null
        this.flushLog(liveNode)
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
            `[pty-output] transient log write error (${code}) for ${liveNode.nodeId}; retrying once`
          )
          const timer = setTimeout(() => {
            void this.writeLogWithRetry(liveNode, payload, true).then(resolve)
          }, 80)
          timer.unref?.()
          return
        }
        if (error) {
          console.warn(`[pty-output] log write failed for ${liveNode.nodeId}: ${error.message}`)
        } else {
          // Runs while logWriting is still true, so no concurrent append can land on a stale inode.
          trimOversizedLog(liveNode.logPath)
        }
        resolve()
      })
    })
  }

  flushLog(liveNode: LiveNode): void {
    clearTimer(liveNode, 'logTimer')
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
        this.flushLog(liveNode)
      }
    })
    this.pendingLogWrites.add(record)
  }

  async flushPendingLogs(nodeId?: string, liveNodes?: Iterable<LiveNode>): Promise<void> {
    if (liveNodes) {
      for (const liveNode of liveNodes) {
        if (!nodeId || liveNode.nodeId === nodeId) this.flushLog(liveNode)
      }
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
      appendFileSync(logPath, formatNotice(text))
      if (!this.getLiveNode(node.id)?.logWriting) trimOversizedLog(logPath)
    } catch {
      // Best-effort log marker.
    }
  }

  emitLiveNotice(liveNode: LiveNode, text: string): void {
    const payload = formatNotice(text)
    try {
      appendFileSync(liveNode.logPath, payload)
      if (!liveNode.logWriting) trimOversizedLog(liveNode.logPath)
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

  diskTailSnapshot(node: AgentNode, totalChars: number): TerminalSnapshot {
    const tail = this.readLogTail(this.logPathFor(node), LOG_READ_LIMIT)
    const cleaned = tail ? stripTerminalQueries(sliceSafeUtf8Tail(tail.buf, tail.truncated)) : ''
    return {
      data: cleaned ? `${cleaned}${TERMINAL_MODE_RESET}` : '',
      total_chars: totalChars,
      serialized: false,
      startup_preview: true,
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

  async diskSnapshot(node: AgentNode): Promise<TerminalSnapshot> {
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
