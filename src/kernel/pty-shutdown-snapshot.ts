import type { Terminal as HeadlessTerminal } from '@xterm/headless'
import type { AgentNode, NodeStatus, PresetCapabilities, RecoveryEntry } from '../shared/types.ts'
import { hasResumableSession, recoveryPriority, type StudioDb } from './db.ts'
import { hasNodeDraft } from './db-drafts.ts'
import { claimNodeSession } from './db-session-guard.ts'
import { extractHeadlessViewportText } from './headless-text.ts'
import type { InteractivePromptMatch } from './interaction-labels.ts'
import { analyzeInputScreen } from './interaction-prompt.ts'
import { extractSessionIdFromCommand } from './session-capture.ts'

export const shouldAutoContinueNode = (input: {
  status: NodeStatus
  busyScreen: boolean
  readyPrompt: boolean
  hadInteraction: boolean
  hasResumableSession: boolean
  hasUnsentDraft?: boolean
}): boolean => {
  if (input.hadInteraction || input.hasUnsentDraft) return false
  if (!input.hasResumableSession) return false
  if (input.busyScreen) return true
  if (input.status === 'running' && !input.readyPrompt) return true
  return false
}

interface ShutdownScreenFacts {
  busyScreen: boolean
  readyPrompt: boolean
  hadInteraction: boolean
  hasUnsentDraft: boolean
}

const buildShutdownEntry = (
  node: AgentNode,
  projectId: string | null,
  screen: ShutdownScreenFacts,
  now: number
): RecoveryEntry => {
  const needsContinue = shouldAutoContinueNode({
    status: node.status,
    ...screen,
    hasResumableSession: hasResumableSession(node),
  })
  return {
    node_id: node.id,
    task_id: node.task_id,
    project_id: projectId,
    node_name: node.name,
    source: 'shutdown',
    was_status: node.status,
    needs_continue: needsContinue,
    had_interaction: screen.hadInteraction,
    session_id: node.session_id,
    priority: recoveryPriority(node, needsContinue),
    state: 'pending',
    error: null,
    captured_at: now,
    continued_at: null,
    updated_at: now,
  }
}

// Minimal structural dependency shapes keep this leaf module free of cycles with pty-types /
// headless-screen (the repo's coupling contract counts type-only imports too).
export interface ShutdownSnapshotLiveNode {
  userStopped: boolean
  headless: HeadlessTerminal
  capabilities: PresetCapabilities | null
  activeInteraction: InteractivePromptMatch | null
  promptDraft: string
}

export const captureShutdownRecoverySnapshot = (deps: {
  db: StudioDb
  live: {
    entries(): IterableIterator<[string, ShutdownSnapshotLiveNode]>
    has(nodeId: string): boolean
  }
  screen: { flushWrite(node: ShutdownSnapshotLiveNode): void }
  lifecycle?: { startingNodeIds(): Iterable<string> }
}): RecoveryEntry[] => {
  const { db, live, screen, lifecycle } = deps
  const now = Date.now()
  const entries: RecoveryEntry[] = []
  for (const [nodeId, liveNode] of live.entries()) {
    if (liveNode.userStopped) continue
    let node = db.getNode(nodeId)
    const task = node ? db.getTask(node.task_id) : undefined
    if (!node || !task) continue

    if (!node.session_id) {
      const captured = extractSessionIdFromCommand(node.startup_command)
      if (captured && claimNodeSession(db, nodeId, captured).ok) {
        node = db.getNode(nodeId) ?? { ...node, session_id: captured }
      }
    }

    screen.flushWrite(liveNode)
    const rendered = extractHeadlessViewportText(liveNode.headless)
    const { prompt, busy, ready, claudeWaiting } = analyzeInputScreen(
      rendered,
      liveNode.capabilities
    )
    entries.push(
      buildShutdownEntry(
        node,
        task.project_id,
        {
          busyScreen: busy,
          readyPrompt: ready || claudeWaiting,
          hadInteraction: Boolean(liveNode.activeInteraction) || Boolean(prompt),
          hasUnsentDraft: Boolean(liveNode.promptDraft) || hasNodeDraft(db.db, nodeId),
        },
        now
      )
    )
  }
  for (const nodeId of lifecycle?.startingNodeIds() ?? []) {
    if (live.has(nodeId)) continue
    const node = db.getNode(nodeId)
    const task = node ? db.getTask(node.task_id) : undefined
    if (!node || !task) continue
    const status: NodeStatus = node.status === 'stopped' ? 'starting' : node.status
    entries.push(
      buildShutdownEntry(
        { ...node, status },
        task.project_id,
        {
          busyScreen: status !== 'idle',
          readyPrompt: false,
          hadInteraction: false,
          hasUnsentDraft: hasNodeDraft(db.db, nodeId),
        },
        now
      )
    )
  }
  return entries
}
