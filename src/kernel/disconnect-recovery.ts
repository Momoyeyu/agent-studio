import type { AgentNode } from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import type { PtyLifecycle } from './pty-lifecycle.ts'
import type { LiveNode, LiveNodeLookup } from './pty-types.ts'
import {
  createDisconnectMonitor,
  type DisconnectMonitor,
  type DisconnectRecoveryState,
} from './spawn-error-classifier.ts'

export interface DisconnectRecoveryDeps {
  db: StudioDb
  liveNodes: LiveNodeLookup
  lifecycle: Pick<PtyLifecycle, 'canAutoRestart'>
  manager: { stop(nodeId: string): Promise<void>; start(nodeId: string): Promise<void> }
}

const hasActiveUserDraft = (liveNode: LiveNode): boolean =>
  liveNode.userComposing ||
  liveNode.userTyping ||
  liveNode.userDraftChars > 0 ||
  liveNode.promptDraft.trim().length > 0

export class DisconnectRecovery {
  private readonly monitors = new Map<string, { owner: LiveNode; monitor: DisconnectMonitor }>()
  // Keyed by nodeId so stop→start incarnations share the 60s cooldown instead of resetting it.
  private readonly recoveryStates = new Map<string, DisconnectRecoveryState>()

  constructor(private readonly deps: DisconnectRecoveryDeps) {}

  wrapSetStatus(
    setStatus: (
      nodeId: string,
      status: AgentNode['status'],
      exitCode?: number | null,
      claudeWaiting?: boolean
    ) => void
  ): typeof setStatus {
    return (...args) => {
      const [nodeId, status] = args
      const previous = this.deps.liveNodes.get(nodeId)?.status
      setStatus(...args)
      if (status === 'idle' && previous !== 'idle') this.onIdle(nodeId)
    }
  }

  attach(owner: LiveNode): void {
    let recoveryState = this.recoveryStates.get(owner.nodeId)
    if (!recoveryState) {
      recoveryState = { lastRecoveringAt: null }
      this.recoveryStates.set(owner.nodeId, recoveryState)
    }
    this.monitors.set(owner.nodeId, { owner, monitor: createDisconnectMonitor({ recoveryState }) })
  }

  release(owner: LiveNode): void {
    if (this.monitors.get(owner.nodeId)?.owner === owner) this.monitors.delete(owner.nodeId)
  }

  noteOutput(nodeId: string, data: string): void {
    this.monitors.get(nodeId)?.monitor.noteOutput(data)
  }

  shouldRecoverOnIdle(nodeId: string): boolean {
    return this.monitors.get(nodeId)?.monitor.shouldRecoverOnIdle() ?? false
  }

  onIdle(nodeId: string): void {
    const liveNode = this.deps.liveNodes.get(nodeId)
    const entry = this.monitors.get(nodeId)
    if (!liveNode || liveNode.userStopped || !entry || entry.owner !== liveNode) return
    const { monitor } = entry
    if (!monitor.shouldRecoverOnIdle()) return
    const node = this.deps.db.getNode(nodeId)
    if (!node || node.session_issue) return
    if (!this.deps.lifecycle.canAutoRestart(nodeId)) return
    monitor.markRecovering()
    if (hasActiveUserDraft(liveNode)) {
      this.notifyParent(node)
      return
    }
    void this.restart(nodeId).catch(() => undefined)
  }

  private notifyParent(node: AgentNode): void {
    if (!node.parent_id) return
    const target = /^[\w.-]+$/.test(node.name) ? `@${node.name}` : node.id
    this.deps.db.insertMessage({
      task_id: node.task_id,
      from_node_id: null,
      to_node_id: node.parent_id,
      kind: 'system',
      body: `[disconnect:recoverable] ${node.name} (${node.id}) disconnected during a response. The user's draft was preserved. Once the draft is safe, run studio restart ${target} to recover.`,
    })
    this.deps.db.incrementUnread(node.parent_id, 1)
  }

  private async restart(nodeId: string): Promise<void> {
    await this.deps.manager.stop(nodeId)
    if (!this.deps.lifecycle.canAutoRestart(nodeId)) return
    const node = this.deps.db.getNode(nodeId)
    if (!node || node.session_issue) return
    this.deps.db.updateNode(nodeId, { status: 'starting' })
    if (this.deps.db.getNode(nodeId)?.status === 'stopped') return
    try {
      await this.deps.manager.start(nodeId)
    } catch (error) {
      if (this.deps.db.getNode(nodeId)?.status === 'starting') {
        this.deps.db.updateNode(nodeId, { status: 'stopped' })
      }
      throw error
    }
  }
}
