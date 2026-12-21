import { inferPresetFromStartupCommand } from '../shared/presets.ts'
import { matchRecentSessionPrompt, type RecentPromptRecord } from '../shared/session-prompts.ts'
import type { StudioDb } from './db.ts'
import type { LiveNode } from './pty-types.ts'
import { isPendingSessionSwitch, SESSION_SWITCH_WINDOW_MS } from './pty-types.ts'
import type { SessionCaptureCandidate } from './session-capture.ts'

const STARTUP_SESSION_BIND_WINDOW_MS = 8000
const SESSION_CLOCK_SKEW_MS = 2000
const EXPECTED_SESSION_GRACE_MS = 15000
const SESSION_SWITCH_COMMANDS: Record<string, RegExp> = {
  agy: /^(?:clear|new)$/,
  claude: /^(?:clear|new|resume|fork|branch|compact)$/,
  codex: /^(?:clear|new|resume|fork|compact)$/,
  gemini: /^(?:clear|new|resume)$/,
  kimi: /^(?:clear|new|resume)$/,
  opencode: /^(?:clear|new|resume|sessions)$/,
  qwen: /^(?:clear|new|resume)$/,
}

export const isSessionSwitchCommand = (brand: string | undefined, command: string): boolean =>
  SESSION_SWITCH_COMMANDS[brand ?? '']?.test(command) === true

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

const peerSwitchAt = (peer: SessionPeerState): number =>
  peer.pendingSwitchAt ?? (peer.boundAt <= peer.lastSessionSignalAt ? peer.lastSessionSignalAt : 0)

const isPeerSwitchPending = (peer: SessionPeerState, now: number): boolean =>
  Boolean(peer.boundSessionId) && isPendingSessionSwitch(peerSwitchAt(peer), now)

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
  !isPendingSessionSwitch(peerSwitchAt(peer), now) &&
  now - peer.startedAt < STARTUP_SESSION_BIND_WINDOW_MS

export const isStartupResuming = (peer: SessionPeerState): boolean =>
  Boolean(peer.boundSessionId) && !peer.hasCapturedSessionSinceStart

export const isPeerExpectingSession = (
  peer: SessionPeerState,
  sessionId: string,
  now = Date.now()
): boolean =>
  Boolean(peer.expectedInitialSessionId) &&
  peer.expectedInitialSessionId === sessionId &&
  !peer.boundSessionId &&
  !peer.hasCapturedSessionSinceStart &&
  now - peer.startedAt < EXPECTED_SESSION_GRACE_MS

export const expectsSessionContinuation = (peer: SessionPeerState, now = Date.now()): boolean =>
  isPeerSwitchPending(peer, now) || isPeerStartupResumePending(peer, now)

// File lineage alone does not prove intent: a settled peer's file may have been resumed by
// someone else (`/resume S_B`). Only yield to a peer that is itself expecting a continuation,
// unless self has no lineage claim of its own (e.g. an unbound node seeing a peer's compact).
export const shouldYieldLineageToPeer = (
  self: SessionPeerState,
  peer: SessionPeerState,
  selfLineageMatch: boolean,
  now = Date.now()
): boolean => {
  if (!peer.boundSessionId || isPeerSwitchPending(self, now)) return false
  if (!selfLineageMatch) return true
  if (isStartupResuming(self) && isStartupResuming(peer)) return false
  return expectsSessionContinuation(peer, now)
}

const hasEarlierStartupResumePeer = (
  self: SessionPeerState,
  peers: readonly SessionPeerState[]
): boolean => peers.some((peer) => isStartupResuming(peer) && peer.nodeId < self.nodeId)

const summarizePromptMatch = (
  self: SessionPeerState,
  peers: readonly SessionPeerState[],
  pendingPeers: readonly SessionPeerState[],
  userPrompts: readonly string[] | undefined,
  now: number
) => {
  const anchorSince = (peer: SessionPeerState) =>
    (isPeerSwitchPending(peer, now)
      ? Math.max(peer.startedAt, peerSwitchAt(peer))
      : peer.startedAt) - SESSION_CLOCK_SKEW_MS
  const exclusivePrompts = (peer: SessionPeerState) =>
    peer.recentPrompts?.filter((item) => !item.autoRecovery)
  const matchesAuto = (peer: SessionPeerState) =>
    matchRecentSessionPrompt(
      userPrompts,
      peer.recentPrompts?.filter((item) => item.autoRecovery),
      peer.startedAt - SESSION_CLOCK_SKEW_MS
    )
  return {
    peerExclusive: peers.some((peer) =>
      matchRecentSessionPrompt(userPrompts, exclusivePrompts(peer), anchorSince(peer))
    ),
    selfExclusive: matchRecentSessionPrompt(userPrompts, exclusivePrompts(self), anchorSince(self)),
    selfAuto: matchesAuto(self),
    competingAutoPeers: pendingPeers.filter(matchesAuto).length,
    pendingExclusivePeer: pendingPeers.some(
      (peer) =>
        exclusivePrompts(peer)?.some((item) => item.submittedAt >= anchorSince(peer)) ?? false
    ),
  }
}

