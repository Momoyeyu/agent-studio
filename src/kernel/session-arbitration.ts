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
  if (candidate.source === 'stdout') return true
  return !(candidate.lineageMatch && Boolean(self.boundSessionId))
}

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

  const selfStartupResume =
    Boolean(self.boundSessionId) &&
    !RESUME_IN_PLACE_BRANDS.has(self.brand) &&
    !self.hasCapturedSessionSinceStart &&
    !selfSwitch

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
    return true
  }

  if (
    candidate.ambiguousBatch &&
    !candidate.lineageMatch &&
    (candidate.userPrompts?.length ?? 0) === 0
  ) {
    return true
  }

  if (!self.boundSessionId) return !isSelfEmittedCandidate(candidate)
  return false
}
