import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { extractSessionUserPrompts } from '../../shared/session-prompts.ts'
import { isAgyConversationInternal } from './agy.ts'
import type { ClaudeLineageTracker } from './claude.ts'
import { codexSessionIdForFile, readCodexSessionMeta } from './codex.ts'
import { listFilesMatching, sessionIdFromFile } from './fs.ts'
import { chatFileMatchesProject, readChatSessionMeta } from './gemini.ts'
import { readKimiSessionDirAndCwd } from './kimi.ts'
import { isQwenSidecarOrRegistry } from './qwen.ts'
import type { SessionCaptureCandidate, SessionFileMeta, SessionProbeHooks } from './types.ts'

const PROMPT_SAMPLE_HEAD_BYTES = 98304
const PROMPT_SAMPLE_TAIL_BYTES = 65536
const PROMPT_SAMPLE_MAX_FILE_BYTES = 4 * 1024 * 1024

const readSessionPromptSample = (file: string, brand: string): string[] => {
  if (brand === 'opencode' || brand === 'agy') return []
  const isJsonDocument = file.endsWith('.json') && !file.endsWith('state.json')
  let fd: number | null = null
  try {
    fd = openSync(file, 'r')
    const size = fstatSync(fd).size
    if (size <= 0 || size > PROMPT_SAMPLE_MAX_FILE_BYTES) return []
    if (isJsonDocument) {
      const buf = Buffer.alloc(Math.min(size, 262144))
      const bytesRead = readSync(fd, buf, 0, buf.length, 0)
      return extractSessionUserPrompts(brand, buf.subarray(0, bytesRead).toString('utf8'), true)
    }
    const headLen = Math.min(size, PROMPT_SAMPLE_HEAD_BYTES)
    const headBuf = Buffer.alloc(headLen)
    const headRead = readSync(fd, headBuf, 0, headLen, 0)
    const headPrompts = extractSessionUserPrompts(
      brand,
      headBuf.subarray(0, headRead).toString('utf8'),
      false
    )
    if (size <= PROMPT_SAMPLE_HEAD_BYTES) return headPrompts

    // Resumed sessions carry their opening prompts in the head and the latest recovery / user
    // prompt in the tail; sample both so either end can prove ownership.
    const tailLen = Math.min(size - PROMPT_SAMPLE_HEAD_BYTES, PROMPT_SAMPLE_TAIL_BYTES)
    const tailBuf = Buffer.alloc(tailLen)
    const tailRead = readSync(fd, tailBuf, 0, tailLen, size - tailLen)
    const tailText = tailBuf.subarray(0, tailRead).toString('utf8')
    const firstNewline = tailText.indexOf('\n')
    const tailPrompts = extractSessionUserPrompts(
      brand,
      firstNewline >= 0 ? tailText.slice(firstNewline + 1) : tailText,
      false
    )
    return [...new Set([...headPrompts, ...tailPrompts])]
  } catch {
    return []
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

export const sessionIdForBoundFile = (brand: string, file: string): string => {
  if (brand === 'kimi') return readKimiSessionDirAndCwd(file).id
  if (brand === 'codex') return codexSessionIdForFile(file)
  if (brand === 'gemini' || brand === 'qwen') {
    return readChatSessionMeta(file).id ?? sessionIdFromFile(file)
  }
  return sessionIdFromFile(file)
}

export const createPromptSampler = (brand: string, enabled: boolean) => {
  const cache = new Map<string, { key: string; prompts: string[] }>()
  return (file: string, mtimeMs: number): string[] => {
    if (!enabled) return []
    let size = 0
    try {
      size = statSync(file).size
    } catch {
      return []
    }
    const key = `${mtimeMs}:${size}`
    const cached = cache.get(file)
    if (cached && cached.key === key) return cached.prompts
    const prompts = readSessionPromptSample(file, brand)
    if (cache.size > 128) cache.clear()
    cache.set(file, { key, prompts })
    return prompts
  }
}

type FileInspection =
  | { kind: 'retry' }
  | { kind: 'skip' }
  | { kind: 'candidate'; id: string; parentId: string | null; filenameOnly?: boolean }

const inspectChatMeta = (
  meta: SessionFileMeta,
  file: string,
  normalizedCwd: string
): FileInspection => {
  if (meta.pending && !meta.id) return { kind: 'retry' }
  if (meta.isSubagent || (meta.cwd && meta.cwd !== normalizedCwd)) return { kind: 'skip' }
  return {
    kind: 'candidate',
    id: meta.id ?? sessionIdFromFile(file),
    parentId: meta.parentId,
  }
}

export const inspectSessionFile = (
  brand: string,
  file: string,
  normalizedCwd: string,
  rawCwd?: string
): FileInspection => {
  if (brand === 'kimi') {
    if (
      file.endsWith('state.json') ||
      file.endsWith('wire.jsonl') ||
      file.endsWith('context.jsonl')
    ) {
      const parsed = readKimiSessionDirAndCwd(file)
      if (parsed.cwd && parsed.cwd !== normalizedCwd) return { kind: 'skip' }
      return { kind: 'candidate', id: parsed.id, parentId: null }
    }
    return { kind: 'candidate', id: sessionIdFromFile(file), parentId: null }
  }
  if (brand === 'codex') {
    const meta = readCodexSessionMeta(file)
    const inspected = inspectChatMeta(meta, file, normalizedCwd)
    if (inspected.kind === 'candidate' && !meta.id) inspected.filenameOnly = true
    return inspected
  }
  if (brand === 'gemini' || brand === 'qwen') {
    const meta = readChatSessionMeta(file)
    if (!chatFileMatchesProject(file, meta, normalizedCwd, rawCwd)) return { kind: 'skip' }
    return inspectChatMeta(meta, file, normalizedCwd)
  }
  return { kind: 'candidate', id: sessionIdFromFile(file), parentId: null }
}

interface AcceptedFile extends SessionCaptureCandidate {
  file: string
  id: string
  mtimeMs: number
  lineageMatch: boolean
  parentId: string | null
}

const pickAcceptedCandidate = (
  accepted: AcceptedFile[],
  shouldDefer?: SessionProbeHooks['shouldDeferNewSession']
): AcceptedFile | null => {
  let eligible = accepted
  if (accepted.length > 1 && shouldDefer) {
    eligible = accepted.filter((item) => {
      const evidenced = Boolean(
        item.lineageMatch || item.parentId || (item.userPrompts?.length ?? 0) > 0
      )
      return !shouldDefer({ ...item, ambiguousBatch: !evidenced })
    })
    if (eligible.length === 0) return null
  }
  const first = eligible[0]
  if (!first) return null
  let picked = first
  for (const item of eligible) {
    if (item.mtimeMs > picked.mtimeMs) picked = item
  }
  return picked
}

export interface GlobProbeContext {
  brand: string
  patterns: string[]
  seenFiles: Map<string, number>
  expectedInitialId: string | null
  getCaptured: () => string | null
  getBoundFile: () => string | null
  claudeLineage: ClaudeLineageTracker
  readPrompts: (file: string, mtimeMs: number) => string[]
  hooks: SessionProbeHooks
}

// Returns 'deferred' when candidates were held back for same-cwd peers, 'emitted' on a new
// capture, or 'none' when nothing new was accepted.
export const scanGlobSessionFiles = (
  ctx: GlobProbeContext,
  fresh: boolean
): { outcome: 'emitted' | 'deferred' | 'none'; sessionId: string | null } => {
  const { accepted, deferred, expectedMatch } = collectAcceptedFiles(ctx, fresh)
  if (expectedMatch) return { outcome: 'emitted', sessionId: expectedMatch }

  if (accepted.length > 0) {
    const picked = pickAcceptedCandidate(accepted, ctx.hooks.shouldDeferNewSession)
    if (!picked) return { outcome: 'deferred', sessionId: null }
    const emitted = ctx.hooks.emit(picked.id, picked.file, picked.mtimeMs)
    if (emitted) {
      ctx.seenFiles.set(picked.file, picked.mtimeMs)
      return { outcome: 'emitted', sessionId: emitted }
    }
    return { outcome: 'deferred', sessionId: null }
  }
  if (deferred) {
    return { outcome: 'deferred', sessionId: null }
  }
  return { outcome: 'none', sessionId: null }
}

interface CollectState {
  accepted: AcceptedFile[]
  deferred: boolean
  expectedMatch: string | null
}

const evaluateCandidate = (
  ctx: GlobProbeContext,
  file: string,
  inspected: Extract<FileInspection, { kind: 'candidate' }>,
  mtimeMs: number,
  state: CollectState
): boolean => {
  const { brand, hooks } = ctx
  const { id, parentId, filenameOnly } = inspected
  const captured = ctx.getCaptured()
  let lineageMatch = false
  if (brand === 'codex') {
    lineageMatch = Boolean(parentId && captured && parentId === captured)
  } else if (brand === 'claude') {
    const match = ctx.claudeLineage.matches(ctx.getBoundFile(), file, hooks.normalizedCwd)
    if (match === null) {
      ctx.seenFiles.set(file, mtimeMs)
      return false
    }
    lineageMatch = match
  }

  // Allow a 2s skew because CLIs often flush the outgoing transcript right after
  // creating the new session file on /clear or /resume.
  if (hooks.isStaleCandidate(id, mtimeMs)) {
    ctx.seenFiles.set(file, mtimeMs)
    return false
  }
  if (ctx.expectedInitialId && !captured && id === ctx.expectedInitialId) {
    ctx.seenFiles.set(file, mtimeMs)
    state.expectedMatch = hooks.emit(id, file, mtimeMs)
    return state.expectedMatch !== null
  }
  if (
    ctx.expectedInitialId &&
    !captured &&
    !hooks.shouldDeferNewSession &&
    Date.now() - hooks.startedAt < 15_000
  ) {
    state.deferred = true
    return false
  }
  const peerLineage = hooks.checkPeerLineage?.(file, id, mtimeMs)
  const candidate: AcceptedFile = {
    file,
    id,
    mtimeMs,
    lineageMatch,
    peerLineageMatch: peerLineage?.peerLineageMatch ?? false,
    sharedLineageMatch: peerLineage?.sharedLineageMatch ?? false,
    parentId,
    userPrompts: ctx.readPrompts(file, mtimeMs),
    filenameOnly,
    source: 'file',
  }
  if (hooks.shouldDeferNewSession?.(candidate)) {
    state.deferred = true
    return false
  }
  state.accepted.push(candidate)
  return false
}

const collectAcceptedFiles = (ctx: GlobProbeContext, fresh: boolean) => {
  const { brand, hooks } = ctx
  const state: CollectState = { accepted: [], deferred: false, expectedMatch: null }
  const resumeSignaled = Boolean(hooks.hasResumeSignal?.())

  const markSeen = (file: string, mtimeMs?: number) => {
    ctx.seenFiles.set(file, mtimeMs ?? Date.now())
  }

  const visitFile = (file: string): boolean => {
    const seenMtime = ctx.seenFiles.get(file)
    if (seenMtime !== undefined && !resumeSignaled) return false
    if (brand === 'qwen' && isQwenSidecarOrRegistry(file)) {
      markSeen(file)
      return false
    }
    let mtimeMs: number
    try {
      mtimeMs = statSync(file).mtimeMs
    } catch {
      return false
    }
    if (seenMtime !== undefined && mtimeMs <= seenMtime) return false
    if (mtimeMs < hooks.startedAt - 2000) {
      markSeen(file, mtimeMs)
      return false
    }

    const inspected = inspectSessionFile(brand, file, hooks.normalizedCwd, hooks.cwd)
    if (inspected.kind === 'retry') return false
    if (inspected.kind === 'skip') {
      markSeen(file, mtimeMs)
      return false
    }
    const { id } = inspected
    const captured = ctx.getCaptured()
    // Codex keeps the logical thread_id across `codex resume` while writing a new rollout file;
    // track the newest rollout as the bound file rather than treating the thread as unavailable.
    if (
      brand === 'codex' &&
      captured &&
      id === captured &&
      file !== ctx.getBoundFile() &&
      mtimeMs >= hooks.startedAt - 2000
    ) {
      markSeen(file, mtimeMs)
      hooks.noteBoundFile?.(file, mtimeMs)
      return false
    }
    if (!id || hooks.isUnavailable(id)) {
      if (id && id !== captured && (resumeSignaled || id === ctx.expectedInitialId)) {
        hooks.onClaimedCandidate?.(id)
      }
      markSeen(file, mtimeMs)
      return false
    }
    if (brand === 'agy' && file.endsWith('.db') && isAgyConversationInternal(file, id)) {
      markSeen(file, mtimeMs)
      return false
    }
    return evaluateCandidate(ctx, file, inspected, mtimeMs, state)
  }

  for (const pat of ctx.patterns) {
    for (const file of listFilesMatching(pat, fresh)) {
      if (visitFile(file)) return state
    }
  }
  return state
}
