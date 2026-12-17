import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { delimiter } from 'node:path'
import type { IDisposable, IPty } from '@lydell/node-pty'
import { sanitizeInheritedEnv } from '../shared/inherited-env.ts'
import { CodexNoDaemonProbe } from './codex-daemon.ts'
import { mergeEnvPath, sanitizeStaleLoopbackProxyEnv } from './paths.ts'
import { type buildNodeLaunch, resolveLaunchForPlatform, toPtySpawnArgs } from './presets.ts'
import type { LiveNode } from './pty-types.ts'
import { classifySpawnError, type SpawnErrorClassification } from './spawn-error-classifier.ts'

const require = createRequire(import.meta.url)
const nodePty = require('@lydell/node-pty') as typeof import('@lydell/node-pty')

type NodeLaunch = ReturnType<typeof buildNodeLaunch>

const EARLY_FAULT_WINDOW_MS = 10_000
const EARLY_FAULT_TAIL_CHARS = 8192
const SIGHUP_GRACE_MS = 450
const SIGKILL_AFTER_HUP_MS = 1500
const POST_SIGKILL_TIMEOUT_MS = 1000

export const withSpawnClassification = (error: unknown): Error => {
  const spawnClassification = classifySpawnError(error)
  const target = error instanceof Error ? error : new Error(spawnClassification.message)
  return Object.assign(target, { spawnClassification })
}

export const isPidAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

const killProcessTreeWindows = (pid: number): Promise<void> =>
  new Promise((resolveKill) => {
    if (!Number.isInteger(pid) || pid <= 0) {
      resolveKill()
      return
    }
    execFile(
      'taskkill',
      ['/pid', String(pid), '/T', '/F'],
      { windowsHide: true, timeout: 5000 },
      () => resolveKill()
    )
  })

// Resolves true as soon as the PTY exit event fires, clearing the timeout so no timer outlives exit.
const waitExitOrTimeout = (exitPromise: Promise<unknown>, ms: number): Promise<boolean> =>
  new Promise((resolve) => {
    let settled = false
    const finish = (exited: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(exited)
    }
    const timer = setTimeout(() => finish(false), ms)
    timer.unref?.()
    void exitPromise.then(
      () => finish(true),
      () => finish(true)
    )
  })

export const buildSpawnEnv = async (
  nodeEnv: Record<string, string>,
  launchEnv: Record<string, string> | undefined
): Promise<Record<string, string>> => {
  const baseEnv: NodeJS.ProcessEnv = sanitizeInheritedEnv(process.env, {
    allAgentStudioKeys: true,
  })
  const explicitEnvKeys = new Set<string>()
  const prependPaths: string[] = []
  for (const source of [nodeEnv, launchEnv]) {
    for (const [key, value] of Object.entries(source ?? {})) {
      if (value === undefined) continue
      if (key.toLowerCase() === 'path') {
        prependPaths.push(...value.split(delimiter).filter(Boolean))
      } else {
        baseEnv[key] = value
        explicitEnvKeys.add(key)
      }
    }
  }
  const mergedEnv = mergeEnvPath(baseEnv, prependPaths) as Record<string, string>
  mergedEnv.TERM = 'xterm-256color'
  mergedEnv.COLORTERM = 'truecolor'
  delete mergedEnv.COLUMNS
  delete mergedEnv.LINES
  const locale = mergedEnv.LC_ALL || mergedEnv.LC_CTYPE || mergedEnv.LANG || ''
  if (!/utf-?8/i.test(locale)) {
    if (!mergedEnv.LANG || /^(?:C|POSIX)$/i.test(mergedEnv.LANG)) mergedEnv.LANG = 'en_US.UTF-8'
    if (
      process.platform === 'darwin' &&
      (!mergedEnv.LC_CTYPE || /^(?:C|POSIX)$/i.test(mergedEnv.LC_CTYPE))
    ) {
      mergedEnv.LC_CTYPE = 'UTF-8'
    }
  }
  return sanitizeStaleLoopbackProxyEnv(mergedEnv, explicitEnvKeys)
}

export class PtyProcessSupervisor {
  private readonly codexNoDaemonProbe = new CodexNoDaemonProbe()

  constructor(
    private readonly options: {
      onSpawnFault?: (nodeId: string, fault: SpawnErrorClassification) => void
      faultWindowMs?: number
    } = {}
  ) {}

  async spawn(input: {
    nodeId?: string
    launch: NodeLaunch
    startupCommand: string | null
    cwd: string
    env: Record<string, string>
    cols: number
    rows: number
  }): Promise<IPty> {
    const launchArgs = await this.codexNoDaemonProbe.resolveLaunchArgs(input.launch, {
      startupCommand: input.startupCommand,
      env: input.env,
      cwd: input.cwd,
    })
    const platformLaunch = resolveLaunchForPlatform(
      { ...input.launch, args: launchArgs },
      input.env
    )
    let proc: IPty
    try {
      proc = nodePty.spawn(platformLaunch.command, toPtySpawnArgs(platformLaunch), {
        name: 'xterm-256color',
        cols: input.cols,
        rows: input.rows,
        cwd: input.cwd,
        env: input.env,
        ...(process.platform === 'win32' ? { useConpty: true } : {}),
      })
    } catch (error) {
      throw withSpawnClassification(error)
    }
    if (this.options.onSpawnFault && input.nodeId) {
      this.watchEarlyLocalServiceExit(input.nodeId, proc)
    }
    return proc
  }

