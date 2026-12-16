import { normalizeSessionPromptText } from '../shared/session-prompts.ts'
import { stripTerminalInputControls } from '../shared/terminal.ts'
import type { AgentNode, PresetCapabilities, ResolvedLaunch } from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { claimNodeSession } from './db-session-guard.ts'
import {
  clearTimer,
  isCurrentLiveNode,
  type LiveNode,
  type LiveNodeLookup,
  SESSION_SWITCH_WINDOW_MS,
} from './pty-types.ts'
import {
  type SessionPeerState,
  shouldDeferSameCwdSessionCandidate,
  toSessionPeerState,
} from './session-arbitration.ts'
import {
  extractSessionIdFromCommand,
  type SessionCaptureCandidate,
  type SessionCaptureHandle,
  type SessionCaptureInput,
  startSessionCapture,
} from './session-capture.ts'
import { SessionClaimGuard } from './session-claim-guard.ts'
import { SessionModelTracker } from './session-model-tracker.ts'
import { createPeerLineageInspector, type PeerLineageSubject } from './session-peer-lineage.ts'
import { normalizeCwdKey, SameCwdStartupLock } from './session-startup-lock.ts'

const SESSION_SIGNAL_FLUSH_MS = 350
const RECENT_PROMPT_LIMIT = 6
const MAX_PROMPT_DRAFT_CHARS = 16384

export interface ProvisionalSessionPeer extends SessionPeerState {
  cwd: string
  capabilities: PresetCapabilities | null
  boundFile?: string | null
  pinnedInitialSession?: boolean
  flushNow?: () => void
}

type CaptureOverrides = Omit<
  SessionCaptureInput,
  | 'cwd'
  | 'getChildPid'
  | 'getOutput'
  | 'getOutputLength'
  | 'isSessionClaimed'
  | 'shouldDeferNewSession'
  | 'checkPeerLineage'
  | 'onClaimedCandidate'
  | 'hasResumeSignal'
  | 'hasModelCommandSignal'
  | 'initialModel'
  | 'onCapture'
  | 'onModelDetected'
>

export class SessionBindingArbiter {
  private readonly provisional = new Map<string, ProvisionalSessionPeer>()
  private readonly startupLock: SameCwdStartupLock
  private readonly peerLineage = createPeerLineageInspector()
  private readonly claims: SessionClaimGuard
  private readonly models = new SessionModelTracker()

  constructor(
    private readonly db: StudioDb,
    private readonly live: LiveNodeLookup,
    private readonly getOutput: (entry: LiveNode) => string,
    private readonly onNodesChanged: (taskId: string) => void,
    onNotice?: (node: AgentNode, text: string) => void
  ) {
    this.startupLock = new SameCwdStartupLock(db, live, () => this.provisional.values())
    this.claims = new SessionClaimGuard(db, live, () => this.provisional.entries(), onNotice)
  }

  registerProvisionalPeer(peer: ProvisionalSessionPeer): () => void {
    this.provisional.set(peer.nodeId, peer)
    return () => {
      if (this.provisional.get(peer.nodeId) === peer) this.provisional.delete(peer.nodeId)
    }
  }

  cancelProvisionalPeer(nodeId: string): void {
    this.provisional.delete(nodeId)
  }

  noteSessionSwitchSignal(liveNode: LiveNode): void {
    liveNode.lastSessionSignalAt = Date.now()
    liveNode.pendingSwitchAt = liveNode.lastSessionSignalAt
    liveNode.sessionCapture?.noteSessionSignal()
    clearTimer(liveNode, 'sessionFlushTimer')
    liveNode.sessionFlushTimer = setTimeout(() => {
      liveNode.sessionFlushTimer = null
      if (!isCurrentLiveNode(this.live, liveNode) || liveNode.userStopped) return
      liveNode.sessionCapture?.flushNow()
    }, SESSION_SIGNAL_FLUSH_MS)
    liveNode.sessionFlushTimer.unref?.()
  }

