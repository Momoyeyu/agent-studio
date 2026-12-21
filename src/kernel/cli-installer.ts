import type { ChildProcess } from 'node:child_process'
import {
  type CliInstallAction,
  type CliInstallJob,
  type CliInstallRecipe,
  hasCliInstallSpec,
  isCliInstallAction,
  resolveCliInstallRecipe,
} from '../shared/cli-installation.ts'
import type { CommandPreset } from '../shared/types.ts'
import {
  attachInstallOutputCapture,
  buildCliInstallEnv,
  buildCliInstallSpawn,
  type CliInstallSpawn,
  defaultCliInstallSpawn,
  INSTALL_SHUTDOWN_ERROR,
  type InstallOutcome,
  killPosixInstallGroup,
  resolveInstallError,
  summarizeInstallOutput,
  toInstallError,
} from './cli-install-process.ts'
import { isEsrchError, isValidSpawnedPid, killProcessTreeWindows } from './pty-process-group.ts'
import { StudioRpcError } from './rpc-error.ts'

export const CLI_INSTALL_TIMEOUT_MS = 300_000
export const CLI_INSTALL_UNSUPPORTED_CODE = 'cli_install_unsupported' as const
export const CLI_INSTALL_INVALID_ACTION_CODE = 'cli_install_invalid_action' as const

const DEFAULT_KILL_GRACE_MS = 3000
const DEFAULT_STDIO_DRAIN_MS = 3000

export interface CliInstallerDeps {
  getUserPath: (options?: { force?: boolean }) => Promise<string>
  // Forces login PATH re-discovery, probes presets, and broadcasts `presets` on change.
  // Returns null when availability probing is unavailable (post-install state cannot be verified).
  refreshAvailability: () => Promise<CommandPreset[] | null>
  broadcast: (job: CliInstallJob) => void
  syncRuntime?: () => void
  isPresetInstalled?: (presetId: string) => Promise<boolean>
  isClosed?: () => boolean
  env?: () => NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  now?: () => number
  timeoutMs?: number
  killGraceMs?: number
  stdioDrainMs?: number
  spawn?: CliInstallSpawn
  killPosixGroup?: (pid: number, signal: NodeJS.Signals) => void
  killWindowsTree?: (pid: number) => Promise<void>
  bashExists?: () => boolean
}

interface ActiveInstall {
  job: CliInstallJob
  child: ChildProcess | null
  timer: ReturnType<typeof setTimeout> | null
  killTimer: ReturnType<typeof setTimeout> | null
  drainTimer: ReturnType<typeof setTimeout> | null
  output: string
  timedOut: boolean
  closed: boolean
  settled: boolean
}

const unrefTimer = (timer: ReturnType<typeof setTimeout>): void => {
  timer.unref?.()
}

// Strictly increasing per preset so same-millisecond retries are never treated as stale by clients.
const nextStartedAt = (now: number, prev: CliInstallJob | undefined): number =>
  prev ? Math.max(now, prev.started_at + 1) : now

export class CliInstaller {
  private readonly jobs = new Map<string, CliInstallJob>()
  private readonly active = new Set<ActiveInstall>()
  private readonly finalizing = new Map<string, Promise<void>>()
  private disposed = false
  private readonly platform: NodeJS.Platform
  private readonly now: () => number
  private readonly timeoutMs: number
  private readonly killGraceMs: number
  private readonly stdioDrainMs: number
  private readonly spawnFn: CliInstallSpawn
  private readonly killPosixGroup: (pid: number, signal: NodeJS.Signals) => void
  private readonly killWindowsTree: (pid: number) => Promise<void>

  constructor(private readonly deps: CliInstallerDeps) {
    this.platform = deps.platform ?? process.platform
    this.now = deps.now ?? Date.now
    this.timeoutMs = deps.timeoutMs ?? CLI_INSTALL_TIMEOUT_MS
    this.killGraceMs = deps.killGraceMs ?? DEFAULT_KILL_GRACE_MS
    this.stdioDrainMs = deps.stdioDrainMs ?? DEFAULT_STDIO_DRAIN_MS
    this.spawnFn = deps.spawn ?? defaultCliInstallSpawn
    this.killPosixGroup = deps.killPosixGroup ?? killPosixInstallGroup
    this.killWindowsTree = deps.killWindowsTree ?? killProcessTreeWindows
  }

  list(): CliInstallJob[] {
    return [...this.jobs.values()]
      .sort((a, b) => a.started_at - b.started_at)
      .map((job) => ({ ...job }))
  }

