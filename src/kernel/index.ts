import { randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { Socket } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AgentNode, CommandPreset, StudioEvent } from '../shared/types.ts'
import { AutoSleepController } from './auto-sleep.ts'
import { disposeInspectionServices } from './chat-diff-rpc.ts'
import type { CliAvailability } from './cli-availability.ts'
import type { CliInstallerDeps } from './cli-installer.ts'
import { StudioDb } from './db.ts'
import { GuardianBootError, guardDatabaseBeforeOpen } from './db-guardian.ts'
import { createInitialViewportGate } from './initial-viewport.ts'
import { acquireKernelLock, KERNEL_LOCKED_MARKER } from './kernel-lock.ts'
import { createNodeEnvProvider } from './node-env.ts'
import { cliBinDir, defaultDbPath, discoverUserPath, resolveCliEntry } from './paths.ts'
import { PtyManager } from './pty-manager.ts'
import { RecoveryManager, type RecoveryManagerOptions } from './recovery.ts'
import { type ControlServerHandle, startControlServer } from './server.ts'
import { StudioService } from './service.ts'
import {
  createDefaultCliAvailability,
  createServiceCliInstaller,
  startInitialCliProbe,
} from './service-cli-availability.ts'
import { syncAgentStudioRuntime } from './skill.ts'
import { reconcileUserMessageDelivery } from './user-message-reconcile.ts'

const moduleDir = dirname(fileURLToPath(import.meta.url))

type ServiceEvents = ConstructorParameters<typeof StudioService>[2]

export const createEventBroadcaster = (
  db: StudioDb,
  syncRuntime: () => void,
  listPresets: () => CommandPreset[]
) => {
  let server: ControlServerHandle | undefined
  let presentNode = (node: AgentNode) => node
  const hasClients = () => server?.hasClients?.() ?? false
  const broadcast = (event: StudioEvent) => server?.broadcast(event)
  const events: ServiceEvents = {
    projects: () => {
      if (hasClients()) broadcast({ type: 'projects', projects: db.listProjects() })
    },
    tasks: (project_id) => {
      if (hasClients()) broadcast({ type: 'tasks', project_id, tasks: db.listTasks(project_id) })
    },
    nodes: (task_id, nodes) => {
      if (!hasClients()) return
      const presented = (nodes ?? db.listNodes(task_id)).map(presentNode)
      broadcast({ type: 'nodes', task_id, nodes: presented })
    },
    presets: () => {
      syncRuntime()
      if (hasClients()) broadcast({ type: 'presets', presets: listPresets() })
    },
    presetsAvailability: () => {
      if (hasClients()) broadcast({ type: 'presets', presets: listPresets() })
    },
    handoff: (handoff) => broadcast({ type: 'handoff', handoff }),
    handoffCleared: (nodeId) => broadcast({ type: 'handoff_cleared', node_id: nodeId }),
    interaction: (interaction) => broadcast({ type: 'interaction', interaction }),
    interactionCleared: (nodeId, taskId) =>
      broadcast({ type: 'interaction_cleared', node_id: nodeId, task_id: taskId }),
    recovery: (status) => broadcast({ type: 'recovery', status }),
  }
  return {
    events,
    broadcast,
    hasClients,
    bind: (handle: ControlServerHandle, pty: PtyManager) => {
      server = handle
      presentNode = (node) => pty.presentNode(node)
    },
  }
}

const createShutdown = (input: {
  db: StudioDb
  pty: PtyManager
  autoSleep: AutoSleepController
  service: StudioService
  recovery: RecoveryManager
  server: ControlServerHandle
  releaseLock: () => void
}): (() => Promise<void>) => {
  let shutdownPromise: Promise<void> | null = null
  return () => {
    shutdownPromise ??= (async () => {
      // Flip the shutdown guard and capture the recovery snapshot in the same synchronous turn
      // so no PTY onExit can slip between the snapshot and stopAll and be misrecorded as a crash.
      input.autoSleep.stop()
      input.pty.lifecycle.beginShutdown()
      let snapshot: ReturnType<PtyManager['captureShutdownRecoverySnapshot']> = []
      try {
        // Pre-stop snapshot covers the 8.5s SIGKILL fallback if graceful teardown stalls.
        snapshot = input.pty.captureShutdownRecoverySnapshot()
        input.db.replaceRecoveryEntries(snapshot, { preserveUnresolvedFailed: true })
      } catch {
        // Best-effort recovery snapshot before graceful teardown.
      }
      input.recovery.stop()
      const disposingInstalls = input.service.cliInstaller?.dispose()
      disposeInspectionServices(input.service)
      input.service.voicePolish.dispose()
      // Stop accepting new RPC/WS connections before tearing down PTYs.
      const closingServer = input.server.close()
      await input.pty.stopAll({ graceful: true, permanent: true })
      await Promise.all([closingServer, disposingInstalls])
      input.pty.lifecycle.markClosed()
      input.db.close()
      process.off('exit', input.releaseLock)
      input.releaseLock()
    })()
    return shutdownPromise
  }
}

