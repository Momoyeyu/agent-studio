import { randomUUID } from 'node:crypto'
import { formatShortSessionId } from '../shared/presets.ts'
import type {
  AgentNode,
  CommandPreset,
  HandoffNodeInput,
  HandoffNodeResult,
  NodeHandoffState,
  NodeInteractionState,
  Task,
} from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { settleHandoffLink } from './db-handoff-links.ts'
import { claimNodeSession } from './db-session-guard.ts'
import {
  buildNodeHandoffPrompt,
  captureHandoffLaunch,
  EMPTY_HANDOFF_ARTIFACTS,
  findHandoffTranscripts,
  type HandoffPlan,
  handoffWorkspace,
  planHandoff,
  recordHandoffDestination,
  writeHandoffArtifact,
} from './handoff-plan.ts'
import { clearPendingHandoff, savePendingHandoff } from './handoff-recovery.ts'
import { tryLockNodeSwitch } from './node-switch-lock.ts'
import type { PtyManager } from './pty-manager.ts'
import { readRpcErrorFields } from './rpc-error.ts'
import type { CliLaunchableProbe } from './service-cli-availability.ts'
import { closeForeignOpenSegments } from './session-conflict.ts'

const AGENT_HANDOFF_COOLDOWN_MS = 30_000

export interface HandoffHost {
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
  assertCliLaunchable?(input: CliLaunchableProbe): Promise<void>
  staticModelFields(
    presetId: string,
    model: string | null,
    startupCommand: string | null,
    presets: CommandPreset[]
  ): { detected_model: string | null; detected_model_source: 'config' | null }
  syncTaskManifest(task: Task): AgentNode[] | null
}

export class HandoffCoordinator {
  private readonly handoffs = new Map<string, NodeHandoffState>()
  private readonly cooldowns = new Map<string, number>()

  constructor(private readonly host: HandoffHost) {}

  list(): NodeHandoffState[] {
    return [...this.handoffs.values()]
  }

  dismiss(nodeId: string) {
    clearPendingHandoff(this.host.db, nodeId)
    if (this.handoffs.delete(nodeId)) {
      this.host.emit.handoffCleared?.(nodeId)
    }
  }

  forget(nodeId: string) {
    this.dismiss(nodeId)
    this.cooldowns.delete(nodeId)
  }

  private setState(state: NodeHandoffState) {
    this.handoffs.set(state.node_id, state)
    this.host.emit.handoff?.(state)
  }

  private authorize(
    input: HandoffNodeInput,
    callerId: string | null | undefined,
    handoff: boolean
  ) {
    const { host } = this
    const task = host.requireTask(input.task_id)
    host.assertTaskWritable(task.id)
    if (callerId) {
      const caller = host.requireNode(callerId)
      if (caller.task_id !== task.id) throw new Error('Node not found in scope')
    }
    const node = host.resolveNode(task.id, input.target, callerId)
    host.assertNodeInCallerScope(node.id, callerId)
    host.assertInteractionTargetAccess(callerId, node, 'switch', { allowSelf: true })
    if (callerId && node.id === callerId && !handoff) {
      throw new Error(
        'Permission denied: agents cannot switch themselves without handoff; use "studio handoff" to preserve context'
      )
    }
    if (callerId && handoff) {
      const lastHandoffAt = this.cooldowns.get(node.id)
      if (lastHandoffAt !== undefined) {
        const elapsed = Date.now() - lastHandoffAt
        if (elapsed < AGENT_HANDOFF_COOLDOWN_MS) {
          const retrySec = Math.ceil((AGENT_HANDOFF_COOLDOWN_MS - elapsed) / 1000)
          throw new Error(
            `Handoff cooldown: @${node.name} started a handoff less than 30s ago. Retry in ~${retrySec}s (prevents repeated handoffs on startup).`
          )
        }
      }
    }
    return { task, node }
  }

  private updateNodeLaunch(plan: HandoffPlan) {
    const { host } = this
    const { prevNode, nextPresetId, nextModel, nextStartupCmd, presets } = plan
    const sameSession = Boolean(plan.nextSessionId && plan.nextSessionId === plan.prevSessionId)
    const nextDetected =
      !nextModel && sameSession && prevNode.detected_model_source === 'session'
        ? {
            detected_model: prevNode.detected_model ?? null,
            detected_model_source: prevNode.detected_model_source,
          }
        : host.staticModelFields(nextPresetId, nextModel, nextStartupCmd, presets)

    if (plan.nextSessionId) {
      const claim = claimNodeSession(host.db, prevNode.id, plan.nextSessionId)
      if (!claim.ok) {
        const holder = claim.reason === 'claimed' ? claim.holder.name : '其他节点'
        host.pty.appendNotice(prevNode, `该会话正被节点 ${holder} 使用，已保留原归属`)
        throw new Error(`该会话正被节点 ${holder} 使用，已保留原归属`)
      }
    }
    host.db.updateNode(prevNode.id, {
      preset_id: nextPresetId,
      model: nextModel,
      ...nextDetected,
      mode: plan.nextMode,
      startup_command: nextStartupCmd,
      ...handoffWorkspace(plan),
      ...(plan.nextSessionId ? {} : { session_id: null }),
    })
    host.emit.nodes(plan.task.id, host.syncTaskManifest(plan.task))
  }