const deferByPrompts = (
  self: SessionPeerState,
  peers: readonly SessionPeerState[],
  pendingPeers: readonly SessionPeerState[],
  userPrompts: readonly string[],
  selfInitial: boolean,
  selfStartupResume: boolean,
  now: number
): boolean => {
  // Exclusive user prompts prove ownership. Auto-recovery "continue" is identical across every
  // restored node, so it only breaks ties when no peer is waiting on its own distinct prompt.
  const match = summarizePromptMatch(self, peers, pendingPeers, userPrompts, now)
  if (match.peerExclusive) return true
  if (match.selfExclusive) return false
  if (
    match.selfAuto &&
    !match.pendingExclusivePeer &&
    (match.competingAutoPeers === 0 ||
      selfInitial ||
      now - self.startedAt >= STARTUP_SESSION_BIND_WINDOW_MS) &&
    !(selfStartupResume && hasEarlierStartupResumePeer(self, peers))
  ) {
    return false
  }
  if (!match.selfExclusive && !match.selfAuto) return true
  return selfStartupResume || pendingPeers.length > 0
}

const hasExclusiveUserPrompt = (
  self: SessionPeerState,
  peers: readonly SessionPeerState[],
  userPrompts: readonly string[] | undefined,
  since = self.startedAt - SESSION_CLOCK_SKEW_MS
): boolean => {
  if (!userPrompts || userPrompts.length === 0) return false
  const exclusive = (peer: SessionPeerState) =>
    peer.recentPrompts?.filter((item) => !item.autoRecovery)
  if (
    peers.some((peer) =>
      matchRecentSessionPrompt(userPrompts, exclusive(peer), peer.startedAt - SESSION_CLOCK_SKEW_MS)
    )
  ) {
    return false
  }
  return matchRecentSessionPrompt(userPrompts, exclusive(self), since)
}

const isSelfEmittedCandidate = (candidate: SessionCaptureCandidate): boolean =>
  candidate.source === 'stdout' || candidate.source === 'registry'

const shouldDeferWithoutPeers = (
  self: SessionPeerState,
  selfSwitch: boolean,
  candidate: SessionCaptureCandidate
): boolean => {
  const anchor = selfSwitch ? peerSwitchAt(self) : self.startedAt
  if (candidate.mtimeMs < anchor - SESSION_CLOCK_SKEW_MS) return true
  if (!self.boundSessionId || selfSwitch) return false
  // A bound node never adopts an unrelated file on mtime alone, even with no live peers:
  // only a verified fork/compact of its own transcript advances session_id without /clear.
  if (candidate.source === 'stdout') return true
  return !(candidate.lineageMatch && Boolean(self.boundSessionId))
}

// After a daemon restart, live/provisional maps are empty while same-cwd siblings are still
// active or queued in recovery_entries. Include those DB peers so cold-restored unbound nodes
// cannot claim a sibling's transcript by directory mtime.
export const collectDbSameCwdPeers = (
  db: StudioDb,
  selfNodeId: string,
  cwd: string,
  brand: string,
  excludeIds: ReadonlySet<string>,
  normalize: (value: string) => string
): SessionPeerState[] => {
  const cwdKey = normalize(cwd)
  const presets = db.listPresets()
  const presetBrands = new Map(presets.map((p) => [p.id, p.base_preset_id ?? p.id]))
  const recoveryByNode = new Map(
    db
      .listRecoveryEntries()
      .filter((item) => item.state === 'pending' || item.state === 'starting')
      .map((item) => [item.node_id, item])
  )
  const peers: SessionPeerState[] = []
  for (const node of db.listNodes()) {
    if (node.id === selfNodeId || excludeIds.has(node.id)) continue
    const recovery = recoveryByNode.get(node.id)
    if (node.status === 'stopped' && !recovery) continue
    if (normalize(node.cwd) !== cwdKey) continue
    const inferred = node.startup_command
      ? inferPresetFromStartupCommand(presets, node.startup_command).capabilities?.brand
      : null
    const peerBrand = inferred ?? presetBrands.get(node.preset_id) ?? node.preset_id
    if (peerBrand !== brand) continue
    const startedAt =
      recovery && node.status === 'stopped'
        ? recovery.captured_at
        : (node.last_active_at ?? node.updated_at)
    peers.push({
      nodeId: node.id,
      brand: peerBrand,
      startedAt,
      boundSessionId: node.session_id ?? recovery?.session_id ?? null,
      boundAt: startedAt,
      hasCapturedSessionSinceStart: false,
      lastSessionSignalAt: 0,
    })
  }
  return peers
}

