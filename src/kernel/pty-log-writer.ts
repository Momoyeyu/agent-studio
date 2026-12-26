import { appendFileSync } from 'node:fs'
import { appendFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { trimOversizedLog } from './pty-log-cap.ts'

const LOG_FLUSH_INTERVAL_MS = 50
const LOG_FLUSH_BYTES = 32 * 1024

interface PendingLog {
  nodeId: string
  logPath: string
  chunks: string[]
  bytes: number
  timer?: NodeJS.Timeout
  writing?: Promise<void>
}

const appendBatch = async ({ nodeId, logPath }: PendingLog, payload: string) => {
  try {
    try {
      await appendFile(logPath, payload)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EBUSY' && code !== 'EPERM') throw error
      console.warn(`[pty-output] transient log write error (${code}) for ${nodeId}; retrying once`)
      await delay(80)
      await appendFile(logPath, payload)
    }
    trimOversizedLog(logPath)
  } catch (error) {
    console.warn(`[pty-output] log write failed for ${nodeId}: ${String(error)}`)
  }
}

// The log belongs to the node, not the process. A restart and its markers share the
// previous process's queue so an atomic trim cannot race the next append.
export class PtyLogWriter {
  private readonly pending = new Map<string, PendingLog>()

  queue(nodeId: string, logPath: string, data: string): void {
    if (!data) return
    let log = this.pending.get(nodeId)
    if (!log) {
      log = { nodeId, logPath, chunks: [], bytes: 0 }
      this.pending.set(nodeId, log)
    }
    log.chunks.push(data)
    if (log.writing) return
    log.bytes += Buffer.byteLength(data)
    if (log.bytes >= LOG_FLUSH_BYTES) {
      this.flush(nodeId)
    } else if (!log.timer) {
      log.timer = setTimeout(() => this.flush(nodeId), LOG_FLUSH_INTERVAL_MS)
      log.timer.unref()
    }
  }

  marker(nodeId: string, logPath: string, data: string): void {
    if (this.pending.has(nodeId)) {
      this.queue(nodeId, logPath, data)
      this.flush(nodeId)
      return
    }
    // An idle node's startup marker must be visible to the first disk snapshot.
    appendFileSync(logPath, data)
    trimOversizedLog(logPath)
  }

  flush(nodeId: string): Promise<void> | undefined {
    const log = this.pending.get(nodeId)
    if (!log) return
    if (log.timer) clearTimeout(log.timer)
    log.writing ??= this.drain(log)
    return log.writing
  }

  private async drain(log: PendingLog): Promise<void> {
    while (log.chunks.length) {
      const payload = log.chunks.join('')
      log.chunks = []
      await appendBatch(log, payload)
    }
    this.pending.delete(log.nodeId)
  }

  async flushPending(nodeId?: string): Promise<void> {
    const writes = nodeId
      ? this.flush(nodeId)
      : Promise.all([...this.pending.keys()].map((id) => this.flush(id)))
    if (!writes) return
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        writes,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 1500)
          timer.unref()
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }
}
