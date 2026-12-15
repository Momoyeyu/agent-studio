import { normalizeSessionPromptText } from '../shared/session-prompts.ts'
import { stripTerminalInputControls } from '../shared/terminal.ts'
import type { AgentNode, PresetCapabilities, ResolvedLaunch } from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { claimNodeSession, findActiveSessionHolder } from './db-session-guard.ts'
import { staticModelFields } from './model-discovery.ts'
import {
  clearTimer,
  isCurrentLiveNode,
  type LiveNode,
  type LiveNodeLookup,
  SESSION_SWITCH_WINDOW_MS,
} from './pty-types.ts'
import {
  isPeerExpectingSession,
  type SessionPeerState,
  shouldDeferSameCwdSessionCandidate,
  shouldYieldLineageToPeer,
  toSessionPeerState,
} from './session-arbitration.ts'
import { createClaudeLineageTracker } from './session-capture/claude.ts'
import {
  extractSessionIdFromCommand,
  type SessionCaptureCandidate,
  type SessionCaptureHandle,
  type SessionCaptureInput,
  startSessionCapture,
} from './session-capture.ts'
import { normalizeCwdKey, SameCwdStartupLock } from './session-startup-lock.ts'

const SESSION_SIGNAL_FLUSH_MS = 350
const RECENT_PROMPT_LIMIT = 6
const MAX_PROMPT_DRAFT_CHARS = 16384
const CLAIM_NOTICE_DEDUPE_MS = 60_000

export interface ProvisionalSessionPeer extends SessionPeerState {
  cwd: string
  capabilities: PresetCapabilities | null
  pinnedInitialSession?: boolean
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
  | 'onCapture'
  | 'onModelDetected'
>

export class SessionBindingArbiter {
  private readonly provisional = new Map<string, ProvisionalSessionPeer>()
  private readonly startupLock: SameCwdStartupLock
  private readonly peerLineage = createClaudeLineageTracker()
  private readonly claimNotices = new Map<string, number>()
  private readonly modelSessionIds = new Map<string, string>()

