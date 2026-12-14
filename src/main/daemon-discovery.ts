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
  const exitTimeoutMs = options.exitTimeoutMs ?? 6000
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
    removeDaemonRegistrationFile(filePath)
    return null
  }
  const health = await probeDaemonHealth(reg.url)
  if (!health || health.pid !== reg.pid) {
    // Only our own daemon answers with a matching PID; never signal an unverified PID.
    if (!isPidAlive(reg.pid)) removeDaemonRegistrationFile(filePath)
    return null
  }
  if (health.protocol_version !== KERNEL_PROTOCOL_VERSION) {
    await stopRegisteredDaemon(reg)
    removeDaemonRegistrationFile(filePath)
    return null
  }
  return reg
}
