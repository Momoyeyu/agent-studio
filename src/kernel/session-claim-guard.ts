import type { AgentNode } from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import {
  findActiveSessionHolder,
  findOwnedSegmentSessionHolder,
  findPendingRecoverySessionHolder,
} from './db-session-guard.ts'
import type { LiveNodeLookup } from './pty-types.ts'
import {
  isPeerExpectingSession,
  type SessionPeerState,
  toSessionPeerState,
} from './session-arbitration.ts'
import { normalizeCwdKey } from './session-startup-lock.ts'

const CLAIM_NOTICE_DEDUPE_MS = 60_000

export type ProvisionalSessionPeerLike = SessionPeerState & { cwd: string }

export class SessionClaimGuard {
  private readonly claimNotices = new Map<string, number>()

  constructor(
    private readonly db: StudioDb,
    private readonly live: LiveNodeLookup,
    private readonly getProvisional: () => Iterable<readonly [string, ProvisionalSessionPeerLike]>,
    private readonly onNotice?: (node: AgentNode, text: string) => void
  ) {}

  isClaimedByOther(nodeId: string, sessionId: string): boolean {
    for (const [otherId, other] of this.live.entries()) {
      if (otherId !== nodeId && other.boundSessionId === sessionId) return true
    }
    for (const [otherId, other] of this.getProvisional()) {
      if (otherId !== nodeId && !this.live.has(otherId) && other.boundSessionId === sessionId) {
        return true
      }
    }
    if (findActiveSessionHolder(this.db, sessionId, nodeId)) return true
    // Nodes still queued in recovery are 'stopped' until spawned; their pinned session_id must
    // not be stolen by a same-cwd sibling before RecoveryManager starts them.
    if (findPendingRecoverySessionHolder(this.db, sessionId, nodeId)) return true
    if (findOwnedSegmentSessionHolder(this.db, sessionId, nodeId)) return true
    const node = this.db.getNode(nodeId)
    if (!node) return false
    const cwdKey = normalizeCwdKey(node.cwd)
    const sharesScope = (peerTaskId: string | undefined, peerCwd: string) =>
      peerTaskId === node.task_id || normalizeCwdKey(peerCwd) === cwdKey
    const now = Date.now()
    for (const [otherId, other] of this.live.entries()) {
      if (otherId === nodeId || other.disposed) continue
      const peerNode = this.db.getNode(otherId)
      if (!peerNode || !sharesScope(peerNode.task_id, peerNode.cwd)) continue
      const peerState = toSessionPeerState(other, other.capabilities?.brand ?? 'generic')
      if (isPeerExpectingSession(peerState, sessionId, now)) return true
    }
    for (const [otherId, other] of this.getProvisional()) {
      if (otherId === nodeId || this.live.has(otherId)) continue
      if (sharesScope(undefined, other.cwd) && isPeerExpectingSession(other, sessionId, now)) {
        return true
      }
    }
    for (const other of this.db.listNodes()) {
      if (other.id === nodeId || other.status === 'stopped') continue
      if (other.task_id !== node.task_id && normalizeCwdKey(other.cwd) !== cwdKey) continue
      if (other.session_id?.trim() === sessionId) return true
    }
    return false
  }

  notifyClaimedSession(nodeId: string, sessionId: string): void {
    let holderName =
      findActiveSessionHolder(this.db, sessionId, nodeId)?.name ??
      findPendingRecoverySessionHolder(this.db, sessionId, nodeId)?.name ??
      findOwnedSegmentSessionHolder(this.db, sessionId, nodeId)?.name ??
      null
    if (!holderName) {
      for (const [otherId, other] of this.live.entries()) {
        if (otherId !== nodeId && other.boundSessionId === sessionId) {
          holderName = this.db.getNode(otherId)?.name ?? otherId
          break
        }
      }
    }
    if (holderName) this.notifyClaimedHolder(nodeId, sessionId, holderName)
  }

  notifyClaimedHolder(nodeId: string, sessionId: string, holderName: string): void {
    const key = `${nodeId}\0${sessionId}`
    const now = Date.now()
    const last = this.claimNotices.get(key) ?? 0
    if (now - last < CLAIM_NOTICE_DEDUPE_MS) return
    this.claimNotices.set(key, now)
    if (this.claimNotices.size > 256) this.claimNotices.clear()
    const node = this.db.getNode(nodeId)
    if (node) {
      this.onNotice?.(node, `该会话正被节点 ${holderName} 使用，已保留原归属`)
    }
  }
}
