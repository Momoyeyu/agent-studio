import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { writeFileAtomicSync } from './paths.ts'

export const LOG_MAX_BYTES = 1024 * 1024
// Must stay >= LOG_READ_LIMIT in pty-output.ts so post-trim hydration reads the same tail window.
export const LOG_KEEP_BYTES = 256 * 1024

const MAX_NEWLINE_SCAN = 4096

const findSafeTrimStart = (buf: Buffer): number => {
  let start = 0
  while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) start += 1
  const nl = buf.indexOf(10, start)
  return nl !== -1 && nl - start < MAX_NEWLINE_SCAN ? nl + 1 : start
}

// Rewrites an oversized PTY log down to its last LOG_KEEP_BYTES. Purely on-disk: callers must not
// adjust in-memory char offsets, which stay monotonic across trims (core invariant #4).
export const trimOversizedLog = (logPath: string): void => {
  let tail: Buffer | null = null
  try {
    const fd = openSync(logPath, 'r')
    try {
      const size = fstatSync(fd).size
      if (size <= LOG_MAX_BYTES) return
      const keep = Math.min(size, LOG_KEEP_BYTES)
      const buf = Buffer.allocUnsafe(keep)
      const bytesRead = readSync(fd, buf, 0, keep, size - keep)
      const window = buf.subarray(0, bytesRead)
      tail = window.subarray(findSafeTrimStart(window))
    } finally {
      closeSync(fd)
    }
    writeFileAtomicSync(logPath, tail)
  } catch {
    // Best-effort cap: a failed trim leaves the existing log intact and retries on the next write.
  }
}
