import type { AgentNode, ResolvedLaunch } from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import type { ResumeTargetOptions } from './launch-args.ts'
import { buildNodeLaunch, resolveSessionCapturePreset } from './presets.ts'
import { locateSessionTranscripts } from './session-capture/transcripts.ts'

export const hasSessionTranscriptOnDisk = (
  db: StudioDb,
  node: Pick<AgentNode, 'preset_id' | 'startup_command' | 'cwd'>,
  brand: string,
  sessionId: string
): boolean => {
  const trimmed = sessionId.trim()
  if (!trimmed) return false
  const preset = resolveSessionCapturePreset(db, node, brand)
  return (
    locateSessionTranscripts({
      brand,
      preset,
      cwd: node.cwd,
      sessionId: trimmed,
    }).length > 0
  )
}

export const buildLaunchWithTranscriptGuard = (
  db: StudioDb,
  node: AgentNode,
  options: ResumeTargetOptions = {}
): ResolvedLaunch =>
  buildNodeLaunch(db, node, {
    ...options,
    transcriptExists: (brand, sessionId) => hasSessionTranscriptOnDisk(db, node, brand, sessionId),
  })
