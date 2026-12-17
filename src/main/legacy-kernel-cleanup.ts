import { execFileSync } from 'node:child_process'
import { readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { killProcessTreeWindows } from './node-runtime.ts'

export interface LegacyDaemonRegistration {
  pid: number
  url: string
  token: string
  db_path: string
}

export const isPidAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export const legacyDaemonRegistrationPath = (dbPath: string): string =>
  join(dirname(resolve(dbPath)), 'kernel-daemon.json')

export const readLegacyDaemonRegistration = (filePath: string): LegacyDaemonRegistration | null => {
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<LegacyDaemonRegistration>
    if (
      typeof raw.pid !== 'number' ||
      !Number.isInteger(raw.pid) ||
      raw.pid <= 0 ||
      typeof raw.url !== 'string' ||
      !raw.url.startsWith('http://127.0.0.1:') ||
      typeof raw.token !== 'string' ||
      !raw.token ||
      typeof raw.db_path !== 'string' ||
      !raw.db_path
    ) {
      return null
    }
    return raw as LegacyDaemonRegistration
  } catch {
    return null
  }
}

const isLegacyKernelProcess = (pid: number): boolean => {
  try {
    const command =
      process.platform === 'win32'
        ? execFileSync(
            'powershell.exe',
            [
              '-NoProfile',
              '-Command',
              `(Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}").CommandLine`,
            ],
            { encoding: 'utf8', timeout: 2000, windowsHide: true }
          )
        : execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
            encoding: 'utf8',
            timeout: 2000,
          })
    return command.includes('--daemon') || /kernel[\\/]index\.(?:m?js|ts)/.test(command)
  } catch {
    return false
  }
}

const waitForPidExit = async (pid: number, timeoutMs: number): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs
  while (isPidAlive(pid)) {
    if (Date.now() >= deadline) return false
    await new Promise((r) => setTimeout(r, 100))
  }
  return true
}

// Stops a pre-0.7.7 detached kernel registered for this exact DB before we spawn our child kernel.
// Never attaches to it, never touches registrations for another db_path, and only escalates to
// signals after confirming the pid is still a kernel process (guards against recycled PIDs).
export const cleanupLegacyKernelDaemon = async (
  dbPath: string,
  options: { rpcTimeoutMs?: number; exitTimeoutMs?: number } = {}
): Promise<void> => {
  const filePath = legacyDaemonRegistrationPath(dbPath)
  const reg = readLegacyDaemonRegistration(filePath)
  if (!reg || resolve(reg.db_path) !== resolve(dbPath)) {
    if (!reg) rmSync(filePath, { force: true })
    return
  }
  if (!isPidAlive(reg.pid)) {
    rmSync(filePath, { force: true })
    return
  }
  try {
    await fetch(`${reg.url}/rpc/shutdown`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${reg.token}` },
      body: '{}',
      signal: AbortSignal.timeout(options.rpcTimeoutMs ?? 4000),
    })
  } catch {
    // Old daemon may be unresponsive; poll exit and fall back to signals below.
  }
  const exited = await waitForPidExit(reg.pid, options.exitTimeoutMs ?? 9000)
  if (!exited && isPidAlive(reg.pid) && isLegacyKernelProcess(reg.pid)) {
    try {
      if (process.platform === 'win32') await killProcessTreeWindows(reg.pid)
      else process.kill(reg.pid, 'SIGTERM')
    } catch {
      // Already gone.
    }
    await waitForPidExit(reg.pid, 2000)
  }
  if (!isPidAlive(reg.pid)) rmSync(filePath, { force: true })
}