  async start(input: { id: unknown; action?: unknown }): Promise<CliInstallJob> {
    const id = typeof input.id === 'string' ? input.id.trim() : ''
    if (!hasCliInstallSpec(id)) {
      throw new StudioRpcError(
        `One-click install is only supported for built-in CLIs (received "${id}")`,
        { code: CLI_INSTALL_UNSUPPORTED_CODE }
      )
    }
    const rawAction = input.action
    if (rawAction !== undefined && rawAction !== null && !isCliInstallAction(rawAction)) {
      throw new StudioRpcError(`Invalid CLI install action: ${JSON.stringify(rawAction)}`, {
        code: CLI_INSTALL_INVALID_ACTION_CODE,
      })
    }
    this.assertOpen()
    // A finished process still verifying availability is no longer "running": let it settle first
    // so a re-click starts a fresh job instead of returning the stale one.
    await this.finalizing.get(id)
    this.assertOpen()
    const running = this.jobs.get(id)
    if (running?.status === 'running') return { ...running }

    const action: CliInstallAction = isCliInstallAction(rawAction)
      ? rawAction
      : await this.resolveDefaultAction(id)
    this.assertOpen()
    // Re-check after the async default-action probe so concurrent calls for the same id share one job.
    const raced = this.jobs.get(id)
    if (raced?.status === 'running') return { ...raced }

    const recipe = resolveCliInstallRecipe(id, action, this.platform)
    if (!recipe) {
      throw new StudioRpcError(`No ${action} recipe for "${id}" on ${this.platform}`, {
        code: CLI_INSTALL_UNSUPPORTED_CODE,
      })
    }
    const job: CliInstallJob = {
      preset_id: id,
      action,
      status: 'running',
      command: recipe.command,
      started_at: nextStartedAt(this.now(), this.jobs.get(id)),
    }
    const entry: ActiveInstall = {
      job,
      child: null,
      timer: null,
      killTimer: null,
      drainTimer: null,
      output: '',
      timedOut: false,
      closed: false,
      settled: false,
    }
    this.jobs.set(id, job)
    this.active.add(entry)
    this.deps.broadcast({ ...job })
    void this.run(entry, recipe).catch((error: unknown) =>
      this.finalize(entry, { code: null, signal: null, spawnError: toInstallError(error) })
    )
    return { ...job }
  }

  // Terminates every running installer process tree on kernel shutdown: SIGTERM, then wait for
  // exit up to `killGraceMs` and SIGKILL-sweep survivors so no detached POSIX group is orphaned.
  async dispose(): Promise<void> {
    this.disposed = true
    const pending: ActiveInstall[] = []
    for (const entry of [...this.active]) {
      if (entry.settled) continue
      this.recordShutdown(entry)
      this.killTree(entry, 'SIGTERM')
      if (entry.child && !entry.closed) pending.push(entry)
    }
    if (pending.length === 0) return
    await new Promise<void>((resolve) => {
      let remaining = pending.length
      const timer = setTimeout(() => {
        for (const entry of pending) {
          if (!entry.closed) this.killTree(entry, 'SIGKILL')
        }
        resolve()
      }, this.killGraceMs)
      unrefTimer(timer)
      for (const entry of pending) {
        entry.child?.once('close', () => {
          entry.closed = true
          remaining -= 1
          if (remaining === 0) {
            clearTimeout(timer)
            resolve()
          }
        })
      }
    })
    for (const entry of pending) this.destroyStdio(entry)
  }

  private isClosing(): boolean {
    return this.disposed || this.deps.isClosed?.() === true
  }

  private assertOpen(): void {
    if (this.isClosing()) throw new Error('Agent Studio is shutting down')
  }

  private recordShutdown(entry: ActiveInstall): void {
    entry.settled = true
    this.clearTimers(entry)
    this.active.delete(entry)
    const output = summarizeInstallOutput(entry.output)
    this.jobs.set(entry.job.preset_id, {
      ...entry.job,
      status: 'failed',
      finished_at: this.now(),
      error: INSTALL_SHUTDOWN_ERROR,
      ...(output ? { output } : {}),
    })
  }

  private async resolveDefaultAction(presetId: string): Promise<CliInstallAction> {
    if (!this.deps.isPresetInstalled) return 'install'
    const installed = await this.deps.isPresetInstalled(presetId).catch(() => false)
    return installed ? 'update' : 'install'
  }

