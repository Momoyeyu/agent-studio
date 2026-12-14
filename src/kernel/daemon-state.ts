import { Console } from 'node:console'
import {
  chmodSync,
  createWriteStream,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  type DaemonStatus,
  KERNEL_PROTOCOL_VERSION,
  type KernelDaemonRegistration,
  type KernelHealth,
} from '../shared/daemon.ts'
import type { StudioDb } from './db.ts'
import type { PtyManager } from './pty-manager.ts'
import type { RecoveryManager } from './recovery.ts'

const HEARTBEAT_INTERVAL_MS = 5000

export const isDaemonMode = (
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env
): boolean => argv.includes('--daemon') || env.AGENT_STUDIO_DAEMON === '1'

export const daemonRegistrationPath = (dbPath: string): string =>
  join(dirname(resolve(dbPath)), 'kernel-daemon.json')

export const daemonLogPath = (dbPath: string): string =>
  join(dirname(resolve(dbPath)), 'kernel-daemon.log')

export const resolveKernelAppVersion = (): string => {
  if (process.env.AGENT_STUDIO_APP_VERSION) return process.env.AGENT_STUDIO_APP_VERSION
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 4; depth += 1) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
        version?: string
      }
      if (pkg.version) return pkg.version
    } catch {
      // Walk up towards the application root.
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return '0.0.0'
}

