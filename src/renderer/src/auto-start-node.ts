import type { AgentNode, RecoveryStatus } from '../../shared/types.ts'
import { isNodeLiveStatus, isNodeRecovering } from './store-events.ts'

export type AutoStartNode = Pick<AgentNode, 'id' | 'status' | 'session_issue'>

export type AutoStartSkipReason =
  | 'not_ready'
  | 'no_selection'
  | 'live'
  | 'session_issue'
  | 'recovering'
  | 'exited_in_place'
  | 'already_attempted'

export type AutoStartDecision =
  | { start: true; nodeId: string }
  | { start: false; reason: AutoStartSkipReason }

export interface AutoStartDecisionInput {
  ready: boolean
  selectedNodeId: string | null
  node: AutoStartNode | null | undefined
  recoveryStatus: Pick<RecoveryStatus, 'phase' | 'items'> | null | undefined
  attemptedNodeId: string | null
  sawLiveInVisit?: boolean
}

/** Only the single displayed node is ever considered; callers must not iterate task/project nodes. */
export const decideAutoStart = (input: AutoStartDecisionInput): AutoStartDecision => {
  if (!input.ready) return { start: false, reason: 'not_ready' }
  const node = input.node
  if (!input.selectedNodeId || !node || node.id !== input.selectedNodeId) {
    return { start: false, reason: 'no_selection' }
  }
  if (isNodeLiveStatus(node)) return { start: false, reason: 'live' }
  if (node.session_issue) return { start: false, reason: 'session_issue' }
  if (isNodeRecovering(input.recoveryStatus, node.id)) return { start: false, reason: 'recovering' }
  if (input.sawLiveInVisit) return { start: false, reason: 'exited_in_place' }
  if (input.attemptedNodeId === node.id) return { start: false, reason: 'already_attempted' }
  return { start: true, nodeId: node.id }
}

export interface AutoStartTracker {
  evaluate: (
    input: Omit<AutoStartDecisionInput, 'attemptedNodeId' | 'sawLiveInVisit'>
  ) => AutoStartDecision
}

/**
 * At most one automatic start per entry into a node, and only when the node was already non-live
 * on entry: a node seen live during the same visit (auto-slept or crashed in place) is never
 * re-launched, so automatic sleep is preserved. Changing `selectedNodeId` starts a fresh visit.
 */
export const createAutoStartTracker = (): AutoStartTracker => {
  let visitedNodeId: string | null = null
  let attemptedNodeId: string | null = null
  let sawLiveInVisit = false
  return {
    evaluate: (input) => {
      if (input.selectedNodeId !== visitedNodeId) {
        visitedNodeId = input.selectedNodeId
        attemptedNodeId = null
        sawLiveInVisit = false
      }
      if (input.node && input.node.id === input.selectedNodeId && isNodeLiveStatus(input.node)) {
        sawLiveInVisit = true
      }
      const decision = decideAutoStart({ ...input, attemptedNodeId, sawLiveInVisit })
      if (decision.start) attemptedNodeId = decision.nodeId
      return decision
    },
  }
}

/** Immediate-exit starts surface a concise toast; session faults are left to SessionIssueBanner. */
export const describeAutoStartFailure = (
  node: Pick<AgentNode, 'name' | 'status' | 'exit_code' | 'session_issue'>
): string | null => {
  if (isNodeLiveStatus(node) || node.session_issue) return null
  const exitCode = node.exit_code !== null ? ` (code ${node.exit_code})` : ''
  return `启动失败：${node.name} 当前状态为 ${node.status}${exitCode}`
}
