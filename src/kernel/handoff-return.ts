import type { HandoffReturnInput, HandoffReturnResult } from '../shared/session-history.ts'
import type { AgentNode, ChatSessionSegment, Task } from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { hasNodeDraft } from './db-drafts.ts'
import { markHandoffReturned, markHandoffReturnFailed } from './db-handoff-links.ts'
import { discardReturnSegment, openReturnSegment } from './db-handoff-segments.ts'
import { claimNodeSession } from './db-session-guard.ts'
import { notifySessionSegmentTransition } from './db-session-segments.ts'
import { captureHandoffLaunch } from './handoff-plan.ts'
import { clearPendingHandoff, getPendingHandoff } from './handoff-recovery.ts'
import {
  environmentBlock,
  evaluateReturnRecord,
  type HandoffReturnHost,
  handoffReturnError,
  isSessionContested,
  type ReturnPlan,
} from './handoff-return-gates.ts'
import { tryLockNodeSwitch } from './node-switch-lock.ts'
import { readRpcErrorFields } from './rpc-error.ts'

export {
  getHandoffReturnEligibility,
  type HandoffReturnHost,
  handoffReturnError,
} from './handoff-return-gates.ts'

export const RETURN_SURVIVAL_GRACE_MS = 1500

interface AppliedReturn {
  nodeId: string
  linkSegmentId: string
  destination: ChatSessionSegment
  segment: ChatSessionSegment
  previous: ChatSessionSegment
  successor: ReturnType<typeof captureHandoffLaunch>
  successorRuntime: Pick<
    AgentNode,
    'status' | 'exit_code' | 'session_issue' | 'session_issue_detail'
  >
}

const cancelQueuedHandoffPrompt = (db: StudioDb, nodeId: string): void => {
  const pending = getPendingHandoff(db, nodeId)
  if (!pending) return
  db.prepare("UPDATE messages SET delivery = 'failed' WHERE id = ? AND delivery = 'pending'").run(
    pending.message_id
  )
  clearPendingHandoff(db, nodeId)
}

export const applyHandoffReturn = (
  db: StudioDb,
  nodeId: string,
  segmentId: string,
  now = Date.now()
): AppliedReturn =>
  db.transaction(() => {
    const node = db.getNode(nodeId)
    if (!node) throw handoffReturnError('not_latest')
    const evaluation = evaluateReturnRecord(db, nodeId, segmentId)
    if (!evaluation.ok) throw handoffReturnError(evaluation.reason)
    const { plan } = evaluation
    if (isSessionContested(db, nodeId, plan.sessionId)) throw handoffReturnError('session_claimed')
    if (hasNodeDraft(db.db, nodeId)) throw handoffReturnError('draft_pending')
    const successor = captureHandoffLaunch(node, node.session_id)
    const successorRuntime = {
      status: node.status,
      exit_code: node.exit_code,
      session_issue: node.session_issue ?? null,
      session_issue_detail: node.session_issue_detail ?? null,
    }
    const { source } = plan
    db.updateNode(nodeId, {
      preset_id: source.preset_id,
      model: source.model,
      mode: source.mode,
      startup_command: null,
      cwd: source.cwd,
      detected_model: source.detected_model,
      detected_model_source: source.detected_model_source,
      worktree_managed: source.worktree_managed,
      worktree_branch: source.worktree_branch,
      worktree_base: source.worktree_base,
      worktree_repo_root: source.worktree_repo_root,
      effort: source.effort,
      swarm: source.swarm,
    })
    const opened = openReturnSegment(
      db.db,
      nodeId,
      { destinationId: segmentId, sessionId: plan.sessionId, fromPresetId: node.preset_id },
      now
    )
    const claim = claimNodeSession(db, nodeId, plan.sessionId)
    if (!claim.ok) throw handoffReturnError('session_claimed')
    if (!markHandoffReturned(db.db, segmentId, opened.segment.id, now)) {
      throw handoffReturnError('already_returned')
    }
    cancelQueuedHandoffPrompt(db, nodeId)
    return {
      nodeId,
      linkSegmentId: segmentId,
      destination: opened.destination,
      segment: opened.segment,
      previous: plan.previous,
      successor,
      successorRuntime,
    }
  })

