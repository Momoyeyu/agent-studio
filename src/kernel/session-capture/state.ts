import { homedir } from 'node:os'
import { resolveBrandForPreset, resolvePresetHomeRoots } from '../cli-roots.ts'
import { agyLastConversationFiles, readAgyLastConversationForCwd } from './agy.ts'
import {
  buildBrandGlobPatterns,
  listFilesMatching,
  normalizePathKey,
  sessionIdFromFile,
  statOrNull,
} from './fs.ts'
import { sessionIdForBoundFile } from './glob-probe.ts'
import { kimiCodeIndexFiles, snapshotKimiCodeIds } from './kimi.ts'
import { snapshotOpenCodeIds } from './opencode.ts'
import { isQwenSidecarOrRegistry, qwenRegistryFiles, readQwenRegistrySession } from './qwen.ts'
import type { SessionCaptureInput } from './types.ts'

export interface CaptureSetup {
  brand: string
  cwd: string
  normalizedCwd: string
  roots: string[]
  globPatterns: string[]
  agyLastFiles: string[]
  kimiIndexFiles: string[]
  presetEnv: Record<string, string> | undefined
  excludedIds: Set<string>
  seenFiles: Map<string, number>
  lastAgyLast: Map<string, string | null>
  lastQwenRegistry: Map<string, string | null>
  seenKimiIds: Set<string>
  seenOpenCodeIds: Set<string>
}

// Snapshot pre-existing session files and indexes synchronously BEFORE the child writes anything,
// so probes only accept sessions created or updated after startup.
export const prepareSessionCapture = (input: SessionCaptureInput): CaptureSetup => {
  const { spec, cwd } = input
  const brand = input.brand ?? resolveBrandForPreset(input.preset)
  const normalizedCwd = normalizePathKey(cwd)
  const roots = input.preset ? resolvePresetHomeRoots(input.preset, brand).roots : [homedir()]

  const globPatterns = buildBrandGlobPatterns(brand, spec, cwd, roots)
  const agyLastFiles = brand === 'agy' ? agyLastConversationFiles(roots) : []
  const kimiIndexFiles = brand === 'kimi' ? kimiCodeIndexFiles(roots) : []
  const presetEnv = input.preset?.env

  const excludedIds = new Set<string>()
  if (input.excludeSessionIds) {
    for (const rawId of input.excludeSessionIds) {
      const trimmed = rawId?.trim()
      if (trimmed) excludedIds.add(trimmed)
    }
  }

  const seenFiles = new Map<string, number>()
  for (const pat of globPatterns) {
    for (const file of listFilesMatching(pat, true)) {
      seenFiles.set(file, statOrNull(file)?.mtimeMs ?? Number.MAX_SAFE_INTEGER)
    }
  }
  const lastAgyLast = new Map<string, string | null>()
  for (const file of agyLastFiles) {
    lastAgyLast.set(file, readAgyLastConversationForCwd(file, normalizedCwd))
  }
  const lastQwenRegistry = new Map<string, string | null>()
  if (brand === 'qwen') {
    for (const file of qwenRegistryFiles(roots, true)) {
      lastQwenRegistry.set(file, readQwenRegistrySession(file, normalizedCwd)?.sessionId ?? null)
    }
  }
  const seenKimiIds = brand === 'kimi' ? snapshotKimiCodeIds(kimiIndexFiles) : new Set<string>()
  const seenOpenCodeIds =
    brand === 'opencode' ? snapshotOpenCodeIds(roots, presetEnv) : new Set<string>()
  for (const id of excludedIds) {
    seenKimiIds.add(id)
    seenOpenCodeIds.add(id)
  }

  return {
    brand,
    cwd,
    normalizedCwd,
    roots,
    globPatterns,
    agyLastFiles,
    kimiIndexFiles,
    presetEnv,
    excludedIds,
    seenFiles,
    lastAgyLast,
    lastQwenRegistry,
    seenKimiIds,
    seenOpenCodeIds,
  }
}

export class SessionBindingState {
  captured: string | null
  boundFile: string | null = null
  boundFileMtimeMs: number
  private readonly abandonedIds = new Map<string, number>()

  constructor(
    private readonly input: SessionCaptureInput,
    private readonly setup: CaptureSetup
  ) {
    this.captured = input.initialSessionId?.trim() || null
    this.boundFileMtimeMs = input.startedAt
    if (this.captured) {
      this.abandonedIds.set(this.captured, input.startedAt - 2000)
      this.locateInitialBoundFile()
    }
  }

  private locateInitialBoundFile() {
    const { brand, seenFiles } = this.setup
    // Standard rollout filenames already carry the session UUID; only read file headers
    // when no filename matches (e.g. wrapper/custom names). Prefer the newest rollout
    // when a logical thread spans multiple physical files (e.g. Codex rollouts).
    let bestFile: string | null = null
    let bestMtime = -1
    for (const [file, seenMtime] of seenFiles) {
      if (brand === 'qwen' && isQwenSidecarOrRegistry(file)) continue
      const matches =
        (brand !== 'codex' && sessionIdFromFile(file) === this.captured) ||
        sessionIdForBoundFile(brand, file) === this.captured
      if (matches && seenMtime > bestMtime) {
        bestFile = file
        bestMtime = seenMtime
      }
    }
    if (bestFile) {
      const st = statOrNull(bestFile)
      if (st) {
        this.boundFileMtimeMs = st.mtimeMs
        this.boundFile = bestFile
      }
    }
  }

  isUnavailable = (sessionId: string): boolean =>
    this.setup.excludedIds.has(sessionId) ||
    sessionId === this.captured ||
    Boolean(this.input.isSessionClaimed?.(sessionId))

  isStaleCandidate = (sessionId: string, mtimeMs: number): boolean => {
    const abandonedAt = this.abandonedIds.get(sessionId)
    if (abandonedAt !== undefined && mtimeMs <= abandonedAt + 1000) return true
    return Boolean(this.captured && mtimeMs < this.boundFileMtimeMs - 2000)
  }

  emit = (sessionId: string, file?: string, mtimeMs?: number): string | null => {
    const trimmed = sessionId.trim()
    if (!trimmed || this.isUnavailable(trimmed)) return null
    const at = mtimeMs ?? Date.now()
    if (this.captured && this.captured !== trimmed) this.abandonedIds.set(this.captured, at)
    this.captured = trimmed
    if (file) {
      this.boundFile = file
      this.boundFileMtimeMs = Math.max(mtimeMs ?? Date.now(), this.boundFileMtimeMs - 1000)
    } else {
      this.boundFileMtimeMs = Math.max(this.boundFileMtimeMs, at)
    }
    this.input.onCapture(trimmed, file ?? this.boundFile ?? undefined)
    return trimmed
  }

  noteBoundFile = (file: string, mtimeMs: number): void => {
    if (this.boundFile === file || (this.boundFile && mtimeMs < this.boundFileMtimeMs)) return
    this.boundFile = file
    this.boundFileMtimeMs = mtimeMs
  }

  touchBoundFile(boundStat: ReturnType<typeof statOrNull>) {
    if (!this.boundFile) return
    const st = boundStat ?? statOrNull(this.boundFile)
    if (st) this.boundFileMtimeMs = Math.max(this.boundFileMtimeMs, st.mtimeMs)
  }
}
