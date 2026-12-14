import { randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export const KERNEL_LOCKED_MARKER = 'studio-kernel-locked'

interface KernelLockRecord {
  pid: number
  nonce: string
  started_at: number
}

export const kernelLockPath = (dbPath: string): string =>
  join(dirname(resolve(dbPath)), 'kernel.lock')

export const isPidAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const readLockRecord = (lockPath: string): KernelLockRecord | null => {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<KernelLockRecord>
    if (typeof parsed.pid !== 'number' || typeof parsed.nonce !== 'string') return null
    return {
      pid: parsed.pid,
      nonce: parsed.nonce,
      started_at: typeof parsed.started_at === 'number' ? parsed.started_at : 0,
    }
  } catch {
    return null
  }
}

const isStaleUnparseableLock = (lockPath: string): boolean => {
  try {
    // A concurrent creator may be between openSync('wx') and writeSync; give fresh files a moment.
    return Date.now() - statSync(lockPath).mtimeMs > 2000
  } catch {
    return true
  }
}

export const acquireKernelLock = (dbPath: string): (() => void) => {
  if (dbPath === ':memory:') return () => {}
  const lockPath = kernelLockPath(dbPath)
  mkdirSync(dirname(lockPath), { recursive: true })
  const record: KernelLockRecord = {
    pid: process.pid,
    nonce: randomUUID(),
    started_at: Date.now(),
  }

  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      try {
        writeSync(fd, JSON.stringify(record))
      } finally {
        closeSync(fd)
      }
      let released = false
      return () => {
        if (released) return
        released = true
        try {
          if (readLockRecord(lockPath)?.nonce === record.nonce) {
            rmSync(lockPath, { force: true })
          }
        } catch {
          // Best-effort release; a stale lock is reclaimed once this PID exits.
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const existing = readLockRecord(lockPath)
      if (existing && isPidAlive(existing.pid)) {
        throw new Error(`${KERNEL_LOCKED_MARKER}: kernel pid ${existing.pid} already owns this DB`)
      }
      if (!existing && !isStaleUnparseableLock(lockPath)) continue
      try {
        rmSync(lockPath, { force: true })
      } catch {
        // Another contender removed it first; retry openSync('wx').
      }
    }
  }
  throw new Error(`${KERNEL_LOCKED_MARKER}: could not acquire ${lockPath}`)
}
