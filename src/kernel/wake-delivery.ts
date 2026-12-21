import type {
  AgentNode,
  InterruptOutcome,
  MessageDeliveryResult,
  MessageKind,
  SessionIssue,
} from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { findSessionOwnerConflict } from './db-session-guard.ts'
import type { SubmitPromptOutcome } from './interrupt-delivery.ts'
import type { SubmitPromptOptions } from './pty-input.ts'
import { readRpcErrorFields } from './rpc-error.ts'

const MAX_PENDING_INPUT_BYTES = 4096
const DEFAULT_WAKE_READY_TIMEOUT_MS = 25000

export type WakeResult =
  | { ok: true }
  | {
      ok: false
      delivery: 'queued' | 'failed'
      reason: string
      code?: string
      install_hint?: string
    }

export interface WakeOptions {
  allowSessionIssue: boolean
  readyTimeoutMs?: number
  waitReady?: boolean
}

export interface WakePty {
  readonly liveNodes: ReadonlyMap<string, { incarnation: number; status: AgentNode['status'] }>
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

interface WakeAttempt {
  started: Promise<WakeResult>
  ready?: Promise<WakeResult>
}

interface InputBatch {
  chunks: string[]
  bytes: number
  flushed: Promise<{ ok: true }>
}

export class WakeDelivery {
  private readonly inflight = new Map<string, WakeAttempt>()
  private readonly pendingInput = new Map<string, InputBatch>()

  constructor(private readonly deps: WakeDeliveryDeps) {}

  async wake(nodeId: string, options: WakeOptions): Promise<WakeResult> {
    const { db, pty } = this.deps
    const node = db.getNode(nodeId)
    if (!node) return { ok: false, delivery: 'failed', reason: `Node not found: ${nodeId}` }
    if (node.session_issue && !options.allowSessionIssue) {
      return { ok: false, delivery: 'failed', reason: `session_issue:${node.session_issue}` }
    }
    let attempt = this.inflight.get(nodeId)
    if (!attempt) {
      const live = pty.isLive(nodeId)
      if (live && pty.liveNodes.get(nodeId)?.status !== 'starting') return { ok: true }
      attempt = { started: live ? Promise.resolve({ ok: true }) : this.start(node) }
      this.inflight.set(nodeId, attempt)
    }
    let run = attempt.started
    if (options.waitReady !== false) {
      attempt.ready ??= this.waitForReady(nodeId, attempt, options.readyTimeoutMs)
      run = attempt.ready
    }
    try {
      return await run
    } catch (error) {
      return { ok: false, delivery: 'failed', reason: errorMessage(error) }
    } finally {
      if (this.inflight.get(nodeId) === attempt && (attempt.ready ?? attempt.started) === run) {
        this.inflight.delete(nodeId)
      }
    }
  }

  private async waitForReady(
    nodeId: string,
    attempt: WakeAttempt,
    timeoutMs = DEFAULT_WAKE_READY_TIMEOUT_MS
  ): Promise<WakeResult> {
    const started = await attempt.started
    if (!started.ok) return started
    const { pty } = this.deps
    const owner = pty.liveNodes.get(nodeId)
    if (!owner || this.inflight.get(nodeId) !== attempt) {
      return { ok: false, delivery: 'failed', reason: 'stopped' }
    }
    const readiness = await pty.waitUntilReadyForRecovery(nodeId, timeoutMs)
    if (
      this.inflight.get(nodeId) !== attempt ||
      !pty.isLive(nodeId) ||
      pty.liveNodes.get(nodeId) !== owner ||
      owner.incarnation !== readiness.incarnation
    ) {
      return { ok: false, delivery: 'failed', reason: 'stopped' }
    }
    if (readiness.ready) return { ok: true }
    return { ok: false, delivery: 'failed', reason: readiness.reason ?? 'timeout' }
  }

  async deliverMessage(input: DeliverMessageInput): Promise<MessageDeliveryResult> {
    const { target, messageId, payload, fromNode, kind, interrupt, autoStart } = input
    const { db, pty } = this.deps
    const result = (
      delivery: MessageDeliveryResult['delivery'],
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
    const live = pty.isLive(target.id)
    if (waking || !live || pty.liveNodes.get(target.id)?.status === 'starting') {
      if (!waking && !live && autoStart === false) {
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
      if (outcome?.reason === 'pasted_before_blocker') {
        db.setMessageDelivery(messageId, 'failed')
        return result('failed', outcome.reason, interrupt ? 'blocked' : undefined)
      }
      // A still-busy interrupt falls back to the CLI's own queue: the PTY already has the bytes,
      // so Studio records it delivered while the RPC result honestly reports queued/still_busy.
      if (delivery === 'delivered' || (outcome?.written && outcome.reason === 'still_busy')) {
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
    let batch = this.pendingInput.get(nodeId)
    if (!batch && !this.inflight.has(nodeId) && pty.isLive(nodeId)) {
      pty.writeInput(nodeId, data)
      return Promise.resolve({ ok: true })
    }
    if (!batch) {
      const next: InputBatch = {
        chunks: [],
        bytes: 0,
        flushed: this.wake(nodeId, { allowSessionIssue: false }).then((woke) =>
          this.flushBufferedInput(nodeId, next, woke)
        ),
      }
      next.flushed.catch(() => undefined)
      batch = next
      this.pendingInput.set(nodeId, batch)
    }
    batch.bytes += Buffer.byteLength(data, 'utf8')
    if (data && batch.bytes <= MAX_PENDING_INPUT_BYTES) batch.chunks.push(data)
    return batch.flushed
  }

  private flushBufferedInput(nodeId: string, batch: InputBatch, woke: WakeResult): { ok: true } {
    if (this.pendingInput.get(nodeId) !== batch) {
      throw new Error('节点已重新启动，未发送本次输入')
    }
    this.pendingInput.delete(nodeId)
    if (!woke.ok || batch.bytes > MAX_PENDING_INPUT_BYTES) {
      const reason = woke.ok
        ? `唤醒期间输入超过 ${MAX_PENDING_INPUT_BYTES} 字节`
        : describeWakeFailure(woke.reason)
      const node = this.deps.db.getNode(nodeId)
      if (node) {
        this.deps.pty.appendNotice(
          node,
          `\r\n[agent-studio] 唤醒失败：${reason}，未发送本次输入\r\n`
        )
      }
      throw new Error(reason)
    }
    for (const chunk of batch.chunks) this.deps.pty.writeInput(nodeId, chunk)
    return { ok: true }
  }

  cancel(nodeId: string): void {
    this.pendingInput.delete(nodeId)
    this.inflight.delete(nodeId)
  }

  isWaking(nodeId: string): boolean {
    return this.inflight.has(nodeId) || this.pendingInput.has(nodeId)
  }

  private async start(node: AgentNode): Promise<WakeResult> {
    const { db, pty } = this.deps
    const previousStatus = node.status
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
      // Pre-spawn rejections (e.g. cli_not_installed) leave no live process; don't strand `starting`.
      if (!pty.isLive(node.id) && db.getNode(node.id)?.status === 'starting') {
        db.updateNode(node.id, { status: previousStatus })
        this.deps.emitNodes(node.task_id)
      }
      return {
        ok: false,
        delivery: 'failed',
        reason: errorMessage(error),
        ...readRpcErrorFields(error),
      }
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
    return { ok: true }
  }
}

export { DisconnectRecovery, type DisconnectRecoveryDeps } from './disconnect-recovery.ts'
