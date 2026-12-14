import { execFileSync } from 'node:child_process'
import { readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  KERNEL_PROTOCOL_VERSION,
  type KernelDaemonRegistration,
  type KernelHealth,
} from '../shared/daemon.ts'
import { killProcessTreeWindows } from './node-runtime.ts'

export const daemonRegistrationPath = (dbPath: string): string =>
  join(dirname(resolve(dbPath)), 'kernel-daemon.json')

export const removeDaemonRegistrationFile = (filePath: string): void => {
  try {
    rmSync(filePath, { force: true })
  } catch {
    // Best-effort cleanup of a stale registration.
  }
}

export const readDaemonRegistration = (filePath: string): KernelDaemonRegistration | null => {
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<KernelDaemonRegistration>
    if (
      typeof raw.pid !== 'number' ||
      !Number.isInteger(raw.pid) ||
      raw.pid <= 0 ||
      typeof raw.url !== 'string' ||
      !raw.url.startsWith('http://127.0.0.1:') ||
      typeof raw.token !== 'string' ||
      !raw.token ||
      typeof raw.protocol_version !== 'number' ||
      typeof raw.db_path !== 'string' ||
      !raw.db_path
    ) {
      return null
    }
    return raw as KernelDaemonRegistration
  } catch {
    return null
  }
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

const waitForPidExit = async (pid: number, timeoutMs: number): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true
    await new Promise((r) => setTimeout(r, 100))
  }
  return !isPidAlive(pid)
}

export const probeDaemonHealth = async (
  url: string,
  timeoutMs = 1500
): Promise<KernelHealth | null> => {
  try {
    const res = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return null
    const health = (await res.json()) as KernelHealth
    if (!health || health.ok !== true || typeof health.pid !== 'number') return null
    return health
  } catch {
    return null
  }
}

export const stopRegisteredDaemon = async (
  reg: KernelDaemonRegistration,
  options: { rpcTimeoutMs?: number; exitTimeoutMs?: number } = {}
): Promise<void> => {
  const rpcTimeoutMs = options.rpcTimeoutMs ?? 3000
  // Must exceed the daemon's own graceful PTY + forced kill teardown budget (~8.5s), otherwise
  // we SIGTERM the daemon before it has finished reaping its child CLI processes.
  const exitTimeoutMs = options.exitTimeoutMs ?? 11_000
  if (!isPidAlive(reg.pid)) return
  try {
    await fetch(`${reg.url}/rpc/shutdown`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${reg.token}`,
      },
      body: '{}',
      signal: AbortSignal.timeout(rpcTimeoutMs),
    })
  } catch {
    // Old daemon may be mid-teardown or unresponsive; fall through to exit polling.
  }
  if (await waitForPidExit(reg.pid, exitTimeoutMs)) return
  if (process.platform === 'win32') {
    await killProcessTreeWindows(reg.pid)
    await waitForPidExit(reg.pid, 2000)
    return
  }
  try {
    process.kill(reg.pid, 'SIGTERM')
  } catch {
    return
  }
  if (await waitForPidExit(reg.pid, 3000)) return
  try {
    process.kill(reg.pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
  await waitForPidExit(reg.pid, 2000)
}

const isKernelProcess = (pid: number): boolean => {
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

const removeRegistrationIfOwned = (filePath: string, pid: number): void => {
  if (readDaemonRegistration(filePath)?.pid === pid) removeDaemonRegistrationFile(filePath)
}

// The registered daemon PID is still alive and owns this workspace, but /healthz has not
// answered yet. Callers must wait for it or fail rather than spawning a second writer.
export class DaemonBusyError extends Error {
  constructor() {
    super('Registered local kernel is alive but not responding yet')
    this.name = 'DaemonBusyError'
  }
}

export const discoverRunningDaemon = async (
  dbPath: string
): Promise<KernelDaemonRegistration | null> => {
  const filePath = daemonRegistrationPath(dbPath)
  const reg = readDaemonRegistration(filePath)
  if (!reg) {
    removeDaemonRegistrationFile(filePath)
    return null
  }
  if (resolve(reg.db_path) !== resolve(dbPath)) return null
  if (!isPidAlive(reg.pid)) {
    removeRegistrationIfOwned(filePath, reg.pid)
    return null
  }
  const health = await probeDaemonHealth(reg.url)
  if (health && health.pid === reg.pid) {
    if (health.protocol_version !== KERNEL_PROTOCOL_VERSION) {
      await stopRegisteredDaemon(reg)
      removeRegistrationIfOwned(filePath, reg.pid)
      return null
    }
    return reg
  }
  if (health && health.pid !== reg.pid) {
    // The port is now served by an unrelated process; the recorded daemon is stale.
    if (!isPidAlive(reg.pid)) removeRegistrationIfOwned(filePath, reg.pid)
    return null
  }
  if (!isPidAlive(reg.pid)) {
    removeRegistrationIfOwned(filePath, reg.pid)
    return null
  }
  // The daemon PID is alive but /healthz did not answer yet: either it is still booting
  // (migrations, PATH discovery) or it is wedged. Never spawn a second writer while it may own the DB.
  const lastBeat = reg.heartbeat_at ?? reg.started_at ?? 0
  if (Date.now() - lastBeat > 15_000 && isKernelProcess(reg.pid)) {
    await stopRegisteredDaemon(reg)
    removeRegistrationIfOwned(filePath, reg.pid)
    return null
  }
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200))
    const latest = readDaemonRegistration(filePath)
    if (!latest || resolve(latest.db_path) !== resolve(dbPath)) return null
    if (!isPidAlive(latest.pid)) {
      removeRegistrationIfOwned(filePath, latest.pid)
      return null
    }
    const polled = await probeDaemonHealth(latest.url, 800)
    if (polled?.pid === latest.pid) {
      if (polled.protocol_version !== KERNEL_PROTOCOL_VERSION) {
        await stopRegisteredDaemon(latest)
        removeRegistrationIfOwned(filePath, latest.pid)
        return null
      }
      return latest
    }
    if (Date.now() - (latest.heartbeat_at ?? lastBeat) > 15_000 && isKernelProcess(latest.pid)) {
      await stopRegisteredDaemon(latest)
      removeRegistrationIfOwned(filePath, latest.pid)
      return null
    }
  }
  throw new DaemonBusyError()
}

export const waitForRegisteredDaemon = async (
  dbPath: string,
  timeoutMs = 10_000
): Promise<KernelDaemonRegistration | null> => {
  const filePath = daemonRegistrationPath(dbPath)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const reg = readDaemonRegistration(filePath)
    if (
      reg &&
      resolve(reg.db_path) === resolve(dbPath) &&
      reg.protocol_version === KERNEL_PROTOCOL_VERSION &&
      isPidAlive(reg.pid)
    ) {
      const health = await probeDaemonHealth(reg.url, 800)
      if (health?.pid === reg.pid && health.protocol_version === KERNEL_PROTOCOL_VERSION) return reg
    }
    await new Promise((r) => setTimeout(r, 200))
  }
  return null
}
