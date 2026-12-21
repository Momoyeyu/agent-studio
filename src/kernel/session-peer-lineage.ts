import {
  isStartupResuming,
  type SessionPeerState,
  shouldYieldLineageToPeer,
} from './session-arbitration.ts'
import { createClaudeLineageTracker } from './session-capture/claude.ts'
import { normalizePathKey } from './session-capture/fs.ts'
import type { PeerLineageVerdict } from './session-capture/types.ts'

export interface PeerLineageSubject {
  state: SessionPeerState
  cwd: string
  boundFile: string | null
  active: boolean
  flushNow?: () => void
}

export const createPeerLineageInspector = () => {
  const tracker = createClaudeLineageTracker()

  return (
    self: PeerLineageSubject,
    peers: Iterable<PeerLineageSubject>,
    candidateFile: string
  ): PeerLineageVerdict => {
    const verdict: PeerLineageVerdict = { peerLineageMatch: false, sharedLineageMatch: false }
    if (!self.active) return verdict
    const now = Date.now()
    const cwdKey = normalizePathKey(self.cwd)
    const selfLineageMatch = Boolean(
      self.boundFile && tracker.matches(self.boundFile, candidateFile, cwdKey)
    )
    for (const peer of peers) {
      if (peer.state.nodeId === self.state.nodeId || !peer.active) continue
      if (peer.state.brand !== 'claude' || !peer.state.boundSessionId || !peer.boundFile) continue
      if (normalizePathKey(peer.cwd) !== cwdKey) continue
      if (!tracker.matches(peer.boundFile, candidateFile, cwdKey)) continue
      if (isStartupResuming(peer.state)) verdict.sharedLineageMatch = true
      if (
        !verdict.peerLineageMatch &&
        shouldYieldLineageToPeer(self.state, peer.state, selfLineageMatch, now)
      ) {
        // Wake the rightful owner so it binds its own continuation on this tick.
        peer.flushNow?.()
        verdict.peerLineageMatch = true
      }
    }
    return verdict
  }
}
