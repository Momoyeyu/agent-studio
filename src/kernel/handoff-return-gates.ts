import { statSync } from 'node:fs'
import {
  type HandoffReturnBlock,
  type HandoffReturnEligibility,
  type HandoffReturnErrorReason,
  handoffReturnErrorCode,
} from '../shared/session-history.ts'
import type { AgentNode, ChatSessionSegment, Task } from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { hasNodeDraft } from './db-drafts.ts'
import {
  getHandoffLink,
  type HandoffLinkRecord,
  type HandoffSourceLaunch,
} from './db-handoff-links.ts'
import { findSessionOwnerConflict } from './db-session-guard.ts'
import { getSessionSegment, latestSegment } from './db-session-segments.ts'
import { isNodeSwitchLocked } from './node-switch-lock.ts'
import type { PtyManager } from './pty-manager.ts'
import { hasProtectedInput } from './pty-types.ts'
import { StudioRpcError } from './rpc-error.ts'
import type { CliLaunchableProbe } from './service-cli-availability.ts'
import {
  buildLaunchWithTranscriptGuard,
  hasSessionTranscriptOnDisk,
} from './session-resume-guard.ts'
import { launchPinsSession } from './session-startup-lock.ts'

export interface HandoffReturnHost {
  readonly db: StudioDb
  readonly pty: PtyManager
  readonly emit: { nodes: (taskId: string, nodes?: AgentNode[] | null) => void }
  requireTask(id: string): Task
  assertTaskWritable(id: string): void
  requireNode(id: string): AgentNode
  resolveNode(taskId: string, target: string, callerId?: string | null): AgentNode
  assertCliLaunchable?(input: CliLaunchableProbe): Promise<void>
  syncTaskManifest(task: Task): AgentNode[] | null
}

export interface ReturnPlan {
  link: HandoffLinkRecord
  destination: ChatSessionSegment
  previous: ChatSessionSegment
  source: HandoffSourceLaunch
  sessionId: string
}

export type ReturnEvaluation =
  | { ok: true; plan: ReturnPlan }
  | { ok: false; reason: HandoffReturnBlock }

const BLOCK_MESSAGES: Record<HandoffReturnErrorReason, string> = {
  in_progress: 'Another session switch is running for this Agent.',
  already_returned: 'This handoff was already returned.',
  not_latest: 'This handoff is no longer the latest session of the Agent.',
  not_linked: 'Only a recorded handoff can return to its previous session.',
  not_switched: 'This handoff did not complete its switch.',
  no_previous_session: 'The previous session is not recorded or usable.',
  custom_command: 'The previous session used a custom startup command and stays history-only.',
  task_read_only: 'This task is read-only.',
  cwd_missing: 'The previous working directory no longer exists.',
  resume_unsupported: 'The previous CLI cannot resume that session.',
  transcript_missing: 'The previous session record is missing on disk.',
  session_claimed: 'Another Agent now owns the previous session.',
  draft_pending: 'Send or clear the unsent input first.',
  cli_unavailable: 'The previous CLI is not available.',
  start_failed: 'The previous session failed to start; the later session was restored.',
}

export const handoffReturnError = (
  reason: HandoffReturnErrorReason,
  detail?: string,
  installHint?: string
): StudioRpcError =>
  new StudioRpcError(detail ? `${BLOCK_MESSAGES[reason]} ${detail}` : BLOCK_MESSAGES[reason], {
    code: handoffReturnErrorCode(reason),
    installHint,
  })

const blocked = (reason: HandoffReturnBlock): ReturnEvaluation => ({ ok: false, reason })

