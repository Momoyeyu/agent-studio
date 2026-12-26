import type {
  AgentNode,
  CommandPreset,
  MessageDeliveryResult,
  NativeLaunchOptions,
  NodeHandoffState,
  NodeInteractionState,
  SendMessageInput,
  Task,
} from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import type { PtyManager } from './pty-manager.ts'
import type { CliLaunchableProbe } from './service-cli-availability.ts'

/** Internal kernel operations shared by node coordinators. Each takes only the subset it needs. */
export interface NodeServiceHost {
  readonly db: StudioDb
  readonly pty: PtyManager
  readonly emit: {
    nodes: (taskId: string, nodes?: AgentNode[] | null) => void
    handoff?: (state: NodeHandoffState) => void
    handoffCleared?: (nodeId: string) => void
  }
  requireTask(id: string): Task
  assertTaskWritable(id: string): void
  requireNode(id: string): AgentNode
  getInteraction?(id: string): NodeInteractionState | null
  resolveNode(taskId: string, target: string, callerId?: string | null): AgentNode
  assertNodeInCallerScope(nodeId: string, callerId?: string | null): AgentNode
  assertInteractionTargetAccess(
    callerId: string | null | undefined,
    target: AgentNode,
    action: 'send keys to' | 'escalate' | 'switch' | 'start' | 'restart',
    options?: { allowSelf?: boolean }
  ): void
  resolvePresetId(
    presets: CommandPreset[],
    presetRef: string | null | undefined,
    startupCommand: string | null
  ): string
  assertCliLaunchable(input: CliLaunchableProbe): Promise<void>
  staticModelFields(
    presetId: string,
    model: string | null,
    startupCommand: string | null,
    presets: CommandPreset[],
    launch?: NativeLaunchOptions
  ): { detected_model: string | null; detected_model_source: 'config' | null }
  resolveTargets(taskId: string, target: string, callerId?: string | null): AgentNode[]
  send(input: SendMessageInput, options?: { autoStart?: boolean }): Promise<MessageDeliveryResult[]>
  syncTaskManifest(task: Task): AgentNode[] | null
}