  private queuePrompt(
    plan: HandoffPlan,
    updatedNode: AgentNode,
    prompt: string,
    handoffFile: string | null,
    transcripts: string[],
    segmentId: string | null
  ) {
    const messageId = this.enqueue(plan.task.id, updatedNode.id, prompt, plan.prevSessionId)
    const state: NodeHandoffState = {
      id: randomUUID(),
      task_id: plan.task.id,
      node_id: updatedNode.id,
      status: 'starting',
      from_label: plan.prevLabel,
      to_label: plan.nextLabel,
      previous_session_id: plan.prevSessionId,
      segment_id: segmentId,
      handoff_file: handoffFile,
      transcript_paths: transcripts,
      prompt,
      reason: null,
      updated_at: Date.now(),
    }
    void this.deliver(state, messageId)
    return state
  }

  /** Persists the prompt as a pending system message plus its crash-recovery row. */
  private enqueue(
    taskId: string,
    nodeId: string,
    prompt: string,
    previousSessionId: string | null
  ) {
    const { db } = this.host
    const msg = db.insertMessage({
      task_id: taskId,
      from_node_id: null,
      to_node_id: nodeId,
      kind: 'system',
      body: prompt,
    })
    const pending = { node_id: nodeId, message_id: msg.id, prompt, created_at: Date.now() }
    savePendingHandoff(db, { ...pending, previous_session_id: previousSessionId })
    return msg.id
  }

  async run(input: HandoffNodeInput, callerId?: string | null): Promise<HandoffNodeResult> {
    const node = this.host.resolveNode(input.task_id, input.target, callerId)
    const release = tryLockNodeSwitch(this.host.db, node.id)
    if (!release) throw new Error(`Another session switch is running for @${node.name}`)
    try {
      return await this.switchNode(input, callerId)
    } finally {
      release()
    }
  }

  private async switchNode(
    input: HandoffNodeInput,
    callerId?: string | null
  ): Promise<HandoffNodeResult> {
    const { host } = this
    const handoff = callerId ? input.handoff !== false : input.handoff === true
    const { task, node: initialNode } = this.authorize(input, callerId, handoff)

    // Probe session capture one last time before stopping the predecessor process.
    host.pty.flushSessionCapture(initialNode.id)
    const prevNode = host.requireNode(initialNode.id)
    const plan = planHandoff(host, input, task, prevNode, handoff, callerId)
    // Refuse switching to an uninstalled CLI before stopping the healthy predecessor or starting
    // the agent handoff cooldown.
    if (plan.shouldStart && host.assertCliLaunchable) {
      await host.assertCliLaunchable({
        presetId: plan.nextPresetId,
        startupCommand: plan.nextStartupCmd,
        presets: host.db.listPresets(),
        cwd: plan.nextCwd,
        existingNode: plan.nextPresetId === prevNode.preset_id ? prevNode : undefined,
      })
    }
    host.assertTaskWritable(task.id)
    if (callerId && handoff) this.cooldowns.set(prevNode.id, Date.now())

    const transcriptPaths = findHandoffTranscripts(plan, plan.prevSessionId)
    if (plan.shouldStart || host.pty.isLive(prevNode.id)) {
      await host.pty.stop(prevNode.id)
    }
    host.assertTaskWritable(task.id)

    // Re-probe transcript paths after the predecessor exits (CLIs may flush final turns on exit).
    const finalPrevSessionId =
      host.db.getNode(prevNode.id)?.session_id?.trim() || plan.prevSessionId
    plan.prevSessionId = finalPrevSessionId
    const finalTranscripts = findHandoffTranscripts(plan, finalPrevSessionId)
    const transcripts = finalTranscripts.length > 0 ? finalTranscripts : transcriptPaths

    const rollbackLaunch = captureHandoffLaunch(prevNode, finalPrevSessionId)
    const artifacts = handoff
      ? writeHandoffArtifact(host, plan, finalPrevSessionId, transcripts)
      : EMPTY_HANDOFF_ARTIFACTS
    this.updateNodeLaunch(plan)
    const destination = recordHandoffDestination(host.db, plan, finalPrevSessionId, artifacts)

    const updatedNode = host.requireNode(prevNode.id)
    if (plan.shouldStart) {
      const prevRef = finalPrevSessionId ? formatShortSessionId(finalPrevSessionId) : '日志'
      host.pty.appendNotice(
        updatedNode,
        handoff ? `已接力至 ${plan.nextLabel}（原会话 ${prevRef}）` : `已切换至 ${plan.nextLabel}`
      )
      try {
        await host.pty.start(updatedNode.id, {
          freshScreen: true,
          excludeSessionIds: finalPrevSessionId ? [finalPrevSessionId] : undefined,
        })
      } catch (error) {
        if (destination) settleHandoffLink(host.db.db, destination.id, 'failed')
        if (rollbackLaunch.session_id) {
          claimNodeSession(host.db, prevNode.id, rollbackLaunch.session_id)
        }
        const { session_id: rolledSession, ...restRollback } = rollbackLaunch
        host.db.updateNode(prevNode.id, {
          ...restRollback,
          ...(rolledSession ? {} : { session_id: null }),
        })
        closeForeignOpenSegments(host.db.db, prevNode.id)
        host.emit.nodes(plan.task.id, host.syncTaskManifest(plan.task))
        throw error
      }
    }
    if (destination) settleHandoffLink(host.db.db, destination.id, 'switched')

    let handoffState: NodeHandoffState | null = null
    if (handoff) {
      const prompt = buildNodeHandoffPrompt(host.db, plan, updatedNode, artifacts, transcripts)
      handoffState = this.queuePrompt(
        plan,
        updatedNode,
        prompt,
        artifacts.handoffFilePath,
        transcripts,
        destination?.id ?? null
      )
    } else {
      this.dismiss(updatedNode.id)
    }

    return {
      node: host.requireNode(updatedNode.id),
      handoff_queued: handoff,
      previous_session_id: plan.prevSessionId,
      transcript_paths: transcripts,
      handoff_file: artifacts.handoffFilePath,
      handoff_state: handoffState,
    }
  }