const openGuardedDatabase = (dbPath: string) => {
  const releaseLock = acquireKernelLock(dbPath)
  process.once('exit', releaseLock)
  let db: StudioDb | undefined
  try {
    const { restoredFromBackup } = guardDatabaseBeforeOpen(dbPath)
    db = new StudioDb(dbPath, { resetActiveStatuses: true })
    // Audit recent user prompts against their session logs before failing leftover `pending` rows,
    // so a prompt that landed just before exit is confirmed instead of flagged.
    const flaggedUserMessages = reconcileUserMessageDelivery(db)
    db.failPendingMessagesFromPreviousKernel()
    return { db, releaseLock, restoredFromBackup, flaggedUserMessages }
  } catch (error) {
    try {
      db?.close()
    } finally {
      process.off('exit', releaseLock)
      releaseLock()
    }
    throw error
  }
}

const createSyncRuntime = (db: StudioDb, cliEntryPath: string) => () => {
  try {
    syncAgentStudioRuntime({ presets: db.listPresets(), cliEntryPath })
  } catch {
    // Never let Skill/CLI shim sync failures block kernel startup, preset updates, or installs.
  }
}

const createKernelService = (
  input: {
    db: StudioDb
    pty: PtyManager
    bus: { events: ServiceEvents; broadcast: (event: StudioEvent) => void }
    recovery: RecoveryManager
    cliAvailability: CliAvailability
    syncRuntime: () => void
  },
  installerDeps?: Partial<CliInstallerDeps>
): StudioService => {
  let service: StudioService | null = null
  const cliInstaller = createServiceCliInstaller({
    host: () => {
      if (!service) throw new Error('StudioService is not initialized')
      return service
    },
    broadcast: (job) => input.bus.broadcast({ type: 'cli_install', job }),
    syncRuntime: input.syncRuntime,
    ...(installerDeps ? { overrides: installerDeps } : {}),
  })
  service = new StudioService(
    input.db,
    input.pty,
    input.bus.events,
    input.recovery,
    input.cliAvailability,
    cliInstaller
  )
  return service
}

const createAutoSleep = (db: StudioDb, pty: PtyManager, service: StudioService) =>
  new AutoSleepController({
    db,
    liveNodes: pty.liveNodes,
    screen: pty.screen,
    lifecycle: pty.lifecycle,
    sessions: pty.sessions,
    wakes: pty.wakes,
    disconnects: pty.disconnects,
    hasEscalatedInteraction: (nodeId) => service.getInteraction(nodeId)?.escalated_to_user === true,
    stopNode: (nodeId) => pty.stop(nodeId),
    getSettings: () => db.getRecoverySettings(),
  })

export const bootstrapKernel = async (
  options: {
    dbPath?: string
    masterToken?: string
    autoRestore?: boolean
    recoveryOptions?: RecoveryManagerOptions
    initialViewportWaitMs?: number
    onShutdownRequest?: () => void
    cliAvailability?: CliAvailability
    cliInstallerDeps?: Partial<CliInstallerDeps>
  } = {}
) => {
  const dbPath = options.dbPath ?? defaultDbPath()
  const masterToken =
    options.masterToken ?? process.env.AGENT_STUDIO_MASTER_TOKEN ?? randomBytes(32).toString('hex')

  // Login-shell PATH discovery takes hundreds of ms; overlap it with startup and only
  // await it when the first PTY actually needs its environment.
  const userPathPromise = discoverUserPath().catch(() => '')
  const cliAvailability = options.cliAvailability ?? createDefaultCliAvailability(userPathPromise)
  const cliEntryPath = resolveCliEntry()
  const shimDir = cliBinDir()
  const { db, releaseLock, restoredFromBackup, flaggedUserMessages } = openGuardedDatabase(dbPath)
  const syncRuntime = createSyncRuntime(db, cliEntryPath)
  syncRuntime()

  const bus = createEventBroadcaster(db, syncRuntime, () =>
    cliAvailability.decoratePresets(db.listPresets())
  )
  const initialViewport = createInitialViewportGate(options.initialViewportWaitMs)
  let serverUrl = ''
  let service!: StudioService
  const pty = new PtyManager(
    db,
    {
      onTerminal: (nodeId, data, endOffset) =>
        bus.broadcast({
          type: 'terminal',
          node_id: nodeId,
          data,
          end_offset: endOffset,
          boot_id: pty.kernelBootId,
        }),
      onNodesChanged: bus.events.nodes,
      onInteractionChange: (...args) => service.handleInteractionChange(...args),
      onDraftRestored: (nodeId, taskId, chars) =>
        bus.broadcast({ type: 'draft_restored', node_id: nodeId, task_id: taskId, chars }),
      onInputRejected: (nodeId, message) =>
        bus.broadcast({ type: 'input_rejected', node_id: nodeId, message }),
      onTerminalResize: () => initialViewport.notifyResize(),
      onSessionIssue: (nodeId, issue, holderName) =>
        service.handleSessionIssue(nodeId, issue, holderName),
      onUserMessageChange: (task_id, node_id) =>
        bus.broadcast({ type: 'messages', task_id, node_id }),
    },
    createNodeEnvProvider(db, shimDir, userPathPromise, () => serverUrl),
    { cliAvailability }
  )
  const recovery = new RecoveryManager(
    db,
    pty,
    (status) => bus.broadcast({ type: 'recovery', status }),
    options.recoveryOptions
  )
  const kernelDeps = { db, pty, bus, recovery, cliAvailability, syncRuntime }
  service = createKernelService(kernelDeps, options.cliInstallerDeps)
  const autoSleep = createAutoSleep(db, pty, service)
  autoSleep.start()

  const server = await startControlServer({
    service,
    masterToken,
    onShutdown: () => options.onShutdownRequest?.(),
  })
  serverUrl = server.url
  bus.bind(server, pty)
  for (const { task_id, node_id } of flaggedUserMessages) {
    bus.broadcast({ type: 'messages', task_id, node_id })
  }
  startInitialCliProbe({ userPathPromise, lifecycle: pty.lifecycle, service, events: bus.events })

  if (options.autoRestore !== false && process.env.AGENT_STUDIO_NO_RESTORE !== '1') {
    setImmediate(() => {
      const startAutoRecovery = async () => {
        if (db.listRecoveryEntries().length > 0) await initialViewport.wait()
        await recovery.start({ auto: true })
      }
      void startAutoRecovery()
    })
  }

  return {
    db,
    pty,
    autoSleep,
    service,
    recovery,
    server,
    masterToken,
    binDir: shimDir,
    restoredFromBackup,
    shutdown: createShutdown({ db, pty, autoSleep, service, recovery, server, releaseLock }),
  }
}