  private async run(entry: ActiveInstall, recipe: CliInstallRecipe): Promise<void> {
    const userPath = await this.deps.getUserPath({ force: true }).catch(() => '')
    if (entry.settled) return
    if (this.isClosing()) {
      this.recordShutdown(entry)
      return
    }
    let child: ChildProcess
    try {
      const env = buildCliInstallEnv({
        userPath,
        baseEnv: this.deps.env?.(),
        platform: this.platform,
      })
      const specInput = { recipe, env, platform: this.platform, bashExists: this.deps.bashExists }
      const spec = buildCliInstallSpawn(specInput)
      child = this.spawnFn(spec.file, spec.args, spec.options)
    } catch (error) {
      await this.finalize(entry, { code: null, signal: null, spawnError: toInstallError(error) })
      return
    }
    entry.child = child
    if (entry.settled) {
      // Disposed while the shell was being spawned: kill immediately and reap stdio.
      this.killTree(entry, 'SIGTERM')
      this.scheduleForceKill(entry, { finalizeOnKill: false })
      this.destroyStdio(entry)
      return
    }
    attachInstallOutputCapture(child, (text) => {
      if (!entry.settled) entry.output = text
    })
    let exited: InstallOutcome | null = null
    child.once('error', (error: Error) => {
      void this.finalize(entry, { code: null, signal: null, spawnError: error })
    })
    child.once('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      // The shell already exited: stop the install timeout so a slow stdio drain past the
      // deadline is never misclassified as a timeout or signals a reaped process group.
      if (entry.timer) clearTimeout(entry.timer)
      entry.timer = null
      exited = { code, signal }
      // A background grandchild inheriting stdout/stderr can delay 'close' indefinitely; drain
      // briefly, then release the pipes and finalize with the shell's real exit code.
      entry.drainTimer = setTimeout(() => {
        entry.drainTimer = null
        this.destroyStdio(entry)
        void this.finalize(entry, exited ?? { code, signal })
      }, this.stdioDrainMs)
      unrefTimer(entry.drainTimer)
    })
    child.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
      entry.closed = true
      void this.finalize(entry, exited ?? { code, signal })
    })
    entry.timer = setTimeout(() => this.onTimeout(entry), this.timeoutMs)
    unrefTimer(entry.timer)
  }

  private onTimeout(entry: ActiveInstall): void {
    if (entry.settled) return
    entry.timedOut = true
    this.killTree(entry, 'SIGTERM')
    this.scheduleForceKill(entry, { finalizeOnKill: true })
  }

  private scheduleForceKill(entry: ActiveInstall, options: { finalizeOnKill: boolean }): void {
    if (!entry.child || entry.killTimer) return
    entry.killTimer = setTimeout(() => {
      entry.killTimer = null
      this.killTree(entry, 'SIGKILL')
      this.destroyStdio(entry)
      if (options.finalizeOnKill) void this.finalize(entry, { code: null, signal: 'SIGKILL' })
    }, this.killGraceMs)
    unrefTimer(entry.killTimer)
  }

  private killTree(entry: ActiveInstall, signal: NodeJS.Signals): void {
    const child = entry.child
    if (!child) return
    const pid = child.pid
    if (this.platform === 'win32') {
      if (typeof pid === 'number') void this.killWindowsTree(pid).catch(() => undefined)
      return
    }
    if (typeof pid === 'number' && isValidSpawnedPid(pid)) {
      try {
        this.killPosixGroup(pid, signal)
        return
      } catch (error) {
        if (isEsrchError(error)) return
      }
    }
    try {
      child.kill(signal)
    } catch {
      // Already exited.
    }
  }

  private destroyStdio(entry: ActiveInstall): void {
    entry.child?.stdout?.destroy()
    entry.child?.stderr?.destroy()
  }

  private clearTimers(entry: ActiveInstall): void {
    if (entry.timer) clearTimeout(entry.timer)
    if (entry.killTimer) clearTimeout(entry.killTimer)
    if (entry.drainTimer) clearTimeout(entry.drainTimer)
    entry.timer = null
    entry.killTimer = null
    entry.drainTimer = null
  }

  private finalize(entry: ActiveInstall, outcome: InstallOutcome): Promise<void> {
    if (entry.settled) return this.finalizing.get(entry.job.preset_id) ?? Promise.resolve()
    entry.settled = true
    this.clearTimers(entry)
    this.active.delete(entry)
    const id = entry.job.preset_id
    const pending = this.runFinalize(entry, outcome).finally(() => {
      if (this.finalizing.get(id) === pending) this.finalizing.delete(id)
    })
    this.finalizing.set(id, pending)
    return pending
  }

  private async runFinalize(entry: ActiveInstall, outcome: InstallOutcome): Promise<void> {
    const output = summarizeInstallOutput(entry.output)
    let presets: CommandPreset[] | null = null
    let refreshError: string | undefined
    // Nothing executed on spawn failure, so skip the login-shell PATH re-discovery.
    if (!outcome.spawnError && !this.isClosing()) {
      try {
        presets = await this.deps.refreshAvailability()
      } catch (error) {
        refreshError = toInstallError(error).message
      }
    }
    const closing = this.isClosing()
    const error = closing
      ? INSTALL_SHUTDOWN_ERROR
      : resolveInstallError({
          job: entry.job,
          outcome,
          timedOut: entry.timedOut,
          timeoutMs: this.timeoutMs,
          presets,
          ...(refreshError ? { refreshError } : {}),
        })
    if (!error) {
      try {
        this.deps.syncRuntime?.()
      } catch {
        // Skill/shim sync is best-effort and must never fail a successful install.
      }
    }
    const finalJob: CliInstallJob = {
      ...entry.job,
      status: error ? 'failed' : 'succeeded',
      finished_at: this.now(),
      ...(error ? { error } : {}),
      ...(output ? { output } : {}),
    }
    this.jobs.set(entry.job.preset_id, finalJob)
    if (!closing) this.deps.broadcast({ ...finalJob })
  }
}