  private watchEarlyLocalServiceExit(nodeId: string, proc: IPty): void {
    let tail = ''
    let settled = false
    const disposables: IDisposable[] = []
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      for (const item of disposables.splice(0)) {
        try {
          item.dispose()
        } catch {
          // Already disposed.
        }
      }
    }
    const timer = setTimeout(finish, this.options.faultWindowMs ?? EARLY_FAULT_WINDOW_MS)
    timer.unref?.()
    disposables.push(
      proc.onData((data) => {
        tail = (tail + data).slice(-EARLY_FAULT_TAIL_CHARS)
      }),
      proc.onExit(({ exitCode }) => {
        finish()
        if (exitCode === 0) return
        const fault = classifySpawnError(tail)
        if (fault.kind === 'local_service') this.options.onSpawnFault?.(nodeId, fault)
      })
    )
  }

  killOrphan(proc: IPty): void {
    try {
      if (process.platform !== 'win32' && proc.pid > 0) {
        try {
          process.kill(-proc.pid, 'SIGKILL')
        } catch {
          proc.kill('SIGKILL')
        }
      } else {
        proc.kill()
      }
    } catch {
      // Already exited.
    }
    if (process.platform === 'win32' && isPidAlive(proc.pid)) {
      void killProcessTreeWindows(proc.pid)
    }
  }

  async stop(liveNode: LiveNode, options?: { graceful?: boolean; waitMs?: number }): Promise<void> {
    if (options?.graceful) {
      await this.stopGracefully(liveNode, options.waitMs)
      return
    }
    await this.stopImmediately(liveNode)
  }

  private async stopGracefully(liveNode: LiveNode, waitMsOption?: number): Promise<void> {
    const isWindows = process.platform === 'win32'
    const pid = liveNode.proc.pid
    const waitMs = waitMsOption ?? (isWindows ? 1500 : 3000)
    if (isWindows) {
      try {
        liveNode.proc.write('\x03')
      } catch {
        // Already gone.
      }
      const secondCtrlC = setTimeout(() => {
        if (!isPidAlive(pid)) return
        try {
          liveNode.proc.write('\x03')
        } catch {
          // Already gone.
        }
      }, 250)
      secondCtrlC.unref?.()
      const exited = await waitExitOrTimeout(liveNode.exitPromise, waitMs)
      clearTimeout(secondCtrlC)
      if (exited) return
      try {
        liveNode.proc.kill()
      } catch {
        // Already gone.
      }
      await killProcessTreeWindows(pid)
      await waitExitOrTimeout(liveNode.exitPromise, POST_SIGKILL_TIMEOUT_MS)
      return
    }

    try {
      if (pid > 0) {
        try {
          process.kill(-pid, 'SIGTERM')
        } catch {
          liveNode.proc.kill('SIGTERM')
        }
      } else {
        liveNode.proc.kill('SIGTERM')
      }
    } catch {
      // Already gone.
    }
    if (await waitExitOrTimeout(liveNode.exitPromise, waitMs)) return
    try {
      if (pid > 0) {
        try {
          process.kill(-pid, 'SIGKILL')
        } catch {
          liveNode.proc.kill('SIGKILL')
        }
      } else {
        liveNode.proc.kill('SIGKILL')
      }
    } catch {
      // Already reaped.
    }
    await waitExitOrTimeout(liveNode.exitPromise, POST_SIGKILL_TIMEOUT_MS)
  }

  private async stopImmediately(liveNode: LiveNode): Promise<void> {
    const isWindows = process.platform === 'win32'
    const pid = liveNode.proc.pid
    const { exitPromise } = liveNode
    try {
      if (!isWindows && pid > 0) {
        try {
          process.kill(-pid, 'SIGHUP')
        } catch {
          liveNode.proc.kill()
        }
      } else {
        liveNode.proc.kill()
      }
    } catch {
      // Already gone.
    }

    let exited = false
    const markExited = () => {
      exited = true
    }
    void exitPromise.then(markExited, markExited)
    let notifyForceKill: () => void = () => {}
    const forceKillSent = new Promise<void>((resolve) => {
      notifyForceKill = resolve
    })
    const forceKillTimer = setTimeout(() => {
      notifyForceKill()
      if (exited) return
      if (isWindows) {
        if (isPidAlive(pid)) void killProcessTreeWindows(pid)
        return
      }
      try {
        liveNode.proc.kill('SIGKILL')
      } catch {
        // Already reaped.
      }
    }, SIGKILL_AFTER_HUP_MS)
    forceKillTimer.unref?.()
    try {
      if (await waitExitOrTimeout(exitPromise, SIGHUP_GRACE_MS)) return
      const exitedBeforeKill = await Promise.race([
        exitPromise.then(() => true),
        forceKillSent.then(() => false),
      ])
      if (exitedBeforeKill) return
      if (isWindows && isPidAlive(pid)) await killProcessTreeWindows(pid)
      await waitExitOrTimeout(exitPromise, POST_SIGKILL_TIMEOUT_MS)
    } finally {
      clearTimeout(forceKillTimer)
    }
  }
}
