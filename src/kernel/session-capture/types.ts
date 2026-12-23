import type { CommandPreset, SessionCaptureSpec } from '../../shared/types.ts'

export interface PeerLineageVerdict {
  peerLineageMatch: boolean
  sharedLineageMatch: boolean
}

export interface SessionCaptureCandidate {
  id: string
  mtimeMs: number
  lineageMatch?: boolean
  peerLineageMatch?: boolean
  sharedLineageMatch?: boolean
  parentId?: string | null
  userPrompts?: string[]
  ambiguousBatch?: boolean
  filenameOnly?: boolean
  source?: 'stdout' | 'file' | 'registry'
}

export interface InitialSessionModel {
  sessionId: string
  model: string
  switchedAt: number
}

export interface DetectedModelMeta {
  explicit?: boolean
  /** Confirms a `/model` submitted in Studio during this run; authorizes updating `node.model`. */
  confirmed?: boolean
  switchedAt?: number
}

/** A `/model` command observed in the live PTY, within the confirmation window. */
export interface ModelCommandRequest {
  /** Requested model token (`/model X`); `null` for a bare picker or flag-only command. */
  model: string | null
  /** Bare `/model`, which opens an interactive picker. */
  picker: boolean
  at: number
}

export interface SessionCaptureInput {
  spec: SessionCaptureSpec | undefined
  brand?: string
  preset?: Pick<CommandPreset, 'id' | 'base_preset_id' | 'command' | 'args' | 'env'> | null
  cwd: string
  startedAt: number
  initialSessionId?: string | null
  initialModel?: InitialSessionModel | null
  expectedInitialSessionId?: string | null
  getChildPid?: () => number | null | undefined
  getOutput: () => string
  getOutputLength?: () => number
  getOutputSince?: (charOffset: number) => string
  signal: AbortSignal
  onProbeStart?: () => void
  onCapture: (sessionId: string, file?: string) => void
  timeoutMs?: number
  excludeSessionIds?: Iterable<string>
  isSessionClaimed?: (sessionId: string) => boolean
  shouldDeferNewSession?: (candidate: SessionCaptureCandidate) => boolean
  checkPeerLineage?: (file: string, id: string, mtimeMs: number) => PeerLineageVerdict
  onClaimedCandidate?: (sessionId: string) => void
  hasResumeSignal?: () => boolean
  hasModelCommandSignal?: () => boolean
  getModelCommandRequest?: () => ModelCommandRequest | null
  clearModelCommandRequest?: () => void
  onModelDetected?: (model: string, meta?: DetectedModelMeta) => void
}

export interface SessionCaptureHandle {
  readonly boundFile: string | null
  flushNow: () => string | null
  noteOutput: () => void
  noteSessionSignal: () => void
  stop: (finalFlush?: boolean) => void
  done: Promise<void>
}

export interface LocateSessionTranscriptsInput {
  brand?: string
  preset?: Pick<CommandPreset, 'id' | 'base_preset_id' | 'command' | 'args' | 'env'> | null
  cwd: string
  sessionId: string | null | undefined
  baseHome?: string
}

export interface SessionFileMeta {
  id: string | null
  cwd: string | null
  parentId: string | null
  projectHash?: string | null
  isSubagent: boolean
  pending: boolean
}

export interface SessionProbeHooks {
  startedAt: number
  cwd: string
  normalizedCwd: string
  isUnavailable: (id: string) => boolean
  isStaleCandidate: (id: string, mtimeMs: number) => boolean
  shouldDeferNewSession?: (candidate: SessionCaptureCandidate) => boolean
  checkPeerLineage?: (file: string, id: string, mtimeMs: number) => PeerLineageVerdict
  onClaimedCandidate?: (sessionId: string) => void
  hasResumeSignal?: () => boolean
  noteBoundFile?: (file: string, mtimeMs: number) => void
  getChildPid?: () => number | null | undefined
  emit: (id: string, file?: string, mtimeMs?: number) => string | null
}

export interface TranscriptSink {
  found: string[]
  addFile: (path: string) => void
  addGlob: (pattern: string) => void
}
