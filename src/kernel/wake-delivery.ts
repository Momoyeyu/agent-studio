import type { AgentNode, InterruptOutcome, MessageKind, SessionIssue } from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { findSessionOwnerConflict } from './db-session-guard.ts'
import type { SubmitPromptOutcome } from './interrupt-delivery.ts'
import type { SubmitPromptOptions } from './pty-input.ts'
import type { PtyLifecycle } from './pty-lifecycle.ts'
import type { LiveNode, LiveNodeLookup } from './pty-types.ts'
import {
  createDisconnectMonitor,
  type DisconnectMonitor,
  type DisconnectRecoveryState,
} from './spawn-error-classifier.ts'

const MAX_PENDING_INPUT_BYTES = 4096
const DEFAULT_WAKE_READY_TIMEOUT_MS = 25000

export interface MessageDeliveryResult {
  node_id: string
  name: string
  delivery: string
  reason?: string
  interrupt?: InterruptOutcome
}

export type WakeResult = { ok: true } | { ok: false; delivery: 'queued' | 'failed'; reason: string }

export interface WakeOptions {
  allowSessionIssue: boolean
  readyTimeoutMs?: number
  waitReady?: boolean
}

export interface WakePty {
  isLive(nodeId: string): boolean
  start(nodeId: string): Promise<void>
  submitPrompt(
    nodeId: string,
    text: string,
    options?: SubmitPromptOptions
  ): Promise<'delivered' | 'queued'>
  writeInput(nodeId: string, data: string): void
  appendNotice(node: AgentNode, text: string): void
  waitUntilReadyForRecovery(
    nodeId: string,
    timeoutMs?: number
  ): Promise<{
    ready: boolean
    incarnation: number
    reason?: 'stopped' | 'interaction' | 'user_input' | 'already_busy' | 'timeout'
  }>
}

export interface WakeDeliveryDeps {
  db: StudioDb
  pty: WakePty
  emitNodes: (taskId: string) => void
  onSessionIssue?: (nodeId: string, issue: SessionIssue, holderName?: string) => void
}

export interface DeliverMessageInput {
  target: AgentNode
  messageId: string
  payload: string
  fromNode: AgentNode | null
  kind: MessageKind
  interrupt?: boolean
  autoStart?: boolean
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const toInterruptOutcome = (
  delivery: 'delivered' | 'queued',
  outcome?: SubmitPromptOutcome
): InterruptOutcome => {
  if (delivery === 'queued') return 'queued'
  if (outcome?.action === 'steered') return 'steered'
  if (outcome?.action === 'interrupted') return 'interrupted'
  return 'already_idle'
}

const WAKE_BLOCKED_GUIDANCE: Record<string, string> = {
  spawn_fault:
    '本地服务启动失败，请检查服务后点击提示条「重试启动」，或使用节点「重启」，必要时选择「以新会话启动」',
  owner_conflict:
    '会话正被其他节点占用，请在提示条选择「解除占用并恢复」继续原会话，或选择「以新会话启动」',
  missing_transcript: '原会话转录文件已丢失，请恢复文件后点击「重试恢复」，或选择「以新会话启动」',
}

const describeWakeFailure = (reason: string): string => {
  if (reason.startsWith('session_issue:')) {
    const issue = reason.slice('session_issue:'.length)
    const guidance =
      WAKE_BLOCKED_GUIDANCE[issue] ?? '请在提示条选择「重试恢复」「以新会话启动」或「重启」'
    return `会话启动被阻断（${reason}）：${guidance}`
  }
  if (reason === 'timeout') return '等待 CLI 就绪超时'
  return `节点未就绪（${reason}）`
}

export class WakeDelivery {
  private readonly inflight = new Map<string, Promise<WakeResult>>()
  private readonly pendingInput = new Map<string, { chunks: string[]; bytes: number }>()

  constructor(private readonly deps: WakeDeliveryDeps) {}