const realpathOrSelf = (value: string): string => {
  try {
    return realpathSync(value)
  } catch {
    return value
  }
}

export const isKernelMainEntry = (argv1: string | undefined, importMetaUrl: string): boolean => {
  if (!argv1) return false
  return realpathOrSelf(resolve(argv1)) === realpathOrSelf(fileURLToPath(importMetaUrl))
}

const isMain = isKernelMainEntry(process.argv[1], import.meta.url)

const writeLinesAndExit = (code: number, stdoutLine: string, stderrLine?: string): void => {
  const forceExit = setTimeout(() => process.exit(code), 1000)
  forceExit.unref()
  const finish = () => {
    clearTimeout(forceExit)
    process.exit(code)
  }
  if (stderrLine) process.stderr.write(stderrLine)
  process.stdout.write(stdoutLine, finish)
}

if (isMain) {
  // Consume the bootstrap credential before any auxiliary process can start.
  const masterToken = process.env.AGENT_STUDIO_MASTER_TOKEN
  delete process.env.AGENT_STUDIO_MASTER_TOKEN
  process.stdout.on('error', () => undefined)
  process.stderr.on('error', () => undefined)
  let shuttingDown = false
  let shutdownFn: () => Promise<void> = async () => {}
  const shutdown = async () => {
    if (shuttingDown) return
    shuttingDown = true
    const forceTimer = setTimeout(() => process.exit(0), 8500)
    forceTimer.unref()
    try {
      await shutdownFn()
    } finally {
      clearTimeout(forceTimer)
      process.exit(0)
    }
  }
  let kernel: Awaited<ReturnType<typeof bootstrapKernel>> | undefined
  try {
    kernel = await bootstrapKernel({
      masterToken,
      onShutdownRequest: () => void shutdown(),
    })
  } catch (error) {
    if (error instanceof GuardianBootError) {
      const line = `${JSON.stringify({ type: 'studio-kernel-error', code: error.code, message: error.message })}\n`
      writeLinesAndExit(1, line, `${error.message}\n`)
    } else if (String((error as Error)?.message ?? error).includes(KERNEL_LOCKED_MARKER)) {
      writeLinesAndExit(0, `${JSON.stringify({ type: KERNEL_LOCKED_MARKER })}\n`)
    } else {
      throw error
    }
  }
  if (kernel) {
    shutdownFn = kernel.shutdown
    process.stdout.write(
      `${JSON.stringify({
        type: 'studio-kernel-ready',
        url: kernel.server.url,
        token: kernel.masterToken,
        ...(kernel.restoredFromBackup ? { restored_from_backup: kernel.restoredFromBackup } : {}),
      })}\n`
    )
    process.on('SIGINT', () => void shutdown())
    process.on('SIGTERM', () => void shutdown())
    if (process.stdin instanceof Socket) {
      const onStdinEnd = () => void shutdown()
      process.stdin.on('end', onStdinEnd)
      process.stdin.on('close', onStdinEnd)
      process.stdin.resume()
    }
  }
}

export const kernelEntryDir = () => join(moduleDir)
