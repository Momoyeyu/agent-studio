import { randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { Socket } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AgentNode, StudioEvent } from '../shared/types.ts'
import { disposeInspectionServices } from './chat-diff-rpc.ts'
import { DaemonController, isDaemonMode } from './daemon-state.ts'
import { StudioDb } from './db.ts'
import { createInitialViewportGate } from './initial-viewport.ts'
import { acquireKernelLock, KERNEL_LOCKED_MARKER } from './kernel-lock.ts'
import {
  cliBinDir,
  defaultDbPath,
  discoverUserPath,
  mergeEnvPath,
  resolveCliEntry,
  studioHome,
} from './paths.ts'
import { PtyManager } from './pty-manager.ts'
import { RecoveryManager, type RecoveryManagerOptions } from './recovery.ts'
import { type ControlServerHandle, startControlServer } from './server.ts'
import { StudioService } from './service.ts'
import { syncAgentStudioRuntime } from './skill.ts'

const moduleDir = dirname(fileURLToPath(import.meta.url))

type ServiceEvents = ConstructorParameters<typeof StudioService>[2]

const createEventBroadcaster = (db: StudioDb, syncRuntime: () => void) => {
  let hasClients = () => false
  let send: (event: StudioEvent) => void = () => {}
  const broadcast = (event: StudioEvent) => send(event)
  const emitNodes: ServiceEvents['nodes'] = (taskId, nodes) => {
    if (hasClients())
      broadcast({ type: 'nodes', task_id: taskId, nodes: nodes ?? db.listNodes(taskId) })
  }
  const events: ServiceEvents = {
    projects: () => {
      if (hasClients()) broadcast({ type: 'projects', projects: db.listProjects() })
    },
    tasks: (projectId) => {
      if (hasClients()) {
        broadcast({ type: 'tasks', project_id: projectId, tasks: db.listTasks(projectId) })
      }
    },
    nodes: emitNodes,
    presets: () => {
      syncRuntime()
      if (hasClients()) broadcast({ type: 'presets', presets: db.listPresets() })
    },
    handoff: (handoff) => broadcast({ type: 'handoff', handoff }),
    handoffCleared: (nodeId) => broadcast({ type: 'handoff_cleared', node_id: nodeId }),
    interaction: (interaction) => broadcast({ type: 'interaction', interaction }),
    interactionCleared: (nodeId, taskId) =>
      broadcast({ type: 'interaction_cleared', node_id: nodeId, task_id: taskId }),
    recovery: (status) => broadcast({ type: 'recovery', status }),
    daemon: (status) => broadcast({ type: 'daemon', status }),
  }
  return {
    events,
    broadcast,
    hasClients: () => hasClients(),
    bind: (server: ControlServerHandle) => {
      send = server.broadcast
      hasClients = () => server.hasClients?.() ?? false
    },
  }
}

const createShutdown = (input: {
  db: StudioDb
  pty: PtyManager
  service: StudioService
  recovery: RecoveryManager
  daemon: DaemonController
  server: ControlServerHandle
  releaseLock: () => void
}): (() => Promise<void>) => {
  let shutdownPromise: Promise<void> | null = null
  return () => {
    shutdownPromise ??= (async () => {
      // Flip the shutdown guard and capture the recovery snapshot in the same synchronous turn
      // so no PTY onExit can slip between the snapshot and stopAll and be misrecorded as a crash.
      input.pty.lifecycle.beginShutdown()
      let snapshot: ReturnType<PtyManager['captureShutdownRecoverySnapshot']> = []
      try {
        // Pre-stop snapshot covers the 8.5s SIGKILL fallback if graceful teardown stalls.
        snapshot = input.pty.captureShutdownRecoverySnapshot()
        input.db.replaceRecoveryEntries(snapshot, { preserveUnresolvedFailed: true })
      } catch {
        // Best-effort recovery snapshot before graceful teardown.
      }
      input.daemon.close()
      input.recovery.stop()
      disposeInspectionServices(input.service)
      // Stop accepting new RPC/WS connections before tearing down PTYs.
      const closingServer = input.server.close()
      await input.pty.stopAll({ graceful: true, permanent: true })
      // Graceful stop flushes late /clear or newly captured transcripts; persist the final IDs.
      for (const entry of snapshot) {
        const finalSessionId = input.db.getNode(entry.node_id)?.session_id ?? null
        if (finalSessionId !== entry.session_id) {
          input.db.updateRecoveryEntry(entry.node_id, { session_id: finalSessionId })
        }
      }
      await closingServer
      input.pty.lifecycle.markClosed()
      input.db.close()
      input.releaseLock()
    })()
    return shutdownPromise
  }
}

const createNodeEnvProvider = (
  db: StudioDb,
  shimDir: string,
  userPathPromise: Promise<string>,
  getServerUrl: () => string
) => {
  return async (node: AgentNode) => ({
    ...mergeEnvPath({}, [shimDir, await userPathPromise]),
    AGENT_STUDIO_URL: getServerUrl(),
    AGENT_STUDIO_TOKEN: db.getNodeAuthToken(node.id) ?? '',
    AGENT_STUDIO_NODE_ID: node.id,
    AGENT_STUDIO_TASK_ID: node.task_id,
    AGENT_STUDIO_PARENT_ID: node.parent_id ?? '',
    AGENT_STUDIO_ROLE: node.role,
    AGENT_STUDIO_NAME: node.name,
    AGENT_STUDIO_HOME: studioHome(),
    AGENT_STUDIO_BRANCH: node.worktree_branch ?? '',
  })
}