const writeRegistrationAtomic = (filePath: string, registration: KernelDaemonRegistration) => {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.tmp`
  writeFileSync(tmpPath, JSON.stringify(registration), { mode: 0o600 })
  renameSync(tmpPath, filePath)
  try {
    chmodSync(filePath, 0o600)
  } catch {
    // Best-effort permission hardening on platforms with POSIX modes.
  }
}

export const removeOwnedDaemonRegistration = (filePath: string): void => {
  try {
    const current = JSON.parse(readFileSync(filePath, 'utf8')) as { pid?: number }
    if (current.pid === process.pid) rmSync(filePath, { force: true })
  } catch {
    // Registration file already absent or replaced.
  }
}

let logsRedirected = false

export const redirectDaemonLogs = (dbPath: string): void => {
  if (logsRedirected) return
  logsRedirected = true
  try {
    const logPath = daemonLogPath(dbPath)
    mkdirSync(dirname(logPath), { recursive: true })
    const fd = openSync(logPath, 'a', 0o600)
    const stream = createWriteStream(logPath, { fd, autoClose: true })
    stream.on('error', () => undefined)
    const writeChunk = (
      chunk: unknown,
      encoding?: BufferEncoding | ((error?: Error | null) => void),
      callback?: (error?: Error | null) => void
    ): boolean => {
      const done = typeof encoding === 'function' ? encoding : callback
      try {
        const data = typeof chunk === 'string' || Buffer.isBuffer(chunk) ? chunk : String(chunk)
        stream.write(data, () => done?.())
      } catch {
        done?.()
      }
      return true
    }
    process.stdout.write = writeChunk as typeof process.stdout.write
    process.stderr.write = writeChunk as typeof process.stderr.write
    const fileConsole = new Console(stream, stream)
    console.log = fileConsole.log.bind(fileConsole)
    console.info = fileConsole.info.bind(fileConsole)
    console.warn = fileConsole.warn.bind(fileConsole)
    console.error = fileConsole.error.bind(fileConsole)
    console.debug = fileConsole.debug.bind(fileConsole)
  } catch {
    // A logging failure must never take down a detached kernel.
  }
}

export interface DaemonControllerOptions {
  db: StudioDb
  pty: PtyManager
  recovery: RecoveryManager
  dbPath: string
  appVersion?: string
  broadcast: (status: DaemonStatus) => void
  onNodesChanged: (taskId: string) => void
  onDetach?: () => void
  requestShutdown: () => void
}

export class DaemonController {
  private readonly startedAt = Date.now()
  private readonly appVersion: string
  private readonly registrationPath: string
  private attached = false
  private registration: KernelDaemonRegistration | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null

  constructor(private readonly options: DaemonControllerOptions) {
    this.appVersion = options.appVersion ?? resolveKernelAppVersion()
    this.registrationPath = daemonRegistrationPath(options.dbPath)
  }

  health(): KernelHealth {
    return {
      ok: true,
      protocol_version: KERNEL_PROTOCOL_VERSION,
      app_version: this.appVersion,
      pid: process.pid,
      attached: this.attached,
    }
  }

  status(): DaemonStatus {
    let active = 0
    for (const node of this.options.db.listNodes()) {
      if (
        this.options.pty.isLive(node.id) ||
        node.status === 'starting' ||
        node.status === 'running' ||
        node.status === 'idle'
      ) {
        active += 1
      }
    }
    return {
      running: true,
      attached: this.attached,
      pid: process.pid,
      app_version: this.appVersion,
      protocol_version: KERNEL_PROTOCOL_VERSION,
      started_at: this.startedAt,
      active_agents: active,
    }
  }

  register(url: string, token: string): void {
    this.registration = {
      pid: process.pid,
      url,
      token,
      protocol_version: KERNEL_PROTOCOL_VERSION,
      app_version: this.appVersion,
      db_path: resolve(this.options.dbPath),
      started_at: this.startedAt,
      heartbeat_at: Date.now(),
    }
    this.writeRegistration()
    this.heartbeatTimer = setInterval(() => this.writeRegistration(true), HEARTBEAT_INTERVAL_MS)
    this.heartbeatTimer.unref()
  }

  private writeRegistration(checkOwnership = false): void {
    const reg = this.registration
    if (!reg) return
    if (checkOwnership) {
      try {
        const current = JSON.parse(readFileSync(this.registrationPath, 'utf8')) as { pid?: number }
        if (typeof current.pid === 'number' && current.pid !== process.pid) {
          // Another kernel has taken over this workspace; stop heartbeating over its registration.
          if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
          this.heartbeatTimer = null
          this.registration = null
          return
        }
      } catch {
        // Registration temporarily unreadable or removed.
      }
    }
    reg.heartbeat_at = Date.now()
    try {
      writeRegistrationAtomic(this.registrationPath, reg)
    } catch {
      // Heartbeat persistence is best-effort; never crash the daemon over it.
    }
  }

  attach(): DaemonStatus {
    this.attached = true
    const status = this.status()
    this.options.broadcast(status)
    return status
  }

  detach(): { ok: true } {
    this.attached = false
    this.options.onDetach?.()
    redirectDaemonLogs(this.options.dbPath)
    this.options.broadcast(this.status())
    return { ok: true }
  }

  async stopAllAgents(): Promise<{ stopped: number }> {
    this.options.recovery.cancel()
    const nodes = this.options.db.listNodes()
    const activeIds = new Set(
      nodes
        .filter(
          (node) =>
            this.options.pty.isLive(node.id) ||
            node.status === 'starting' ||
            node.status === 'running' ||
            node.status === 'idle'
        )
        .map((node) => node.id)
    )
    await this.options.pty.stopAll({ graceful: true, permanent: !this.attached })
    const changedTasks = new Set<string>()
    for (const id of activeIds) {
      const node = this.options.db.getNode(id)
      if (node && node.status !== 'stopped') {
        this.options.db.updateNode(id, { status: 'stopped' })
        changedTasks.add(node.task_id)
      }
    }
    this.options.db.markRecoveryPendingWhere(['pending', 'starting', 'continuing'], 'cancelled')
    this.options.db.clearFinishedRecoveryEntries()
    for (const taskId of changedTasks) this.options.onNodesChanged(taskId)
    this.options.broadcast(this.status())
    if (!this.attached) {
      const timer = setTimeout(() => this.options.requestShutdown(), 25)
      timer.unref()
    }
    return { stopped: activeIds.size }
  }

  close(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    if (this.registration) {
      removeOwnedDaemonRegistration(this.registrationPath)
      this.registration = null
    }
  }
}
