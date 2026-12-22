import { hasBalancedQuotes, tokenizePreservingQuotes } from '../shared/command-tokens.ts'
import { findResidualSessionResume, stripSessionResumeArgs } from '../shared/handoff-command.ts'
import { inferPresetFromStartupCommand, normalizeExecutableName } from '../shared/presets.ts'
import { isInterpreterCommand, resolveCommandName } from '../shared/session-command-scan.ts'
import type { AgentNode, ResolvedLaunch, SessionIssue } from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { ensureNodeSessionSegment, hasMaterializedSegment } from './db-session-segments.ts'
import { staticModelFields } from './model-discovery.ts'
import type { PtyManagerEvents } from './pty-types.ts'
import { extractSessionIdFromCommand } from './session-capture.ts'
import {
  type ActiveSessionHolder,
  closeForeignOpenSegments,
  describeSessionOwnerConflict,
} from './session-conflict.ts'
import { hasSessionTranscriptOnDisk } from './session-resume-guard.ts'

export interface SessionLaunchBlock {
  issue: SessionIssue
  holder?: ActiveSessionHolder
  detail?: string
}

export const inspectSessionLaunchBlock = (
  db: StudioDb,
  node: AgentNode,
  launch: ResolvedLaunch
): SessionLaunchBlock | null => {
  const boundId = node.session_id?.trim() || null
  const targetId = boundId ?? extractSessionIdFromCommand(node.startup_command)
  if (!targetId) return null
  const conflict = describeSessionOwnerConflict(db.db, node.id, targetId)
  if (conflict) {
    return {
      issue: 'owner_conflict',
      holder: { id: conflict.primary.id, name: conflict.primary.name },
      detail: conflict.detail,
    }
  }
  if (
    boundId &&
    launch.capabilities?.resume_args &&
    !hasSessionTranscriptOnDisk(db, node, launch.brand, boundId) &&
    hasMaterializedSegment(db.db, node.id, boundId)
  ) {
    return { issue: 'missing_transcript' }
  }
  return null
}

export const blockSessionLaunchIfNeeded = (
  db: StudioDb,
  node: AgentNode,
  launch: ResolvedLaunch,
  events: Pick<PtyManagerEvents, 'onNodesChanged' | 'onSessionIssue'>
): boolean => {
  const block = inspectSessionLaunchBlock(db, node, launch)
  if (!block) {
    // Resolved owner_conflict / missing_transcript clear before the retry spawn. spawn_fault only
    // clears after an explicit launch succeeds (see clearSpawnFaultAfterSpawn).
    if (node.session_issue && node.session_issue !== 'spawn_fault') {
      db.updateNode(node.id, { session_issue: null, session_issue_detail: null })
      events.onNodesChanged(node.task_id)
    }
    return false
  }
  db.updateNode(node.id, {
    status: 'stopped',
    session_issue: block.issue,
    session_issue_detail: block.detail ?? null,
  })
  if (node.session_issue !== block.issue) {
    events.onSessionIssue?.(node.id, block.issue, block.holder?.name)
  }
  events.onNodesChanged(node.task_id)
  return true
}

// A spawn_fault retry keeps its banner through the spawn so a synchronous spawn failure cannot
// erase the recovery hint; clear only once the PTY actually launched (an early local_service exit
// re-records spawn_fault via createSpawnFaultHandler).
export const clearSpawnFaultAfterSpawn = (
  db: Pick<StudioDb, 'getNode' | 'updateNode'>,
  nodeId: string,
  events: Pick<PtyManagerEvents, 'onNodesChanged'>
): void => {
  const node = db.getNode(nodeId)
  if (!node || node.session_issue !== 'spawn_fault') return
  db.updateNode(nodeId, { session_issue: null, session_issue_detail: null })
  events.onNodesChanged(node.task_id)
}

