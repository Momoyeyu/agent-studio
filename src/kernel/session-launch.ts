import type { AgentNode, ResolvedLaunch } from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { markSessionSegmentMaterialized, syncBoundSessionSegment } from './db-session-segments.ts'
import { refreshStaticNodeModel } from './model-discovery.ts'
import { resolveSessionCapturePreset } from './presets.ts'
import type { IncarnationGuard } from './pty-lifecycle.ts'
import { isCurrentLiveNode, type LiveNode, type LiveNodeLookup } from './pty-types.ts'
import type { ProvisionalSessionPeer, SessionBindingArbiter } from './session-binding.ts'
import { closeForeignOpenSegments } from './session-conflict.ts'
import { hasSessionTranscriptOnDisk } from './session-resume-guard.ts'
import { launchPinsSession } from './session-startup-lock.ts'

const missingTranscriptNotice = (
  db: StudioDb,
  node: AgentNode,
  launch: ResolvedLaunch
): string | null => {
  const tracked = node.session_id?.trim()
  if (
    !tracked ||
    !launch.capabilities?.resume_args ||
    hasSessionTranscriptOnDisk(db, node, launch.brand, tracked)
  ) {
    return null
  }
  return launch.freshSessionId === tracked
    ? '原会话记录文件未找到，已沿用原会话 ID 开启新会话'
    : '原会话记录文件未找到，已开启新会话'
}

export interface SessionLaunchDeps {
  db: StudioDb
  sessions: SessionBindingArbiter
  liveNodes: LiveNodeLookup
  onNodesChanged: (taskId: string) => void
}

export const prepareSessionLaunch = (
  deps: SessionLaunchDeps,
  node: AgentNode,
  launch: ResolvedLaunch,
  liveRef: { current: LiveNode | null },
  guard: IncarnationGuard,
  options?: { excludeSessionIds?: string[] }
) => {
  const { db, sessions, liveNodes, onNodesChanged } = deps
  // Resolve preset (or synthetic wrapper preset from startup_command) so session capture can
  // discover wrapper-isolated homes such as harness config dirs.
  const presets = db.listPresets()
  const preset = resolveSessionCapturePreset(db, node, launch.brand, presets)
  const initialSessionId = sessions.resolveInitialSessionId(node)
  closeForeignOpenSegments(db.db, node.id)
  if (initialSessionId && hasSessionTranscriptOnDisk(db, node, launch.brand, initialSessionId)) {
    syncBoundSessionSegment(db.db, node.id, initialSessionId, node.status)
    markSessionSegmentMaterialized(db.db, node.id, initialSessionId)
  }
  if (refreshStaticNodeModel(db, node, Boolean(initialSessionId), presets)) {
    onNodesChanged(node.task_id)
  }
  const pinnedInitialSession = initialSessionId
    ? launchPinsSession(db, node, initialSessionId, launch)
    : false
  const startedAt = Date.now()
  const abortCapture = new AbortController()
  // Snapshot pre-existing session files BEFORE spawning the PTY to eliminate startup races,
  // and keep tracking for the whole PTY lifetime so --resume forks and /clear update session_id.
  const sessionCapture = sessions.startCapture(node, {
    spec: launch.capabilities?.session_capture,
    brand: launch.brand,
    preset,
    startedAt,
    initialSessionId,
    expectedInitialSessionId: launch.freshSessionId ?? null,
    signal: abortCapture.signal,
    excludeSessionIds: options?.excludeSessionIds,
    getLiveRef: () => liveRef.current,
    isActive: () =>
      liveRef.current ? isCurrentLiveNode(liveNodes, liveRef.current) : guard.isCurrent(),
    trackModel: true,
  })
  const initialBoundFile = sessionCapture?.initialBoundFile ?? null
  const launchNotice = missingTranscriptNotice(db, node, launch)
  const provisionalPeer: ProvisionalSessionPeer = {
    nodeId: node.id,
    cwd: node.cwd,
    capabilities: launch.capabilities,
    brand: launch.brand,
    startedAt,
    boundSessionId: initialSessionId,
    boundFile: initialBoundFile,
    boundAt: startedAt,
    hasCapturedSessionSinceStart: false,
    lastSessionSignalAt: 0,
    expectedInitialSessionId: launch.freshSessionId ?? null,
    pinnedInitialSession,
    flushNow: () => sessionCapture?.flushNow(),
  }
  const releaseProvisional = sessions.registerProvisionalPeer(provisionalPeer)
  return {
    startedAt,
    initialSessionId,
    initialBoundFile,
    launchNotice,
    provisionalPeer,
    pinnedInitialSession,
    abortCapture,
    sessionCapture,
    releaseProvisional,
    abort: () => {
      releaseProvisional()
      sessionCapture?.stop(false)
      abortCapture.abort()
    },
  }
}
