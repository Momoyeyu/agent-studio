import { existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { AgentNode, ResolvedLaunch } from '../shared/types.ts'
import type { CliAvailability } from './cli-availability.ts'
import type { IncarnationGuard, PtyLifecycle } from './pty-lifecycle.ts'
import { buildSpawnEnv } from './pty-process.ts'
import type { LiveNode } from './pty-types.ts'
import { prepareSessionLaunch, type SessionLaunchDeps } from './session-launch.ts'

// Runs before the spawn try/catch so a missing CLI never marks the node `exited` (-1) (which would
// re-queue it for recovery on every boot) nor touches `session_issue` / `spawn_fault`.
export const assertCliInstalledForStart = async (
  lifecycle: PtyLifecycle,
  cliAvailability: CliAvailability | undefined,
  node: AgentNode,
  launch: ResolvedLaunch,
  guard: IncarnationGuard
): Promise<void> => {
  if (!cliAvailability) return
  try {
    await cliAvailability.assertNodeCliInstalled({
      launch,
      startupCommand: node.startup_command,
      presets: [],
      cwd: node.cwd,
      label: node.preset_id,
    })
  } catch (error) {
    lifecycle.clear(node.id, guard.incarnation)
    throw error
  }
}

export interface PreSpawnDeps extends SessionLaunchDeps {
  getEnvForNode: (node: AgentNode) => Record<string, string> | Promise<Record<string, string>>
  logPathFor: (node: AgentNode) => string
  clearGuard: () => void
}

export const preparePreSpawn = async (
  deps: PreSpawnDeps,
  node: AgentNode,
  launch: ResolvedLaunch,
  guard: IncarnationGuard,
  options?: { excludeSessionIds?: string[] }
) => {
  if (!existsSync(node.cwd)) throw new Error(`工作目录不存在：${node.cwd}`)
  const logPath = deps.logPathFor(node)
  mkdirSync(dirname(logPath), { recursive: true })
  const liveRef: { current: LiveNode | null } = { current: null }
  const prepared = prepareSessionLaunch(deps, node, launch, liveRef, guard, options)
  const abortPreSpawn = () => {
    prepared.abort()
    deps.clearGuard()
  }
  let env: Record<string, string>
  try {
    env = await buildSpawnEnv(await deps.getEnvForNode(node), launch.env)
  } catch (error) {
    abortPreSpawn()
    throw error
  }
  if (!guard.isCurrent()) {
    abortPreSpawn()
    return null
  }
  return { logPath, liveRef, prepared, abortPreSpawn, env }
}