  async retry(taskId: string, target: string): Promise<NodeHandoffState> {
    const { host } = this
    const task = host.requireTask(taskId)
    host.assertTaskWritable(task.id)
    const node = host.resolveNode(task.id, target)
    const existing = this.handoffs.get(node.id)
    if (!existing) throw new Error('当前节点没有可重试的接力记录')
    if (!host.pty.isLive(node.id)) await host.pty.start(node.id)
    const messageId = this.enqueue(task.id, node.id, existing.prompt, existing.previous_session_id)
    const nextState: NodeHandoffState = {
      ...existing,
      id: randomUUID(),
      status: 'starting',
      reason: null,
      updated_at: Date.now(),
    }
    void this.deliver(nextState, messageId)
    return nextState
  }

  private async deliver(state: NodeHandoffState, messageId: string) {
    const { host } = this
    this.setState(state)
    const updateIfCurrent = (patch: Partial<NodeHandoffState>) => {
      const current = this.handoffs.get(state.node_id)
      if (!current || current.id !== state.id) return
      this.setState({ ...current, ...patch, updated_at: Date.now() })
    }
    const settle = (status: 'delivered' | 'failed', error?: unknown) => {
      if (status === 'delivered' || readRpcErrorFields(error).code === 'pasted_before_blocker') {
        clearPendingHandoff(host.db, state.node_id, messageId)
      }
      try {
        host.db.setMessageDelivery(messageId, status)
        host.emit.nodes(state.task_id)
      } catch {
        // Ignore teardown DB errors.
      }
      if (status === 'delivered') {
        updateIfCurrent({ status: 'delivered', reason: null })
        return
      }
      const rawMessage = error instanceof Error ? error.message : error
      const message = typeof rawMessage === 'string' ? rawMessage : '接力提示发送失败'
      updateIfCurrent({ status: 'failed', reason: message })
    }

    try {
      const delivery = await host.pty.submitPrompt(state.node_id, state.prompt, {
        readyTimeoutMs: 60000,
        strictReady: true,
        settleMs: 1000,
        verifySubmit: true,
        onBlockerChange: (reason) => {
          if (reason) {
            updateIfCurrent({ status: 'waiting_user', reason })
            return
          }
          const current = this.handoffs.get(state.node_id)
          if (current?.id === state.id && current.status === 'waiting_user') {
            updateIfCurrent({ status: 'starting', reason: null })
          }
        },
        onSending: () => updateIfCurrent({ status: 'sending', reason: null }),
        onDelivered: () => settle('delivered'),
        onFailed: (error) => settle('failed', error),
      })
      if (delivery === 'delivered') settle('delivered')
    } catch (error) {
      settle('failed', error)
    }
  }
}
