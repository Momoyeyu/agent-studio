import { matchRecentSessionPrompt, type RecentPromptRecord } from '../shared/session-prompts.ts'
import type { LiveNode } from './pty-types.ts'
import { SESSION_SWITCH_WINDOW_MS } from './pty-types.ts'
import type { SessionCaptureCandidate } from './session-capture.ts'

const STARTUP_SESSION_BIND_WINDOW_MS = 8000
const SESSION_CLOCK_SKEW_MS = 2000
const EXPECTED_SESSION_GRACE_MS = 15000

export const RESUME_IN_PLACE_BRANDS = new Set(['agy', 'gemini', 'qwen', 'kimi', 'opencode'])
export { STARTUP_SESSION_BIND_WINDOW_MS }

export interface SessionPeerState {
  nodeId: string
  brand: string
  startedAt: number
  boundSessionId: string | null
  boundAt: number
  hasCapturedSessionSinceStart: boolean
  lastSessionSignalAt: number
  pendingSwitchAt?: number
  lastPromptSubmitAt?: number
  expectedInitialSessionId?: string | null
  recentPrompts?: readonly RecentPromptRecord[]
}

export const toSessionPeerState = (entry: LiveNode, brand: string): SessionPeerState => ({
  nodeId: entry.nodeId,
  brand,
  startedAt: entry.startedAt,
  boundSessionId: entry.boundSessionId,
  boundAt: entry.boundAt,
  hasCapturedSessionSinceStart: entry.hasCapturedSessionSinceStart,
  lastSessionSignalAt: entry.lastSessionSignalAt,
  pendingSwitchAt: entry.pendingSwitchAt,
  lastPromptSubmitAt: entry.lastPromptSubmitAt,
  expectedInitialSessionId: entry.expectedInitialSessionId,
  recentPrompts: entry.recentPrompts,
})

const isPeerSwitchPending = (peer: SessionPeerState, now: number): boolean => {
  if (!peer.boundSessionId || peer.lastSessionSignalAt <= 0) return false
  const unsettled =
    peer.pendingSwitchAt !== undefined
      ? peer.pendingSwitchAt > 0
      : peer.boundAt <= peer.lastSessionSignalAt
  return unsettled && now - peer.lastSessionSignalAt < SESSION_SWITCH_WINDOW_MS
}

const isPeerInitialPending = (
  peer: SessionPeerState,
  candidateMtimeMs: number,
  now: number
): boolean => {
  if (peer.boundSessionId || peer.hasCapturedSessionSinceStart) return false
  if (now - peer.startedAt >= SESSION_SWITCH_WINDOW_MS) return false
  if (candidateMtimeMs < peer.startedAt - SESSION_CLOCK_SKEW_MS) return false
  if (peer.expectedInitialSessionId && now - peer.startedAt < EXPECTED_SESSION_GRACE_MS) {
    return false
  }
  const startedRecently = now - peer.startedAt < EXPECTED_SESSION_GRACE_MS
  const lastInputAt = peer.lastPromptSubmitAt ?? 0
  const activeInput = lastInputAt >= peer.startedAt && now - lastInputAt < SESSION_SWITCH_WINDOW_MS
  return startedRecently || activeInput
}

const isPeerStartupResumePending = (peer: SessionPeerState, now: number): boolean =>
  Boolean(peer.boundSessionId) &&
  !peer.hasCapturedSessionSinceStart &&
  !RESUME_IN_PLACE_BRANDS.has(peer.brand) &&
  peer.lastSessionSignalAt < peer.startedAt &&
  now - peer.startedAt < STARTUP_SESSION_BIND_WINDOW_MS