  wake(nodeId: string, options: WakeOptions): Promise<WakeResult> {
    const { db, pty } = this.deps
    const node = db.getNode(nodeId)
    if (!node) {
      return Promise.resolve({ ok: false, delivery: 'failed', reason: `Node not found: ${nodeId}` })
    }
    const pending = this.inflight.get(nodeId)
    if (pending) return pending
    if (pty.isLive(nodeId)) {
      return Promise.resolve({ ok: true })
    }
    if (node.session_issue && !options.allowSessionIssue) {
      return Promise.resolve({
        ok: false,
        delivery: 'failed',
        reason: `session_issue:${node.session_issue}`,
      })
    }
    const run = this.wakeOnce(node, options).finally(() => {
      if (this.inflight.get(nodeId) === run) this.inflight.delete(nodeId)
    })
    this.inflight.set(nodeId, run)
    return run
  }

  async deliverMessage(input: DeliverMessageInput): Promise<MessageDeliveryResult> {
    const { target, messageId, payload, fromNode, kind, interrupt, autoStart } = input
    const { db, pty } = this.deps
    const result = (
      delivery: string,
      reason?: string,
      interruptOutcome?: InterruptOutcome
    ): MessageDeliveryResult => ({
      node_id: target.id,
      name: target.name,
      delivery,
      ...(reason ? { reason } : {}),
      ...(interruptOutcome ? { interrupt: interruptOutcome } : {}),
    })
    const waking = this.inflight.has(target.id)
    if (waking || !pty.isLive(target.id)) {
      if (!waking && autoStart === false) {
        // `studio interrupt -m` never auto-starts a stopped/sleeping node; a pending row would
        // linger undelivered in the inbox and block auto-sleep after a manual start.
        if (interrupt) {
          db.setMessageDelivery(messageId, 'failed')
          return result('failed', 'node_not_running', 'not_running')
        }
        return result('queued', 'node_not_running')
      }
      // Terminal typing and chat messages (human or agent) must never start a session_issue node
      // or clear its issue; only explicit recovery actions (startNode / restartNode / fresh session) may.
      const woke = await this.wake(target.id, { allowSessionIssue: false })
      if (!woke.ok) {
        if (woke.delivery === 'failed') db.setMessageDelivery(messageId, 'failed')
        return result(woke.delivery, woke.reason)
      }
    }
    try {
      let outcome: SubmitPromptOutcome | undefined
      const delivery = await pty.submitPrompt(target.id, payload, {
        direct: fromNode === null && kind !== 'system',
        interrupt: interrupt === true,
        onDelivered: () => {
          db.setMessageDelivery(messageId, 'delivered')
          this.deps.emitNodes(target.task_id)
        },
        onFailed: () => {
          db.setMessageDelivery(messageId, 'failed')
          this.deps.emitNodes(target.task_id)
        },
        onOutcome: (next) => {
          outcome = next
        },
      })
      // A still-busy interrupt falls back to the CLI's own queue: the PTY already has the bytes,
      // so Studio records it delivered while the RPC result honestly reports queued/still_busy.
      if (delivery === 'delivered' || outcome?.written) {
        db.setMessageDelivery(messageId, 'delivered')
      }
      const interruptOutcome = interrupt ? toInterruptOutcome(delivery, outcome) : undefined
      if (delivery === 'delivered') return result('delivered', undefined, interruptOutcome)
      return result('queued', outcome?.reason ?? 'user_typing', interruptOutcome)
    } catch (error) {
      db.setMessageDelivery(messageId, 'failed')
      return result('failed', errorMessage(error))
    }
  }

  sendTerminalInput(nodeId: string, data: string): Promise<{ ok: true }> {
    const { pty } = this.deps
    if (!this.inflight.has(nodeId) && pty.isLive(nodeId)) {
      pty.writeInput(nodeId, data)
      return Promise.resolve({ ok: true })
    }
    this.bufferInput(nodeId, data)
    const flushed = this.wake(nodeId, { allowSessionIssue: false }).then((woke) => {
      if (!woke.ok) {
        const reason = describeWakeFailure(woke.reason)
        this.dropBufferedInput(nodeId, reason)
        throw new Error(reason)
      }
      this.flushBufferedInput(nodeId)
      return { ok: true as const }
    })
    // WS callers invoke terminalInput fire-and-forget; mark handled so failed wakes never
    // trigger unhandled rejections while RPC callers still receive the rejection.
    flushed.catch(() => undefined)
    return flushed
  }