export const getFreshStartupCommand = (
  db: StudioDb,
  startupCommand: string | null
): string | null => {
  if (!startupCommand?.trim()) return startupCommand
  const tokens = tokenizePreservingQuotes(startupCommand)
  const { name, index } = resolveCommandName(tokens)
  // Literal quoted arguments may contain shell operators. Keep expansions and syntax outside
  // those literals visible so a chained or indirect launch never gets rewritten.
  const syntax = startupCommand.replace(/'[^']*'|"(?:\\.|[^"\\$`])*"/g, '')
  const args = tokens.slice(index + 1)
  const { stripped, command } = stripSessionResumeArgs(startupCommand)
  const { capabilities, preset } = inferPresetFromStartupCommand(db.listPresets(), startupCommand)
  const knownExecutable =
    capabilities?.brand === name ||
    (capabilities && normalizeExecutableName(preset?.command) === name)
  const ambiguousCodexResume =
    capabilities?.brand === 'codex' &&
    args.some(({ value }, i) => {
      const next = args[i + 1]?.value
      if (value === '-c' || value === '--config')
        return name !== 'codex' || !next || next.startsWith('-')
      return value === 'resume' && next?.startsWith('-') && next !== '--last'
    })
  if (
    !hasBalancedQuotes(startupCommand) ||
    /[;&|<>`$()#^\r\n]/.test(syntax) ||
    (process.platform === 'win32' && /%[^%]+%|![^!]+!/.test(startupCommand)) ||
    index < 0 ||
    isInterpreterCommand(name) ||
    name === 'exec' ||
    ambiguousCodexResume ||
    args.some(({ value }) => /^--(?:session-id|fork-session)(?:=|$)/.test(value)) ||
    (name === 'codex' &&
      args.some(({ value, quoted }) => !quoted && /^(?:exec|fork)$/.test(value))) ||
    findResidualSessionResume(command) ||
    (stripped && !knownExecutable)
  ) {
    throw new Error('请先修改自定义启动指令，移除会话恢复参数或复杂的 Shell 结构，再以新会话启动。')
  }
  return stripped ? command : startupCommand
}

export const clearNodeSessionForFreshStart = (
  db: StudioDb,
  node: AgentNode,
  startupCommand: string | null
): void => {
  const freshNode = { ...node, startup_command: startupCommand, session_id: null }
  const model = node.detected_model_source === 'session' ? staticModelFields(db, freshNode) : node
  const now = Date.now()
  db.transaction(() => {
    db.prepare(
      'UPDATE nodes SET startup_command = ?, session_id = NULL, session_issue = NULL, session_issue_detail = NULL, detected_model = ?, detected_model_source = ?, updated_at = ? WHERE id = ?'
    ).run(
      startupCommand,
      model.detected_model ?? null,
      model.detected_model_source ?? null,
      now,
      node.id
    )
    db.prepare(
      'UPDATE recovery_entries SET session_id = NULL, updated_at = ? WHERE node_id = ? AND session_id IS NOT NULL'
    ).run(now, node.id)
    closeForeignOpenSegments(db.db, node.id, now)
    ensureNodeSessionSegment(db.db, freshNode, now)
  })
}

export const notifyParentSessionIssue = (
  db: StudioDb,
  node: AgentNode,
  issue: SessionIssue,
  holderName?: string
): void => {
  if (!node.parent_id) return
  const detail = node.session_issue_detail?.trim().split('\n')[0]?.slice(0, 200) ?? ''
  let reason = `Local service failed to start${detail ? ` (${detail})` : ''}. The node stayed stopped to prevent repeated crashes.`
  let hint =
    'Check the local service, then retry startup or restart the node. Start a new session if needed.'
  if (issue === 'owner_conflict') {
    const conflict = detail || (holderName ? `current owner: ${holderName}` : 'another node')
    reason = `Session ownership conflict (${conflict}). The node stayed stopped to avoid mixing sessions.`
    hint = 'In Studio, release the existing binding and resume, or start a new session.'
  } else if (issue === 'missing_transcript') {
    reason = 'The original transcript is missing. The node stayed stopped to preserve the session.'
    hint = 'Restore the file and retry recovery, or start a new session in Studio.'
  }
  db.insertMessage({
    task_id: node.task_id,
    from_node_id: null,
    to_node_id: node.parent_id,
    kind: 'system',
    body: `[session_issue:${issue}] ${node.name} (${node.id}) — ${reason} ${hint}`,
  })
  db.incrementUnread(node.parent_id, 1)
}