export const shouldDeferSameCwdSessionCandidate = (
  self: SessionPeerState,
  peers: readonly SessionPeerState[],
  candidate: SessionCaptureCandidate,
  now = Date.now()
): boolean => {
  if (candidate.id === self.boundSessionId) return false
  if (peers.length === 0) return false

  // Deterministic fresh launches (--session-id <uuid>) only claim their own transcript while
  // waiting for the initial bind; if a wrapper dropped the flag, fall back to content matching.
  if (self.expectedInitialSessionId && !self.boundSessionId && !self.hasCapturedSessionSinceStart) {
    if (candidate.id === self.expectedInitialSessionId) return false
    if (now - self.startedAt < EXPECTED_SESSION_GRACE_MS) return true
  }

  // Transcript formats that record their fork origin (Codex session_meta) identify the source node.
  if (candidate.parentId) {
    if (candidate.parentId === self.boundSessionId) return false
    if (peers.some((peer) => peer.boundSessionId === candidate.parentId)) return true
  }
  if (candidate.lineageMatch && self.boundSessionId) return false
  if (candidate.peerLineageMatch) return true

  const selfInitial = !self.boundSessionId && !self.hasCapturedSessionSinceStart
  const selfSwitch = isPeerSwitchPending(self, now)
  // Sharing a cwd: transcript-lineage forks (--resume, auto-compact) provably belong to this
  // node. agy/gemini/qwen/kimi/opencode resume the exact same session in place rather than
  // forking on startup, so bound nodes on those brands never adopt a sibling's new session.
  const selfResumeWindow =
    Boolean(self.boundSessionId) &&
    !RESUME_IN_PLACE_BRANDS.has(self.brand) &&
    !self.hasCapturedSessionSinceStart &&
    !selfSwitch &&
    candidate.mtimeMs >= self.startedAt - SESSION_CLOCK_SKEW_MS &&
    candidate.mtimeMs < self.startedAt + 10000

  if (!selfInitial && !selfSwitch && !selfResumeWindow) return true
  // Terminal output can echo another node's resume hint; in a shared cwd, only verified files bind.
  if (candidate.source === 'stdout') return true
  if (selfSwitch) {
    if (candidate.mtimeMs < self.lastSessionSignalAt - SESSION_CLOCK_SKEW_MS) return true
  } else if (candidate.mtimeMs < self.startedAt - SESSION_CLOCK_SKEW_MS) {
    return true
  }

  const pendingPeers = peers.filter(
    (peer) =>
      isPeerInitialPending(peer, candidate.mtimeMs, now) ||
      isPeerSwitchPending(peer, now) ||
      isPeerStartupResumePending(peer, now)
  )

  const promptEvidenceSince = (peer: SessionPeerState): number => {
    const anchor = isPeerSwitchPending(peer, now)
      ? Math.max(peer.startedAt, peer.lastSessionSignalAt)
      : peer.startedAt
    return anchor - SESSION_CLOCK_SKEW_MS
  }

  if (selfResumeWindow) {
    // Lineage and parentId already matched above; without either, an mtime-only match could be a
    // settled sibling's fresh transcript. Require prompt evidence tied to this node and no peer.
    const peerMatched = peers.some((peer) =>
      matchRecentSessionPrompt(candidate.userPrompts, peer.recentPrompts, promptEvidenceSince(peer))
    )
    const selfMatched = matchRecentSessionPrompt(
      candidate.userPrompts,
      self.recentPrompts,
      promptEvidenceSince(self)
    )
    if (!selfMatched || peerMatched) return true
  }

  if (pendingPeers.length > 0 && (candidate.userPrompts?.length ?? 0) > 0) {
    const peerMatched = pendingPeers.some((peer) =>
      matchRecentSessionPrompt(candidate.userPrompts, peer.recentPrompts, promptEvidenceSince(peer))
    )
    if (peerMatched) return true
    const selfMatched = matchRecentSessionPrompt(
      candidate.userPrompts,
      self.recentPrompts,
      promptEvidenceSince(self)
    )
    // Positive match to this node wins immediately; otherwise never steal a sibling's prompt.
    return !selfMatched
  }

  if (pendingPeers.length > 0) {
    // Multiple peers are waiting for an initial bind or /clear switch, and this candidate has
    // no real user prompt yet (e.g. empty /clear transcript). Wait for prompt content or peer
    // elimination instead of coin-flipping on mtime.
    return true
  }

  if (
    candidate.ambiguousBatch &&
    !candidate.lineageMatch &&
    (candidate.userPrompts?.length ?? 0) === 0
  ) {
    return true
  }

  return false
}