export const shouldDeferSameCwdSessionCandidate = (
  self: SessionPeerState,
  peers: readonly SessionPeerState[],
  candidate: SessionCaptureCandidate,
  now = Date.now()
): boolean => {
  if (candidate.id === self.boundSessionId) return false
  if (peers.some((peer) => isPeerExpectingSession(peer, candidate.id, now))) return true

  const selfInitial = !self.boundSessionId && !self.hasCapturedSessionSinceStart
  const selfSwitch = isPeerSwitchPending(self, now)

  // Deterministic fresh launches (--session-id <uuid>) only claim their own transcript while
  // waiting for the initial bind; if a wrapper dropped the flag, fall back to exclusive user
  // prompt proof after the grace window, never to directory mtime.
  if (
    self.expectedInitialSessionId &&
    selfInitial &&
    !isPendingSessionSwitch(peerSwitchAt(self), now)
  ) {
    if (candidate.id === self.expectedInitialSessionId) return false
    if (now - self.startedAt >= EXPECTED_SESSION_GRACE_MS && peers.length > 0) {
      return !hasExclusiveUserPrompt(self, peers, candidate.userPrompts)
    }
    return true
  }

  // Transcript formats that record their fork origin (Codex session_meta) identify the source node.
  if (candidate.parentId) {
    if (candidate.parentId === self.boundSessionId) return false
    if (peers.some((peer) => peer.boundSessionId === candidate.parentId)) return true
  }

  if (candidate.filenameOnly) {
    return !hasExclusiveUserPrompt(
      self,
      peers,
      candidate.userPrompts,
      Math.max(self.startedAt - SESSION_CLOCK_SKEW_MS, now - SESSION_SWITCH_WINDOW_MS)
    )
  }

  if (peers.length === 0) return shouldDeferWithoutPeers(self, selfSwitch, candidate)

  // Sharing a cwd: transcript-lineage forks (--resume, auto-compact) provably belong to this
  // node. agy/gemini/qwen/kimi/opencode resume the exact same session in place rather than
  // forking on startup, so bound nodes on those brands never adopt a sibling's new session.
  const selfStartupResume =
    Boolean(self.boundSessionId) &&
    !RESUME_IN_PLACE_BRANDS.has(self.brand) &&
    !self.hasCapturedSessionSinceStart &&
    !selfSwitch

  // A settled node must not claim a fork of its own file that another node resumed; startup-resume
  // siblings whose bound files share the candidate's tip fall through to prompt evidence instead
  // of mutually vetoing. An exclusive lineage match (no startup-resuming sibling shares the tip)
  // belongs unambiguously to this node, even when no sibling has spawned yet or prompts are absent.
  const sharedStartupTip = candidate.sharedLineageMatch ?? peers.some(isStartupResuming)
  const bothStartupResuming = selfStartupResume && sharedStartupTip
  if (
    candidate.lineageMatch &&
    self.boundSessionId &&
    ((selfStartupResume && !sharedStartupTip) ||
      (expectsSessionContinuation(self, now) && !bothStartupResuming))
  ) {
    return false
  }
  if (candidate.peerLineageMatch) return true

  if (!selfInitial && !selfSwitch && !selfStartupResume) return true
  // Terminal output can echo another node's resume hint; in a shared cwd, only verified files bind.
  if (candidate.source === 'stdout') return true
  if (selfSwitch) {
    if (candidate.mtimeMs < peerSwitchAt(self) - SESSION_CLOCK_SKEW_MS) return true
  } else if (candidate.mtimeMs < self.startedAt - SESSION_CLOCK_SKEW_MS) {
    return true
  }

  const pendingPeers = peers.filter(
    (peer) =>
      isPeerInitialPending(peer, candidate.mtimeMs, now) ||
      isPeerSwitchPending(peer, now) ||
      isPeerStartupResumePending(peer, now)
  )

  const prompts = candidate.userPrompts
  if (prompts && prompts.length > 0) {
    return deferByPrompts(self, peers, pendingPeers, prompts, selfInitial, selfStartupResume, now)
  }

  // Startup-resumed nodes hold back briefly for a peer's distinct prompt when there is no lineage,
  // parentId, or prompt evidence. Once past the bind window, the lowest unclaimed nodeId breaks
  // symmetric ties so restored nodes never stay frozen on their pre-resume session id.
  if (selfStartupResume) {
    if (
      !candidate.lineageMatch &&
      (!peers.some(isStartupResuming) || pendingPeers.some((peer) => !isStartupResuming(peer)))
    ) {
      return true
    }
    return (
      now - self.startedAt < STARTUP_SESSION_BIND_WINDOW_MS ||
      hasEarlierStartupResumePeer(self, peers)
    )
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

  // Unbound nodes sharing a cwd with active/recovering peers never adopt a promptless file on
  // mtime alone; bound nodes clearing their own session bind once competing peers settle.
  if (!self.boundSessionId) return !isSelfEmittedCandidate(candidate)
  return false
}
