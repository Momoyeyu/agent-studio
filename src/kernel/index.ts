import { randomBytes } from 'node:crypto'
import { Socket } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { StudioEvent } from '../shared/types.ts'
import { DaemonController, isDaemonMode } from './daemon-state.ts'
import { StudioDb } from './db.ts'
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
  recovery: RecoveryManager
  daemon: DaemonController
  server: ControlServerHandle
  releaseLock: () => void
}): (() => Promise<void>) => {
  let shutdownPromise: Promise<void> | null = null
  return () => {
    shutdownPromise ??= (async () => {
      input.daemon.close()
      input.recovery.stop()
      try {
        const entries = input.pty.captureShutdownRecoverySnapshot()
        input.db.replaceRecoveryEntries(entries, { preserveUnresolvedFailed: true })
      } catch {
        // Best-effort recovery snapshot before graceful teardown.
      }
      await input.pty.stopAll({ graceful: true })
      await input.server.close()
      input.db.close()
      input.releaseLock()
    })()
    return shutdownPromise
  }
}

export const bootstrapKernel = async (
  options: {
    dbPath?: string
    masterToken?: string
    autoRestore?: boolean
    daemonMode?: boolean
    recoveryOptions?: RecoveryManagerOptions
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
  let serverUrl = ''
  let service!: StudioService
  const pty = new PtyManager(
    db,
    {
      onTerminal: (nodeId, data, endOffset) =>
        bus.broadcast({ type: 'terminal', node_id: nodeId, data, end_offset: endOffset }),
      onNodesChanged: bus.events.nodes,
      onInteractionChange: (nodeId, detected) => service.handleInteractionChange(nodeId, detected),
    },
    async (node) => ({
      ...mergeEnvPath({}, [shimDir, await userPathPromise]),
      AGENT_STUDIO_URL: serverUrl,
      AGENT_STUDIO_TOKEN: db.getNodeAuthToken(node.id) ?? '',
      AGENT_STUDIO_NODE_ID: node.id,
      AGENT_STUDIO_TASK_ID: node.task_id,
      AGENT_STUDIO_PARENT_ID: node.parent_id ?? '',
      AGENT_STUDIO_ROLE: node.role,
      AGENT_STUDIO_NAME: node.name,
      AGENT_STUDIO_HOME: studioHome(),
    })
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
      void recovery.start({ auto: true })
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
    shutdown: createShutdown({ db, pty, recovery, daemon, server, releaseLock }),
  }
}

const isMain = (() => {
  const entry = process.argv[1] ? resolve(process.argv[1]) : ''
  return entry === fileURLToPath(import.meta.url)
})()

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
