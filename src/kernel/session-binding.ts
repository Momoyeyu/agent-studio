import { normalizeSessionPromptText } from '../shared/session-prompts.ts'
import type { AgentNode, PresetCapabilities, ResolvedLaunch } from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { claimNodeSession } from './db-session-guard.ts'
import { markSessionSegmentMaterialized } from './db-session-segments.ts'
import type { PtyLifecycle } from './pty-lifecycle.ts'
import {
  clearTimer,
  isCurrentLiveNode,
  isPendingSessionSwitch,
  type LiveNode,
  type LiveNodeLookup,
  SESSION_SWITCH_WINDOW_MS,
} from './pty-types.ts'
import {
  collectDbSameCwdPeers,
  isSessionSwitchCommand,
  type SessionPeerState,
  shouldDeferSameCwdSessionCandidate,
  toSessionPeerState,
} from './session-arbitration.ts'
import { normalizePathKey } from './session-capture/fs.ts'
import {
  extractSessionIdFromCommand,
  type SessionCaptureCandidate,
  type SessionCaptureHandle,
  type SessionCaptureInput,
  startSessionCapture,
} from './session-capture.ts'
import { SessionClaimGuard } from './session-claim-guard.ts'
import { closeForeignOpenSegments } from './session-conflict.ts'
import {
  confirmedNodeModel,
  parseModelCommandLine,
  SessionModelTracker,
} from './session-model-tracker.ts'
import { createPeerLineageInspector, type PeerLineageSubject } from './session-peer-lineage.ts'
import { SameCwdStartupLock } from './session-startup-lock.ts'

