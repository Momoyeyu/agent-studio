import { chmodSync } from 'node:fs'
import { resolve } from 'node:path'
import { studioHome } from './paths.ts'

/**
 * Best-effort POSIX chmod. Permission hardening is defense-in-depth: a failure must never brick an
 * existing install or block a backup, so ENOENT (SQLite deletes -wal/-shm on close) stays silent
 * and any other error logs metadata only.
 */
export const chmodBestEffortSync = (
  targetPath: string,
  mode: number,
  chmodFn: (path: string, mode: number) => void = chmodSync
): void => {
  if (process.platform === 'win32') return
  try {
    chmodFn(targetPath, mode)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT') return
    console.warn('[file-permissions] chmod failed', { path: targetPath, code: code ?? 'unknown' })
  }
}

/** Tightens an existing directory to 0700 only when it is the resolved Studio home root. */
export const tightenStudioHomeDir = (dir: string): void => {
  if (process.platform === 'win32') return
  if (resolve(dir) !== resolve(studioHome())) return
  chmodBestEffortSync(dir, 0o700)
}