/** Database gates in contract order: already_returned → … → custom_command. */
export const evaluateReturnRecord = (
  db: StudioDb,
  nodeId: string,
  segmentId: string
): ReturnEvaluation => {
  const found = getHandoffLink(db.db, segmentId)
  const link = found?.node_id === nodeId ? found : null
  if (link?.return_status === 'returned') return blocked('already_returned')
  const destination = latestSegment(db.db, nodeId)
  if (!destination || destination.id !== segmentId) return blocked('not_latest')
  if (!link) return blocked('not_linked')
  if (link.outcome !== 'switched') return blocked('not_switched')
  const previous = link.previous_segment_id
    ? getSessionSegment(db.db, link.previous_segment_id)
    : null
  const sessionId = previous?.session_id?.trim() || null
  const source = link.source_launch
  if (
    !previous ||
    previous.node_id !== nodeId ||
    !sessionId ||
    sessionId !== link.previous_session_id ||
    !source
  ) {
    return blocked('no_previous_session')
  }
  if (source.custom_command) return blocked('custom_command')
  return { ok: true, plan: { link, destination, previous, source, sessionId } }
}

const isDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

const predecessorNode = (node: AgentNode, plan: ReturnPlan): AgentNode => ({
  ...node,
  preset_id: plan.source.preset_id,
  resolved_brand: plan.previous.base_preset_id ?? plan.previous.preset_id,
  model: plan.source.model,
  mode: plan.source.mode,
  startup_command: null,
  cwd: plan.source.cwd,
  session_id: plan.sessionId,
})

/** Exclusive ownership: no other node may bind or legally hold the predecessor session. */
export const isSessionContested = (db: StudioDb, nodeId: string, sessionId: string): boolean =>
  Boolean(
    db
      .prepare('SELECT 1 FROM nodes WHERE session_id = ? AND id != ? LIMIT 1')
      .get(sessionId, nodeId)
  ) || Boolean(findSessionOwnerConflict(db, nodeId, sessionId))

const resumeBlock = (
  db: StudioDb,
  node: AgentNode,
  plan: ReturnPlan
): HandoffReturnBlock | null => {
  const candidate = predecessorNode(node, plan)
  try {
    const launch = buildLaunchWithTranscriptGuard(db, candidate, { resume: true })
    if (!launch.capabilities?.resume_args) return 'resume_unsupported'
    if (!hasSessionTranscriptOnDisk(db, candidate, launch.brand, plan.sessionId)) {
      return 'transcript_missing'
    }
    return launchPinsSession(db, candidate, plan.sessionId, launch) ? null : 'resume_unsupported'
  } catch {
    return 'resume_unsupported'
  }
}

/** File-system, launch, ownership and draft gates. Never probes CLI installation. */
export const environmentBlock = (
  host: HandoffReturnHost,
  node: AgentNode,
  plan: ReturnPlan
): HandoffReturnBlock | null => {
  try {
    host.assertTaskWritable(node.task_id)
  } catch {
    return 'task_read_only'
  }
  if (!isDirectory(plan.source.cwd)) return 'cwd_missing'
  const resume = resumeBlock(host.db, node, plan)
  if (resume) return resume
  if (isSessionContested(host.db, node.id, plan.sessionId)) return 'session_claimed'
  const live = host.pty.liveNodes.get(node.id)
  if ((live && hasProtectedInput(live)) || hasNodeDraft(host.db.db, node.id)) {
    return 'draft_pending'
  }
  return null
}

/** Eligibility of the node's latest segment; `null` unless it is a linked handoff destination. */
export const getHandoffReturnEligibility = (
  host: HandoffReturnHost,
  node: AgentNode
): HandoffReturnEligibility | null => {
  const latest = latestSegment(host.db.db, node.id)
  if (!latest || !getHandoffLink(host.db.db, latest.id)) return null
  const evaluation = evaluateReturnRecord(host.db, node.id, latest.id)
  const target = evaluation.ok
    ? {
        segment_id: evaluation.plan.previous.id,
        seq: evaluation.plan.previous.seq,
        session_id: evaluation.plan.sessionId,
        preset_id: evaluation.plan.source.preset_id,
        cwd: evaluation.plan.source.cwd,
      }
    : null
  let reason: HandoffReturnBlock | null = isNodeSwitchLocked(host.db, node.id)
    ? 'in_progress'
    : null
  if (!reason)
    reason = evaluation.ok ? environmentBlock(host, node, evaluation.plan) : evaluation.reason
  return { segment_id: latest.id, available: reason === null, reason, target }
}