const SESSION_SIGNAL_FLUSH_MS = 350
const RECENT_PROMPT_LIMIT = 6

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
  | 'getOutputSince'
  | 'isSessionClaimed'
  | 'onProbeStart'
  | 'shouldDeferNewSession'
  | 'checkPeerLineage'
  | 'onClaimedCandidate'
  | 'hasResumeSignal'
  | 'hasModelCommandSignal'
  | 'getModelCommandRequest'
  | 'clearModelCommandRequest'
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
  private readonly probeExpectations = new Map<string, string | null>()

  constructor(
    private readonly db: StudioDb,
    private readonly live: LiveNodeLookup,
    private readonly getOutput: (entry: LiveNode) => string,
    private readonly onNodesChanged: (taskId: string) => void,
    onNotice?: (node: AgentNode, text: string) => void,
    private readonly lifecycle?: Pick<PtyLifecycle, 'isShuttingDown' | 'startingNodeIds'>,
    private readonly getOutputSince?: (entry: LiveNode, charOffset: number) => string
  ) {
    const provisionalPeers = () => this.provisional.values()
    const getStarting = () => this.lifecycle?.startingNodeIds() ?? []
    this.startupLock = new SameCwdStartupLock(db, live, provisionalPeers, getStarting)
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
    closeForeignOpenSegments(this.db.db, nodeId)
  }

  hasProvisionalPeer(nodeId: string): boolean {
    return this.provisional.has(nodeId)
  }

  noteSessionProbe(liveNode: LiveNode): void {
    liveNode.sessionCapture?.noteSessionSignal()
    clearTimer(liveNode, 'sessionFlushTimer')
    liveNode.sessionFlushTimer = setTimeout(() => {
      liveNode.sessionFlushTimer = null
      if (!isCurrentLiveNode(this.live, liveNode) || liveNode.userStopped) return
      liveNode.sessionCapture?.flushNow()
    }, SESSION_SIGNAL_FLUSH_MS)
    liveNode.sessionFlushTimer.unref?.()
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
    if (normalized.startsWith('/')) {
      const command = normalized.slice(1).split(' ', 1)[0] ?? ''
      const modelCommand = parseModelCommandLine(normalized)
      if (modelCommand) this.models.noteModelCommand(liveNode.nodeId, modelCommand, now)
      if (isSessionSwitchCommand(liveNode.capabilities?.brand, command)) {
        liveNode.lastSessionSignalAt = now
        liveNode.pendingSwitchAt = now
      }
      this.noteSessionProbe(liveNode)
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
    const needsProbe = () =>
      !liveNode.hasCapturedSessionSinceStart || isPendingSessionSwitch(liveNode.pendingSwitchAt)
    if (!needsProbe()) return
    clearTimer(liveNode, 'promptProbeTimer')
    liveNode.promptProbeTimer = setTimeout(() => {
      liveNode.promptProbeTimer = null
      if (!isCurrentLiveNode(this.live, liveNode) || liveNode.userStopped) return
      if (needsProbe()) liveNode.sessionCapture?.flushNow()
    }, 900)
    liveNode.promptProbeTimer.unref?.()
  }

  resolveInitialSessionId(node: AgentNode): string | null {
    const initialFromCmd = extractSessionIdFromCommand(node.startup_command)
    const initialSessionId = node.session_id?.trim() || initialFromCmd || null
    if (!node.session_id && initialFromCmd) {
      const claim = claimNodeSession(this.db, node.id, initialFromCmd)
      if (claim.ok && claim.changed) this.onNodesChanged(node.task_id)
      if (!claim.ok && claim.reason === 'claimed') {
        this.claims.notifyClaimedHolder(node.id, initialFromCmd, claim.holder.name)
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
    const isEntryActive = () =>
      !options.signal.aborted && !this.lifecycle?.isShuttingDown && options.isActive()
    const initialModel = options.trackModel
      ? this.models.buildInitialModel(this.db, node, options.initialSessionId?.trim() || null)
      : null
    const getOutputSince = this.getOutputSince
    return startSessionCapture({
      ...options,
      cwd: node.cwd,
      initialModel,
      onProbeStart: () => {
        this.probeExpectations.set(nodeId, this.db.getNode(nodeId)?.session_id ?? null)
      },
      getChildPid: () => options.getLiveRef()?.proc.pid,
      getOutput: () => {
        const entry = options.getLiveRef()
        return entry ? this.getOutput(entry) : ''
      },
      getOutputLength: () => options.getLiveRef()?.totalCharOffset ?? 0,
      getOutputSince: getOutputSince
        ? (charOffset) => {
            const entry = options.getLiveRef()
            return entry ? getOutputSince(entry, charOffset) : ''
          }
        : undefined,
      isSessionClaimed: (sessionId) => this.claims.isClaimedByOther(nodeId, sessionId),
      shouldDeferNewSession: (candidate) =>
        this.shouldDeferSessionCandidate(nodeId, node.cwd, candidate),
      checkPeerLineage: (file) => this.inspectPeerLineage(nodeId, node.cwd, file),
      onClaimedCandidate: (sessionId) => this.claims.notifyClaimedSession(nodeId, sessionId),
      hasResumeSignal: () => isPendingSessionSwitch(options.getLiveRef()?.pendingSwitchAt ?? 0),
      hasModelCommandSignal: () => this.models.hasModelCommandSignal(nodeId),
      getModelCommandRequest: () => this.models.modelCommandRequest(nodeId),
      clearModelCommandRequest: () => this.models.clearModelCommandRequest(nodeId),
      onCapture: (sessionId, file) => {
        if (isEntryActive())
          this.handleSessionCapture(nodeId, node.cwd, sessionId, file, options.getLiveRef)
      },
      onModelDetected: options.trackModel
        ? (model, meta) => {
            if (!isEntryActive()) return
            const current = this.db.getNode(nodeId)
            if (!current) return
            const detectedChanged =
              current.detected_model !== model || current.detected_model_source !== 'session'
            const nextModel = meta?.confirmed ? confirmedNodeModel(current, model) : undefined
            if (!detectedChanged && nextModel === undefined) return
            this.models.recordDetected(
              nodeId,
              options.getLiveRef()?.boundSessionId ?? current.session_id,
              meta
            )
            this.db.updateNode(nodeId, {
              detected_model: model,
              detected_model_source: 'session',
              ...(nextModel !== undefined ? { model: nextModel } : {}),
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
    // Freeze session binding once teardown starts: a stopping node must never adopt a new session.
    if (this.lifecycle?.isShuttingDown) return
    const entry = getLiveRef()
    if (entry && (entry.userStopped || entry.disposed)) return
    // Re-verify ownership synchronously right before the DB claim; candidate scanning may have
    // woken peers via lineage checks since the first isUnavailable check.
    if (this.claims.isClaimedByOther(nodeId, sessionId)) {
      this.claims.notifyClaimedSession(nodeId, sessionId)
      return
    }
    const claim = claimNodeSession(this.db, nodeId, sessionId, {
      autoCapture: true,
      expectedSessionId: this.probeExpectations.get(nodeId) ?? null,
    })
    if (!claim.ok) {
      if (claim.reason === 'claimed') {
        this.claims.notifyClaimedHolder(nodeId, sessionId, claim.holder.name)
      }
      return
    }
    markSessionSegmentMaterialized(this.db.db, nodeId, sessionId)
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
        this.models.dropStale(this.db, nodeId, current, sessionId)
        this.onNodesChanged(current.task_id)
      }
    }
    this.wakeUncapturedSameCwdPeers(nodeId, cwd)
  }

  private wakeUncapturedSameCwdPeers(selfNodeId: string, cwd: string): void {
    const cwdKey = normalizePathKey(cwd)
    for (const [peerId, peer] of this.live.entries()) {
      if (peerId === selfNodeId || peer.userStopped || peer.disposed) continue
      if (peer.hasCapturedSessionSinceStart || !peer.capabilities?.resume_args) continue
      const peerNode = this.db.getNode(peerId)
      if (peerNode && normalizePathKey(peerNode.cwd) === cwdKey) peer.sessionCapture?.flushNow()
    }
  }

  private *peerLineageSubjects(selfNodeId: string): Generator<PeerLineageSubject> {
    for (const [peerId, peer] of this.live.entries()) {
      if (peerId === selfNodeId || peer.disposed) continue
      const peerNode = this.db.getNode(peerId)
      if (!peerNode) continue
      yield {
        state: toSessionPeerState(peer, peer.capabilities?.brand ?? 'generic'),
        cwd: peerNode.cwd,
        boundFile: peer.boundFile,
        active: true,
        flushNow: peer.userStopped ? undefined : () => peer.sessionCapture?.flushNow(),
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
    const { brand } = self.state
    const cwdKey = normalizePathKey(cwd)
    const matches = (id: string, peerCwd: string, peerBrand?: string) =>
      id !== nodeId && (peerBrand ?? 'generic') === brand && normalizePathKey(peerCwd) === cwdKey
    const peers: SessionPeerState[] = []
    for (const [id, peer] of this.live.entries()) {
      const peerNode = peer.disposed ? undefined : this.db.getNode(id)
      if (peer.capabilities && peerNode && matches(id, peerNode.cwd, peer.capabilities.brand)) {
        peers.push(toSessionPeerState(peer, brand))
      }
    }
    for (const [id, peer] of this.provisional.entries()) {
      if (!this.live.has(id) && matches(id, peer.cwd, peer.brand)) peers.push(peer)
    }
    const dbPeers = collectDbSameCwdPeers(
      this.db,
      nodeId,
      cwd,
      brand,
      new Set(peers.map((p) => p.nodeId)),
      normalizePathKey
    )
    return shouldDeferSameCwdSessionCandidate(self.state, peers.concat(dbPeers), candidate)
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
    this.models.clearModelCommandRequest(liveNode.nodeId)
    liveNode.sessionCapture?.stop(finalFlush)
    liveNode.abortCapture.abort()
    closeForeignOpenSegments(this.db.db, liveNode.nodeId)
  }
}
