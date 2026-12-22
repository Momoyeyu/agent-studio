import { execFile } from 'node:child_process'
import type { IPty } from '@lydell/node-pty'
import { auxiliaryProcessEnv } from './auxiliary-env.ts'

// Only signal a PTY leader we spawned (its pid doubles as the POSIX process group id); never
// broadcast to our own pid/group or pid 0/1.
export const isValidSpawnedPid = (pid: number): boolean =>
  Number.isInteger(pid) && pid > 1 && pid !== process.pid

export const isEsrchError = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException | undefined)?.code === 'ESRCH'

// POSIX force-kill: target the leader's process group so same-pgid descendants die with it. ESRCH
// means the group is already empty, so do not fall back to signalling the leader again.
export const signalProcessGroupSigkill = (proc: IPty): void => {
  if (!isValidSpawnedPid(proc.pid)) {
    try {
      proc.kill('SIGKILL')
    } catch {
      // Already reaped.
    }
    return
  }
  try {
    process.kill(-proc.pid, 'SIGKILL')
  } catch (error) {
    if (isEsrchError(error)) return
    try {
      proc.kill('SIGKILL')
    } catch {
      // Already reaped.
    }
  }
}

// Descendants that ignored SIGHUP/SIGTERM stay in the leader's process group after the leader
// exits (reparented to PID 1 but keeping the pgid), so sweep survivors once with SIGKILL.
export const sweepProcessGroup = (proc: IPty): void => {
  if (process.platform === 'win32' || !isValidSpawnedPid(proc.pid)) return
  try {
    process.kill(-proc.pid, 0)
  } catch (error) {
    if (isEsrchError(error)) return
  }
  try {
    process.kill(-proc.pid, 'SIGKILL')
  } catch (error) {
    if (isEsrchError(error)) return
    try {
      proc.kill('SIGKILL')
    } catch {
      // Already reaped.
    }
  }
}

export const killProcessTreeWindows = (pid: number): Promise<void> =>
  new Promise((resolveKill) => {
    if (!isValidSpawnedPid(pid)) {
      resolveKill()
      return
    }
    try {
      execFile(
        'taskkill',
        ['/pid', String(pid), '/T', '/F'],
        { env: auxiliaryProcessEnv(process.env), windowsHide: true, timeout: 5000 },
        () => resolveKill()
      )
    } catch {
      resolveKill()
    }
  })