export const bootstrapKernel = async (
  options: {
    dbPath?: string
    masterToken?: string
    autoRestore?: boolean
    daemonMode?: boolean
    recoveryOptions?: RecoveryManagerOptions
    initialViewportWaitMs?: number
    onDetachStdin?: () => void
    onShutdownRequest?: () => void
  } = {}
) => {
  const dbPath = options.dbPath ?? defaultDbPath()
  const masterToken =
    options.masterToken ?? process.env.AGENT_STUDIO_MASTER_TOKEN ?? randomBytes(32).toString('hex')

  // Login-shell PATH discovery takes hundreds of ms; overlap it with startup and only
  // await it when the first PTY actually needs its environment.
  const userPathPromise = discoverUserPath().catch(() => '')
  const cliEntryPath = resolveCliEntry()
  const shimDir = cliBinDir()
  const releaseLock = acquireKernelLock(dbPath)
  process.once('exit', releaseLock)
  let db: StudioDb
  try {
    db = new StudioDb(dbPath, { resetActiveStatuses: true })
  } catch (error) {
    process.off('exit', releaseLock)
    releaseLock()
    throw error
  }
  const syncRuntime = () => {
    try {
      syncAgentStudioRuntime({ presets: db.listPresets(), cliEntryPath })
    } catch {
      // Never let Skill/CLI shim sync failures block kernel startup or preset updates.
    }
  }
  syncRuntime()

  const bus = createEventBroadcaster(db, syncRuntime)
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
      onInteractionChange: (nodeId, detected) => service.handleInteractionChange(nodeId, detected),
      onDraftRestored: (nodeId, taskId, chars) =>
        bus.broadcast({ type: 'draft_restored', node_id: nodeId, task_id: taskId, chars }),
      onTerminalResize: () => initialViewport.notifyResize(),
    },
    createNodeEnvProvider(db, shimDir, userPathPromise, () => serverUrl)
  )
  const recovery = new RecoveryManager(
    db,
    pty,
    (status) => bus.broadcast({ type: 'recovery', status }),
    options.recoveryOptions
  )
  service = new StudioService(db, pty, bus.events, recovery)
  const daemon = new DaemonController({
    db,
    pty,
    recovery,
    dbPath,
    broadcast: (status) => bus.events.daemon?.(status),
    onNodesChanged: (taskId) => bus.events.nodes(taskId),
    onDetach: options.onDetachStdin,
    requestShutdown: () => options.onShutdownRequest?.(),
  })
  service.daemonStatus = () => daemon.status()

  const server = await startControlServer({
    service,
    masterToken,
    daemon,
    onShutdown: () => options.onShutdownRequest?.(),
  })
  serverUrl = server.url
  bus.bind(server)
  if (options.daemonMode) {
    daemon.register(server.url, masterToken)
  }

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
    service,
    recovery,
    daemon,
    server,
    masterToken,
    binDir: shimDir,
    shutdown: createShutdown({ db, pty, service, recovery, daemon, server, releaseLock }),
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

if (isMain) {
  const daemonMode = isDaemonMode()
  let shuttingDown = false
  let shutdownFn: () => Promise<void> = async () => {}
  let detachStdin: (() => void) | undefined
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
  let kernel: Awaited<ReturnType<typeof bootstrapKernel>>
  try {
    kernel = await bootstrapKernel({
      daemonMode,
      onDetachStdin: () => detachStdin?.(),
      onShutdownRequest: () => void shutdown(),
    })
  } catch (error) {
    if (String((error as Error)?.message ?? error).includes(KERNEL_LOCKED_MARKER)) {
      process.stdout.write(`${JSON.stringify({ type: KERNEL_LOCKED_MARKER })}\n`)
      process.exit(0)
    }
    throw error
  }
  shutdownFn = kernel.shutdown
  if (daemonMode) {
    // Parent Electron may exit while the daemon stays resident; never crash on EPIPE.
    process.stdout.on('error', () => undefined)
    process.stderr.on('error', () => undefined)
  }
  process.stdout.write(
    `${JSON.stringify({
      type: 'studio-kernel-ready',
      url: kernel.server.url,
      ...(daemonMode ? {} : { token: kernel.masterToken }),
    })}\n`
  )
  process.on('SIGINT', () => void shutdown())
  process.on('SIGTERM', () => void shutdown())
  if (process.stdin instanceof Socket) {
    const onStdinEnd = () => void shutdown()
    detachStdin = () => {
      process.stdin.off('end', onStdinEnd)
      process.stdin.off('close', onStdinEnd)
      process.stdin.pause()
    }
    process.stdin.on('end', onStdinEnd)
    process.stdin.on('close', onStdinEnd)
    process.stdin.resume()
  }
}

export const kernelEntryDir = () => join(moduleDir)
