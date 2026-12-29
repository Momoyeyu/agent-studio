import { randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  currentProcessIdentity,
  isSameProcessIdentity,
  type ProcessIdentity,
  probeProcessIdentity,
} from './process-identity.ts'

export const KERNEL_LOCKED_MARKER = 'studio-kernel-locked'

interface KernelLockRecord {
  pid: number
  nonce: string
  started_at: number
  process_start_time?: number
  exe_realpath?: string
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
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<KernelLockRecord> | null
    if (!parsed || typeof parsed !== 'object') return null
    if (typeof parsed.pid !== 'number' || typeof parsed.nonce !== 'string') return null
    const processStartTime =
      typeof parsed.process_start_time === 'number' && Number.isFinite(parsed.process_start_time)
        ? parsed.process_start_time
        : undefined
    const exeRealpath =
      typeof parsed.exe_realpath === 'string' && parsed.exe_realpath.length > 0
        ? parsed.exe_realpath
        : undefined
    return {
      pid: parsed.pid,
      nonce: parsed.nonce,
      started_at: typeof parsed.started_at === 'number' ? parsed.started_at : 0,
      ...(processStartTime !== undefined ? { process_start_time: processStartTime } : {}),
      ...(exeRealpath !== undefined ? { exe_realpath: exeRealpath } : {}),
    }
  } catch {
    return null
  }
}

const readLockIdentity = (record: KernelLockRecord): ProcessIdentity | null => {
  if (record.process_start_time === undefined || record.exe_realpath === undefined) return null
  return { startedAtMs: record.process_start_time, exeRealpath: record.exe_realpath }
}

const isExistingOwnerAlive = (existing: KernelLockRecord): boolean => {
  if (!isPidAlive(existing.pid)) return false
  const expectedIdentity = readLockIdentity(existing)
  if (!expectedIdentity) return true
  let actualIdentity: ProcessIdentity | null = null
  try {
    actualIdentity = probeProcessIdentity(existing.pid)
  } catch {
    actualIdentity = null
  }
  if (!actualIdentity) return isPidAlive(existing.pid)
  return isSameProcessIdentity(expectedIdentity, actualIdentity)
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
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 })
  const identity = currentProcessIdentity()
  const record: KernelLockRecord = {
    pid: process.pid,
    nonce: randomUUID(),
    started_at: Date.now(),
    process_start_time: identity.startedAtMs,
    exe_realpath: identity.exeRealpath,
  }

  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      try {
        writeSync(fd, JSON.stringify(record))
      } finally {
        closeSync(fd)
      }
      let isReleased = false
      return () => {
        if (isReleased) return
        isReleased = true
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
      if (existing && isExistingOwnerAlive(existing)) {
        throw new Error(`${KERNEL_LOCKED_MARKER}: kernel pid ${existing.pid} already owns this DB`)
      }
      if (!existing && !isStaleUnparseableLock(lockPath)) continue
      // If another contender already replaced this stale record, retry instead of deleting theirs.
      if (existing && readLockRecord(lockPath)?.nonce !== existing.nonce) continue
      try {
        rmSync(lockPath, { force: true })
      } catch {
        // Another contender removed it first; retry openSync('wx').
      }
    }
  }
  throw new Error(`${KERNEL_LOCKED_MARKER}: could not acquire ${lockPath}`)
}
