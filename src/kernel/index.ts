import { randomBytes } from 'node:crypto'
import { Socket } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AgentNode, StudioEvent } from '../shared/types.ts'
import { StudioDb } from './db.ts'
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
import { startControlServer } from './server.ts'
import { StudioService } from './service.ts'
import { syncAgentStudioRuntime } from './skill.ts'

const moduleDir = dirname(fileURLToPath(import.meta.url))

export const bootstrapKernel = async (
  options: {
    dbPath?: string
    masterToken?: string
    autoRestore?: boolean
    recoveryOptions?: RecoveryManagerOptions
    onShutdownRequest?: () => void
  } = {}
) => {
  const dbPath = options.dbPath ?? defaultDbPath()
  const masterToken =
    options.masterToken ?? process.env.AGENT_STUDIO_MASTER_TOKEN ?? randomBytes(32).toString('hex')

  const userPath = await discoverUserPath()
  const cliEntryPath = resolveCliEntry()
  const shimDir = cliBinDir()
  const db = new StudioDb(dbPath, { resetActiveStatuses: true })
  const syncRuntime = () => {
    try {
      syncAgentStudioRuntime({ presets: db.listPresets(), cliEntryPath })
    } catch {
      // Never let Skill/CLI shim sync failures block kernel startup or preset updates.
    }
  }
  syncRuntime()

  let hasClients = () => false
  let broadcast: (event: StudioEvent) => void = () => {}
  const emitNodes = (taskId: string, nodes?: AgentNode[] | null) => {
    if (!hasClients()) return
    broadcast({ type: 'nodes', task_id: taskId, nodes: nodes ?? db.listNodes(taskId) })
  }

  let service!: StudioService
  const pty = new PtyManager(
    db,
    {
      onTerminal: (nodeId, data, endOffset) =>
        broadcast({ type: 'terminal', node_id: nodeId, data, end_offset: endOffset }),
      onNodesChanged: emitNodes,
      onInteractionChange: (nodeId, detected) => service.handleInteractionChange(nodeId, detected),
    },
    (node) => ({
      ...mergeEnvPath({}, [shimDir, userPath]),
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
    (status) => broadcast({ type: 'recovery', status }),
    options.recoveryOptions
  )

  let serverUrl = ''
  service = new StudioService(
    db,
    pty,
    {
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
    },
    recovery
  )

  const server = await startControlServer({
    service,
    masterToken,
    onShutdown: () => options.onShutdownRequest?.(),
  })
  serverUrl = server.url
  broadcast = server.broadcast
  hasClients = () => server.hasClients?.() ?? false

  if (options.autoRestore !== false && process.env.AGENT_STUDIO_NO_RESTORE !== '1') {
    setImmediate(() => {
      void recovery.start({ auto: true })
    })
  }

  let shutdownPromise: Promise<void> | null = null
  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise
    shutdownPromise = (async () => {
      recovery.stop()
      try {
        const entries = pty.captureShutdownRecoverySnapshot()
        db.replaceRecoveryEntries(entries, { preserveUnresolvedFailed: true })
      } catch {
        // Best-effort recovery snapshot before graceful teardown.
      }
      await pty.stopAll({ graceful: true })
      await server.close()
      db.close()
    })()
    return shutdownPromise
  }

  return {
    db,
    pty,
    service,
    recovery,
    server,
    masterToken,
    binDir: cliBinDir(),
    shutdown,
  }
}

const isMain = (() => {
  const entry = process.argv[1] ? resolve(process.argv[1]) : ''
  return entry === fileURLToPath(import.meta.url)
})()

if (isMain) {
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
  const kernel = await bootstrapKernel({ onShutdownRequest: () => void shutdown() })
  shutdownFn = kernel.shutdown
  process.stdout.write(
    `${JSON.stringify({
      type: 'studio-kernel-ready',
      url: kernel.server.url,
      token: kernel.masterToken,
    })}\n`
  )
  process.on('SIGINT', () => void shutdown())
  process.on('SIGTERM', () => void shutdown())
  if (process.stdin instanceof Socket) {
    process.stdin.on('end', () => void shutdown())
    process.stdin.on('close', () => void shutdown())
    process.stdin.resume()
  }
}

export const kernelEntryDir = () => join(moduleDir)