  constructor(
    private readonly db: StudioDb,
    private readonly live: LiveNodeLookup,
    private readonly getOutput: (entry: LiveNode) => string,
    private readonly onNodesChanged: (taskId: string) => void,
    private readonly onNotice?: (node: AgentNode, text: string) => void
  ) {
    this.startupLock = new SameCwdStartupLock(db, live, () => this.provisional.values())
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
    if (rawText.trimStart().startsWith('/') || normalized.startsWith('/')) {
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
    return startSessionCapture({
      ...options,
      cwd: node.cwd,
      getChildPid: () => options.getLiveRef()?.proc.pid,
      getOutput: () => {
        const entry = options.getLiveRef()
        return entry ? this.getOutput(entry) : ''
      },
      getOutputLength: () => options.getLiveRef()?.totalCharOffset ?? 0,
      isSessionClaimed: (sessionId) => this.isSessionClaimedByOther(nodeId, sessionId),
      shouldDeferNewSession: (candidate) =>
        this.shouldDeferSessionCandidate(nodeId, node.cwd, candidate),
      checkPeerLineage: (file) => this.checkPeerLineage(nodeId, node.cwd, file),
      onClaimedCandidate: (sessionId) => this.notifyClaimedSession(nodeId, sessionId),
      hasResumeSignal: () => {
        const entry = options.getLiveRef()
        return Boolean(entry && entry.lastSessionSignalAt >= entry.startedAt)
      },
      onCapture: (sessionId, file) => {
        if (!isEntryActive()) return
        const claim = claimNodeSession(this.db, nodeId, sessionId)
        if (!claim.ok) {
          if (claim.reason === 'claimed') {
            this.notifyClaimedHolder(nodeId, sessionId, claim.holder.name)
          }
          return
        }
        const entry = options.getLiveRef()
        if (entry) {
          const changed = entry.boundSessionId !== sessionId
          entry.boundSessionId = sessionId
          if (file) entry.boundFile = file
          entry.boundAt = Date.now()
          entry.hasCapturedSessionSinceStart = true
          if (changed) entry.pendingSwitchAt = 0
        }
        if (claim.changed) {
          const current = this.db.getNode(nodeId)
          if (current) {
            this.dropStaleSessionModel(nodeId, current, sessionId)
            this.onNodesChanged(current.task_id)
          }
        }
        this.wakeUncapturedSameCwdPeers(nodeId, node.cwd)
      },
      onModelDetected: options.trackModel
        ? (model) => {
            if (!isEntryActive()) return
            const current = this.db.getNode(nodeId)
            if (!current) return
            const sessionId = options.getLiveRef()?.boundSessionId ?? current.session_id
            if (sessionId) this.modelSessionIds.set(nodeId, sessionId)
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

  private dropStaleSessionModel(nodeId: string, node: AgentNode, nextSessionId: string): void {
    if (node.detected_model_source !== 'session') return
    const ownerSession = this.modelSessionIds.get(nodeId) ?? node.session_id?.trim()
    if (ownerSession && ownerSession === nextSessionId) {
      this.modelSessionIds.set(nodeId, nextSessionId)
      return
    }
    this.modelSessionIds.delete(nodeId)
    this.db.updateNode(nodeId, staticModelFields(this.db, node))
  }

  private isSessionClaimedByOther(nodeId: string, sessionId: string): boolean {
    for (const [otherId, other] of this.live.entries()) {
      if (otherId !== nodeId && other.boundSessionId === sessionId) return true
    }
    if (findActiveSessionHolder(this.db, sessionId, nodeId)) return true
    const node = this.db.getNode(nodeId)
    if (!node) return false
    const cwdKey = normalizeCwdKey(node.cwd)
    const sharesScope = (peerTaskId: string | undefined, peerCwd: string) =>
      peerTaskId === node.task_id || normalizeCwdKey(peerCwd) === cwdKey
    const now = Date.now()
    for (const [otherId, other] of this.live.entries()) {
      if (otherId === nodeId || other.userStopped || other.disposed) continue
      const peerNode = this.db.getNode(otherId)
      if (!peerNode || !sharesScope(peerNode.task_id, peerNode.cwd)) continue
      const peerState = toSessionPeerState(other, other.capabilities?.brand ?? 'generic')
      if (isPeerExpectingSession(peerState, sessionId, now)) return true
    }
    for (const [otherId, other] of this.provisional.entries()) {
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

  private notifyClaimedSession(nodeId: string, sessionId: string): void {
    let holderName = findActiveSessionHolder(this.db, sessionId, nodeId)?.name ?? null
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

  private notifyClaimedHolder(nodeId: string, sessionId: string, holderName: string): void {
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

  private wakeUncapturedSameCwdPeers(selfNodeId: string, cwd: string): void {
    const cwdKey = normalizeCwdKey(cwd)
    for (const [peerId, peer] of this.live.entries()) {
      if (peerId === selfNodeId || peer.userStopped || peer.disposed) continue
      if (peer.hasCapturedSessionSinceStart || !peer.capabilities?.resume_args) continue
      const peerNode = this.db.getNode(peerId)
      if (peerNode && normalizeCwdKey(peerNode.cwd) === cwdKey) peer.sessionCapture?.flushNow()
    }
  }

  private checkPeerLineage(selfNodeId: string, cwd: string, candidateFile: string): boolean {
    const self = this.live.get(selfNodeId)
    if (!self) return false
    const now = Date.now()
    const cwdKey = normalizeCwdKey(cwd)
    const selfState = toSessionPeerState(self, self.capabilities?.brand ?? 'generic')
    const selfLineageMatch = Boolean(
      self.boundFile && this.peerLineage.matches(self.boundFile, candidateFile, cwdKey)
    )
    for (const [peerId, peer] of this.live.entries()) {
      if (peerId === selfNodeId || peer.userStopped || peer.disposed) continue
      if ((peer.capabilities?.brand ?? 'generic') !== 'claude') continue
      if (!peer.boundSessionId || !peer.boundFile) continue
      const peerNode = this.db.getNode(peerId)
      if (!peerNode || normalizeCwdKey(peerNode.cwd) !== cwdKey) continue
      if (!this.peerLineage.matches(peer.boundFile, candidateFile, cwdKey)) continue
      if (
        !shouldYieldLineageToPeer(
          selfState,
          toSessionPeerState(peer, 'claude'),
          selfLineageMatch,
          now
        )
      ) {
        continue
      }
      // Wake the rightful owner so it binds its own continuation on this tick.
      peer.sessionCapture?.flushNow()
      return true
    }
    return false
  }

  private shouldDeferSessionCandidate(
    nodeId: string,
    cwd: string,
    candidate: SessionCaptureCandidate
  ): boolean {
    const self = this.live.get(nodeId)
    if (!self) return false
    const brand = self.capabilities?.brand ?? 'generic'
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
    return shouldDeferSameCwdSessionCandidate(toSessionPeerState(self, brand), peers, candidate)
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