  appendPromptDraft(liveNode: LiveNode, rawText: string): void {
    if (!rawText) return
    const cleaned = rawText
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line) => stripTerminalInputControls(line))
      .join('\n')
    if (!cleaned) return
    liveNode.promptDraft = (liveNode.promptDraft + cleaned).slice(-MAX_PROMPT_DRAFT_CHARS)
  }

  trimPromptDraft(liveNode: LiveNode, count: number): void {
    if (!liveNode.promptDraft || count <= 0) return
    const chars = [...liveNode.promptDraft]
    liveNode.promptDraft = chars.slice(0, Math.max(0, chars.length - count)).join('')
  }

  // In-memory only: used to disambiguate concurrent same-cwd transcripts by first user prompt.
  recordSubmittedPrompt(
    liveNode: LiveNode,
    rawText: string,
    meta?: { autoRecovery?: boolean }
  ): void {
    const now = Date.now()
    liveNode.lastPromptSubmitAt = now
    const normalized = normalizeSessionPromptText(rawText)
    const trimmed = rawText.trimStart()
    if (trimmed.startsWith('/') || normalized.startsWith('/')) {
      if (/^\/model(?:\s|$)/i.test(trimmed) || /^\/model(?:\s|$)/i.test(normalized)) {
        this.models.noteModelCommand(liveNode.nodeId, now)
      }
      this.noteSessionSwitchSignal(liveNode)
    } else if (normalized.length >= 2) {
      liveNode.sessionCapture?.noteSessionSignal()
      liveNode.recentPrompts.push({
        text: normalized,
        submittedAt: now,
        ...(meta?.autoRecovery ? { autoRecovery: true } : {}),
      })
      liveNode.recentPrompts = liveNode.recentPrompts
        .filter((item) => now - item.submittedAt < SESSION_SWITCH_WINDOW_MS)
        .slice(-RECENT_PROMPT_LIMIT)
    }
    if (!liveNode.hasCapturedSessionSinceStart || liveNode.pendingSwitchAt > 0) {
      clearTimer(liveNode, 'promptProbeTimer')
      liveNode.promptProbeTimer = setTimeout(() => {
        liveNode.promptProbeTimer = null
        if (!isCurrentLiveNode(this.live, liveNode) || liveNode.userStopped) return
        if (!liveNode.hasCapturedSessionSinceStart || liveNode.pendingSwitchAt > 0) {
          liveNode.sessionCapture?.flushNow()
        }
      }, 900)
      liveNode.promptProbeTimer.unref?.()
    }
  }

  resolveInitialSessionId(node: AgentNode): string | null {
    const initialFromCmd = extractSessionIdFromCommand(node.startup_command)
    const initialSessionId = node.session_id?.trim() || initialFromCmd || null
    if (!node.session_id && initialFromCmd) {
      const claim = claimNodeSession(this.db, node.id, initialFromCmd)
      if (claim.ok && claim.changed) this.onNodesChanged(node.task_id)
      if (!claim.ok && claim.reason === 'claimed') {
        this.notifyClaimedHolder(node.id, initialFromCmd, claim.holder.name)
      }
    }
    return initialSessionId
  }

  startCapture(
    node: AgentNode,
    options: CaptureOverrides & {
      getLiveRef: () => LiveNode | null
      isActive: () => boolean
      trackModel: boolean
    }
  ): SessionCaptureHandle | null {
    const nodeId = node.id
    const isEntryActive = () => !options.signal.aborted && options.isActive()
    const initialModel = options.trackModel
      ? this.models.buildInitialModel(
          this.db,
          nodeId,
          node,
          options.initialSessionId?.trim() || null
        )
      : null
    return startSessionCapture({
      ...options,
      cwd: node.cwd,
      initialModel,
      getChildPid: () => options.getLiveRef()?.proc.pid,
      getOutput: () => {
        const entry = options.getLiveRef()
        return entry ? this.getOutput(entry) : ''
      },
      getOutputLength: () => options.getLiveRef()?.totalCharOffset ?? 0,
      isSessionClaimed: (sessionId) => this.isSessionClaimedByOther(nodeId, sessionId),
      shouldDeferNewSession: (candidate) =>
        this.shouldDeferSessionCandidate(nodeId, node.cwd, candidate),
      checkPeerLineage: (file) => this.inspectPeerLineage(nodeId, node.cwd, file),
      onClaimedCandidate: (sessionId) => this.notifyClaimedSession(nodeId, sessionId),
      hasResumeSignal: () => {
        const entry = options.getLiveRef()
        return Boolean(entry && entry.lastSessionSignalAt >= entry.startedAt)
      },
      hasModelCommandSignal: () => this.models.hasModelCommandSignal(nodeId),
      onCapture: (sessionId, file) => {
        if (isEntryActive())
          this.handleSessionCapture(nodeId, node.cwd, sessionId, file, options.getLiveRef)
      },
      onModelDetected: options.trackModel
        ? (model, meta) => {
            if (!isEntryActive()) return
            const current = this.db.getNode(nodeId)
            if (!current) return
            this.models.recordDetected(
              nodeId,
              options.getLiveRef()?.boundSessionId ?? current.session_id,
              meta
            )
            if (current.detected_model === model && current.detected_model_source === 'session') {
              return
            }
            this.db.updateNode(nodeId, {
              detected_model: model,
              detected_model_source: 'session',
            })
            this.onNodesChanged(current.task_id)
          }
        : undefined,
    })
  }

  private handleSessionCapture(
    nodeId: string,
    cwd: string,
    sessionId: string,
    file: string | undefined,
    getLiveRef: () => LiveNode | null
  ): void {
    const claim = claimNodeSession(this.db, nodeId, sessionId)
    if (!claim.ok) {
      if (claim.reason === 'claimed') {
        this.notifyClaimedHolder(nodeId, sessionId, claim.holder.name)
      }
      return
    }
    const entry = getLiveRef()
    const target = entry ?? this.provisional.get(nodeId)
    if (target) {
      const changed = target.boundSessionId !== sessionId
      target.boundSessionId = sessionId
      if (file) target.boundFile = file
      target.boundAt = Date.now()
      target.hasCapturedSessionSinceStart = true
      if (changed && entry) entry.pendingSwitchAt = 0
    }
    if (claim.changed) {
      const current = this.db.getNode(nodeId)
      if (current) {
        this.dropStaleSessionModel(nodeId, current, sessionId)
        this.onNodesChanged(current.task_id)
      }
    }
    this.wakeUncapturedSameCwdPeers(nodeId, cwd)
  }

  private dropStaleSessionModel(nodeId: string, node: AgentNode, nextSessionId: string): void {
    this.models.dropStale(this.db, nodeId, node, nextSessionId)
  }

  private isSessionClaimedByOther(nodeId: string, sessionId: string): boolean {
    return this.claims.isClaimedByOther(nodeId, sessionId)
  }

  private notifyClaimedSession(nodeId: string, sessionId: string): void {
    this.claims.notifyClaimedSession(nodeId, sessionId)
  }

  private notifyClaimedHolder(nodeId: string, sessionId: string, holderName: string): void {
    this.claims.notifyClaimedHolder(nodeId, sessionId, holderName)
  }

  private wakeUncapturedSameCwdPeers(selfNodeId: string, cwd: string): void {
    const cwdKey = normalizeCwdKey(cwd)
    for (const [peerId, peer] of this.live.entries()) {
      if (peerId === selfNodeId || peer.userStopped || peer.disposed) continue
      if (peer.hasCapturedSessionSinceStart || !peer.capabilities?.resume_args) continue
      const peerNode = this.db.getNode(peerId)
      if (peerNode && normalizeCwdKey(peerNode.cwd) === cwdKey) peer.sessionCapture?.flushNow()
    }
  }

  private *peerLineageSubjects(selfNodeId: string): Generator<PeerLineageSubject> {
    for (const [peerId, peer] of this.live.entries()) {
      if (peerId === selfNodeId || peer.userStopped || peer.disposed) continue
      const peerNode = this.db.getNode(peerId)
      if (!peerNode) continue
      yield {
        state: toSessionPeerState(peer, peer.capabilities?.brand ?? 'generic'),
        cwd: peerNode.cwd,
        boundFile: peer.boundFile,
        active: true,
        flushNow: () => peer.sessionCapture?.flushNow(),
      }
    }
    for (const [peerId, peer] of this.provisional.entries()) {
      if (peerId === selfNodeId || this.live.has(peerId)) continue
      yield {
        state: peer,
        cwd: peer.cwd,
        boundFile: peer.boundFile ?? null,
        active: true,
        flushNow: peer.flushNow,
      }
    }
  }

  private selfSubject(
    nodeId: string
  ): { state: SessionPeerState; boundFile: string | null } | null {
    const live = this.live.get(nodeId)
    if (live) {
      return {
        state: toSessionPeerState(live, live.capabilities?.brand ?? 'generic'),
        boundFile: live.boundFile,
      }
    }
    const provisional = this.provisional.get(nodeId)
    if (!provisional) return null
    return { state: provisional, boundFile: provisional.boundFile ?? null }
  }

  private inspectPeerLineage(selfNodeId: string, cwd: string, candidateFile: string) {
    const self = this.selfSubject(selfNodeId)
    if (!self) return { peerLineageMatch: false, sharedLineageMatch: false }
    const subject: PeerLineageSubject = { ...self, cwd, active: true }
    return this.peerLineage(subject, this.peerLineageSubjects(selfNodeId), candidateFile)
  }

  private shouldDeferSessionCandidate(
    nodeId: string,
    cwd: string,
    candidate: SessionCaptureCandidate
  ): boolean {
    const self = this.selfSubject(nodeId)
    if (!self) return false
    const brand = self.state.brand
    const cwdKey = normalizeCwdKey(cwd)
    const peers: SessionPeerState[] = []
    const pushPeer = (peer: SessionPeerState, peerCwd: string, peerBrand: string) => {
      if (peerBrand !== brand || normalizeCwdKey(peerCwd) !== cwdKey) return
      peers.push(peer)
    }
    for (const [peerId, peer] of this.live.entries()) {
      if (peerId === nodeId || peer.userStopped || !peer.capabilities) continue
      const peerNode = this.db.getNode(peerId)
      if (peerNode) {
        pushPeer(
          toSessionPeerState(peer, brand),
          peerNode.cwd,
          peer.capabilities.brand ?? 'generic'
        )
      }
    }
    for (const [peerId, peer] of this.provisional.entries()) {
      if (peerId === nodeId || this.live.has(peerId)) continue
      pushPeer(peer, peer.cwd, peer.brand)
    }
    return shouldDeferSameCwdSessionCandidate(self.state, peers, candidate)
  }

  needsSameCwdStartupLock(node: AgentNode, launch?: ResolvedLaunch): boolean {
    return this.startupLock.needsLock(node, launch)
  }

  async withSameCwdStartupLock<T>(nodeId: string, cwd: string, run: () => Promise<T>): Promise<T> {
    return this.startupLock.run(nodeId, cwd, run)
  }

  stop(liveNode: LiveNode, finalFlush = false): void {
    clearTimer(liveNode, 'sessionFlushTimer')
    clearTimer(liveNode, 'promptProbeTimer')
    liveNode.sessionCapture?.stop(finalFlush)
    liveNode.abortCapture.abort()
  }
}
