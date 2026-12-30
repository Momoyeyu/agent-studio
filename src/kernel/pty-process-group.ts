import { execFile } from 'node:child_process'
import type { IPty } from '@lydell/node-pty'
import { auxiliaryProcessEnv } from './auxiliary-env.ts'

export const isValidSpawnedPid = (pid: number): boolean =>
  Number.isInteger(pid) && pid > 1 && pid !== process.pid

export const isEsrchError = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException | undefined)?.code === 'ESRCH'

export const signalProcessGroupSigkill = (proc: IPty): void => {
  if (!isValidSpawnedPid(proc.pid)) {
    try {
      proc.kill('SIGKILL')
    } catch {}
    return
  }
  try {
    process.kill(-proc.pid, 'SIGKILL')
  } catch (error) {
    if (isEsrchError(error)) return
    try {
      proc.kill('SIGKILL')
    } catch {}
  }
}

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
    } catch {}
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