export const revertHandoffReturn = (
  db: StudioDb,
  applied: AppliedReturn,
  error: string,
  now = Date.now()
): ChatSessionSegment | null => {
  try {
    return db.transaction(() => {
      const destination = discardReturnSegment(db.db, applied.nodeId, {
        returnSegmentId: applied.segment.id,
        destinationId: applied.destination.id,
      })
      const { session_id: sessionId, ...launch } = applied.successor
      db.updateNode(applied.nodeId, { ...launch, ...(sessionId ? {} : { session_id: null }) })
      if (sessionId && !claimNodeSession(db, applied.nodeId, sessionId).ok) {
        throw new Error('The later session is now owned by another Agent')
      }
      db.updateNode(applied.nodeId, applied.successorRuntime)
      markHandoffReturnFailed(db.db, applied.linkSegmentId, error, now)
      return destination
    })
  } catch {
    return null
  }
}

const startQuietly = async (host: HandoffReturnHost, nodeId: string): Promise<void> => {
  try {
    await host.pty.start(nodeId, { freshScreen: true })
  } catch {}
}

const emitNodes = (host: HandoffReturnHost, task: Task): void =>
  host.emit.nodes(task.id, host.syncTaskManifest(task))

const assertPredecessorCli = async (host: HandoffReturnHost, plan: ReturnPlan): Promise<void> => {
  try {
    await host.assertCliLaunchable?.({
      presetId: plan.source.preset_id,
      startupCommand: null,
      presets: host.db.listPresets(),
      cwd: plan.source.cwd,
      existingNode: {
        preset_id: plan.source.preset_id,
        startup_command: null,
        segmentBasePresetId: plan.previous.base_preset_id ?? plan.previous.preset_id,
      },
    })
  } catch (error) {
    const { install_hint: hint } = readRpcErrorFields(error)
    throw handoffReturnError('cli_unavailable', undefined, hint)
  }
}

const checkReturnGates = (
  host: HandoffReturnHost,
  nodeId: string,
  segmentId: string
): ReturnPlan => {
  const evaluation = evaluateReturnRecord(host.db, nodeId, segmentId)
  if (!evaluation.ok) throw handoffReturnError(evaluation.reason)
  const block = environmentBlock(host, host.requireNode(nodeId), evaluation.plan)
  if (block) throw handoffReturnError(block)
  return evaluation.plan
}

const startPredecessor = async (
  host: HandoffReturnHost,
  nodeId: string
): Promise<string | null> => {
  try {
    await host.pty.start(nodeId, { freshScreen: true })
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  if (host.pty.isLive(nodeId)) await host.pty.waitForProcessExit(nodeId, RETURN_SURVIVAL_GRACE_MS)
  const node = host.db.getNode(nodeId)
  const issue = node?.session_issue ? ` (${node.session_issue})` : ''
  if (host.pty.isLive(nodeId)) return issue ? `The previous session reported${issue}.` : null
  if (node?.status === 'exited' && typeof node.exit_code === 'number') {
    return `The previous session exited (${node.exit_code}).`
  }
  return `The previous session did not start${issue}.`
}

export const runHandoffReturn = async (
  host: HandoffReturnHost,
  input: HandoffReturnInput,
  dismissHandoff: (nodeId: string) => void
): Promise<HandoffReturnResult> => {
  const task = host.requireTask(input.task_id)
  const node = host.resolveNode(task.id, input.target)
  const release = tryLockNodeSwitch(host.db, node.id)
  if (!release) throw handoffReturnError('in_progress')
  try {
    await assertPredecessorCli(host, checkReturnGates(host, node.id, input.segment_id))
    checkReturnGates(host, node.id, input.segment_id)
    const wasLive = host.pty.isLive(node.id)
    host.pty.wakes.cancel(node.id)
    await host.pty.stop(node.id)
    let applied: AppliedReturn
    try {
      applied = applyHandoffReturn(host.db, node.id, input.segment_id)
    } catch (error) {
      if (wasLive) await startQuietly(host, node.id)
      throw error
    }
    emitNodes(host, task)
    const transition = { node_id: node.id, task_id: task.id, reason: 'return' as const }
    const failure = await startPredecessor(host, node.id)
    if (failure) {
      if (host.pty.isLive(node.id)) await host.pty.stop(node.id)
      const reopened = revertHandoffReturn(host.db, applied, failure)
      if (reopened) {
        notifySessionSegmentTransition({ ...transition, previous: applied.segment, next: reopened })
      }
      emitNodes(host, task)
      if (reopened && wasLive) await startQuietly(host, node.id)
      throw handoffReturnError('start_failed', failure)
    }
    dismissHandoff(node.id)
    notifySessionSegmentTransition({
      ...transition,
      previous: applied.destination,
      next: applied.segment,
    })
    return {
      node: host.requireNode(node.id),
      segment: applied.segment,
      previous_segment_id: applied.previous.id,
    }
  } finally {
    release()
  }
}