  cancel(nodeId: string): void {
    this.pendingInput.delete(nodeId)
  }

  isWaking(nodeId: string): boolean {
    return this.inflight.has(nodeId) || this.pendingInput.has(nodeId)
  }

  private async wakeOnce(node: AgentNode, options: WakeOptions): Promise<WakeResult> {
    const { db, pty } = this.deps
    db.updateNode(node.id, { status: 'starting' })
    const activated = db.getNode(node.id)
    if (!activated) return { ok: false, delivery: 'failed', reason: `Node not found: ${node.id}` }
    if (activated.status === 'stopped' && activated.session_issue === 'owner_conflict') {
      const holder = activated.session_id
        ? findSessionOwnerConflict(db, node.id, activated.session_id)
        : null
      if (node.session_issue !== 'owner_conflict') {
        this.deps.onSessionIssue?.(node.id, 'owner_conflict', holder?.name)
      }
      this.deps.emitNodes(node.task_id)
      return { ok: false, delivery: 'failed', reason: 'session_issue:owner_conflict' }
    }
    this.deps.emitNodes(node.task_id)
    try {
      await pty.start(node.id)
    } catch (error) {
      return { ok: false, delivery: 'failed', reason: errorMessage(error) }
    }
    const started = db.getNode(node.id)
    if (!pty.isLive(node.id)) {
      return {
        ok: false,
        delivery: 'failed',
        reason: started?.session_issue
          ? `session_issue:${started.session_issue}`
          : 'spawn_did_not_start',
      }
    }
    if (options.waitReady === false) return { ok: true }
    const readiness = await pty.waitUntilReadyForRecovery(
      node.id,
      options.readyTimeoutMs ?? DEFAULT_WAKE_READY_TIMEOUT_MS
    )
    if (readiness.ready) return { ok: true }
    return { ok: false, delivery: 'failed', reason: readiness.reason ?? 'timeout' }
  }

  private bufferInput(nodeId: string, data: string): void {
    if (!data) return
    const entry = this.pendingInput.get(nodeId) ?? { chunks: [], bytes: 0 }
    entry.chunks.push(data)
    entry.bytes += Buffer.byteLength(data, 'utf8')
    while (entry.bytes > MAX_PENDING_INPUT_BYTES && entry.chunks.length > 1) {
      const dropped = entry.chunks.shift()
      if (dropped !== undefined) entry.bytes -= Buffer.byteLength(dropped, 'utf8')
    }
    this.pendingInput.set(nodeId, entry)
  }

  private flushBufferedInput(nodeId: string): void {
    const entry = this.pendingInput.get(nodeId)
    if (!entry) return
    this.pendingInput.delete(nodeId)
    for (const chunk of entry.chunks) this.deps.pty.writeInput(nodeId, chunk)
  }

  private dropBufferedInput(nodeId: string, reason: string): void {
    if (!this.pendingInput.delete(nodeId)) return
    const node = this.deps.db.getNode(nodeId)
    if (node)
      this.deps.pty.appendNotice(node, `\r\n[agent-studio] 唤醒失败：${reason}，未发送本次输入\r\n`)
  }
}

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
    setStatus: (nodeId: string, status: AgentNode['status'], exitCode?: number | null) => void
  ): typeof setStatus {
    return (nodeId, status, exitCode) => {
      const previous = this.deps.liveNodes.get(nodeId)?.status
      setStatus(nodeId, status, exitCode)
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
    this.deps.db.insertMessage({
      task_id: node.task_id,
      from_node_id: null,
      to_node_id: node.parent_id,
      kind: 'system',
      body: `[disconnect:recoverable] 节点 ${node.name} (${node.id}) 响应中断连，因用户正在输入已保留现场；可执行 studio restart @${node.name} 恢复。`,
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
    await this.deps.manager.start(nodeId)
  }
}
