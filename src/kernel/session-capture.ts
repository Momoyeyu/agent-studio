import {
  closeSync,
  type Dirent,
  existsSync,
  fstatSync,
  globSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  type Stats,
  statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { extractCommandSessionId } from '../shared/handoff-command.ts'
import { extractSessionUserPrompts } from '../shared/session-prompts.ts'
import type { CommandPreset, SessionCaptureSpec } from '../shared/types.ts'
import { stripAnsi } from './ansi.ts'
import { resolveBrandForPreset, resolvePresetHomeRoots } from './cli-roots.ts'
import { createSessionProbeScheduler } from './session-probe-scheduler.ts'

const TRAILING_UUID = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const UUID_EXACT = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

const expandPatternForRoot = (pattern: string, cwd: string, root: string): string => {
  const cwdSlug = cwd.replace(/[^a-zA-Z0-9]/g, '-')
  let expanded = pattern.replaceAll('{cwd_slug}', cwdSlug).replaceAll('{cwd}', cwd)
  if (expanded.startsWith('~/') || expanded.startsWith('~\\')) {
    expanded = join(root, expanded.slice(2))
  }
  if (process.env.CODEX_HOME && expanded.startsWith(join(homedir(), '.codex'))) {
    expanded = expanded.replace(join(homedir(), '.codex'), process.env.CODEX_HOME)
  }
  return expanded
}

// Simple leaf globs like "*.jsonl" or "*<uuid>*.jsonl" -> substring + suffix matcher.
const simpleLeafMatcher = (leaf: string): ((name: string) => boolean) | null => {
  if (!leaf.startsWith('*') || /[?[\]{}]/.test(leaf)) return null
  const suffixIdx = leaf.lastIndexOf('*')
  if (suffixIdx === 0) {
    const suffix = leaf.slice(1)
    return (name) => name.endsWith(suffix)
  }
  if (suffixIdx !== leaf.indexOf('*', 1)) return null
  const needle = leaf.slice(1, suffixIdx)
  const suffix = leaf.slice(suffixIdx + 1)
  return (name) => {
    const end = name.length - suffix.length
    return end >= needle.length && name.endsWith(suffix) && name.slice(0, end).includes(needle)
  }
}

const collectLeafMatches = (
  dir: string,
  recursive: boolean,
  matchLeaf: (name: string) => boolean,
  out: string[]
) => {
  // Avoid constructing an ENOENT Error (with a full stack trace) on every probe of missing roots.
  if (!existsSync(dir)) return
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const d of entries) {
    if (d.name.startsWith('.')) continue
    const full = join(dir, d.name)
    if (recursive && d.isDirectory()) {
      collectLeafMatches(full, true, matchLeaf, out)
    } else if (matchLeaf(d.name) && (d.isFile() || (d.isSymbolicLink() && isExistingFile(full)))) {
      out.push(full)
    }
  }
}

const GLOB_CACHE_TTL_MS = 750
const GLOB_CACHE_MAX = 128
const globListCache = new Map<string, { at: number; files: string[] }>()

// Nodes sharing a cwd probe the same session directories; a sub-second shared listing avoids
// N-fold recursive readdirSync storms while explicit flushes/lookups pass fresh=true.
const listFilesMatching = (expanded: string, fresh = false): string[] => {
  const now = Date.now()
  const cached = globListCache.get(expanded)
  if (!fresh && cached && now - cached.at < GLOB_CACHE_TTL_MS) return cached.files
  const files = scanFilesMatching(expanded)
  if (globListCache.size >= GLOB_CACHE_MAX) globListCache.clear()
  globListCache.set(expanded, { at: now, files })
  return files
}

const scanFilesMatching = (expanded: string): string[] => {
  const segments = expanded.split(/[\\/]/)
  const wildcardIndex = segments.findIndex((seg) => /[*?[\]]/.test(seg))
  if (wildcardIndex < 0) return isExistingFile(expanded) ? [expanded] : []
  let staticRoot: string = sep
  if (wildcardIndex === 1 && /^[a-zA-Z]:$/.test(segments[0] ?? '')) {
    staticRoot = `${segments[0]}${sep}`
  } else if (wildcardIndex > 0) {
    staticRoot = segments.slice(0, wildcardIndex).join(sep) || sep
  }
  const leaf = segments[segments.length - 1] ?? ''
  const recursive = wildcardIndex === segments.length - 2 && segments[wildcardIndex] === '**'
  if (
    wildcardIndex >= segments.length - 2 &&
    (recursive || wildcardIndex === segments.length - 1)
  ) {
    const matchLeaf = simpleLeafMatcher(leaf)
    if (matchLeaf) {
      const out: string[] = []
      collectLeafMatches(staticRoot, recursive, matchLeaf, out)
      return out
    }
  }
  if (!existsSync(staticRoot)) return []
  const pattern = process.platform === 'win32' ? expanded.replaceAll('\\', '/') : expanded
  try {
    return globSync(pattern).filter((file) => {
      try {
        return statSync(file).isFile()
      } catch {
        return false
      }
    })
  } catch {
    return []
  }
}

const DUAL_TRAILING_UUID = new RegExp(`(${UUID_EXACT.source})_${UUID_EXACT.source}$`)

const sessionIdFromFile = (file: string): string => {
  if (file.endsWith('.jsonl') || file.endsWith('.json') || file.endsWith('.db')) {
    const stem = basename(file, extname(file))
    // Codex 0.170+ names active rollouts `rollout-<ts>-<thread_uuid>_<rollout_uuid>.jsonl`;
    // the thread UUID (used by `codex resume`) is the first one.
    const dual = DUAL_TRAILING_UUID.exec(stem)
    if (dual?.[1]) return dual[1]
    const uuid = TRAILING_UUID.exec(stem)?.[0]
    return uuid ?? stem
  }
  return basename(dirname(file)) || basename(file, extname(file)) || file
}

const isQwenSidecar = (file: string): boolean => {
  const base = basename(file)
  return (
    base.endsWith('.ledger.jsonl') ||
    /\.(?:pr|artifacts|goal|runtime|title|prompt-time)\.json$/.test(base)
  )
}

const isQwenSidecarOrRegistry = (file: string): boolean =>
  isQwenSidecar(file) || /(?:^|[\\/])sessions[\\/][^\\/]+\.json$/.test(file)

const safeReadJson = <T = Record<string, unknown>>(file: string): T | null => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T
  } catch {
    return null
  }
}

const normalizePathKey = (p: string): string => {
  const resolved = resolve(p)
  let key: string
  try {
    key = realpathSync(resolved)
  } catch {
    key = resolved
  }
  const trimmed = key.replace(/[\\/]+$/, '')
  key = trimmed || key
  return process.platform === 'win32' ? key.replace(/^\\\\\?\\/, '').toLowerCase() : key
}

const buildBrandGlobPatterns = (
  brand: string,
  spec: SessionCaptureSpec | undefined,
  cwd: string,
  roots: string[]
): string[] => {
  const patterns: string[] = []
  const push = (p: string) => {
    if (p && !patterns.includes(p)) patterns.push(p)
  }
  const cwdSlug = cwd.replace(/[^a-zA-Z0-9]/g, '-')

  if (spec?.kind === 'glob-newest') {
    for (const root of roots) {
      push(expandPatternForRoot(spec.pattern, cwd, root))
    }
  }

  for (const root of roots) {
    switch (brand) {
      case 'claude':
        push(join(root, '.claude', 'projects', cwdSlug, '*.jsonl'))
        push(join(root, 'projects', cwdSlug, '*.jsonl'))
        break
      case 'codex':
        push(join(root, '.codex', 'sessions', '**', '*.jsonl'))
        push(join(root, 'sessions', '**', '*.jsonl'))
        break
      case 'gemini':
        push(join(root, '.gemini', 'tmp', '*', 'chats', '*.jsonl'))
        push(join(root, '.gemini', 'tmp', '*', 'chats', '*.json'))
        push(join(root, 'tmp', '*', 'chats', '*.jsonl'))
        push(join(root, 'tmp', '*', 'chats', '*.json'))
        break
      case 'qwen':
        push(join(root, '.qwen', 'projects', '*', 'chats', '*.jsonl'))
        push(join(root, 'projects', '*', 'chats', '*.jsonl'))
        push(join(root, '.qwen', 'tmp', '*', 'chats', '*.jsonl'))
        push(join(root, '.qwen', 'tmp', '*', 'chats', '*.json'))
        push(join(root, 'tmp', '*', 'chats', '*.jsonl'))
        push(join(root, 'tmp', '*', 'chats', '*.json'))
        break
      case 'kimi':
        push(join(root, '.kimi-code', 'sessions', '*', '*', 'agents', 'main', 'wire.jsonl'))
        push(join(root, '.kimi-code', 'sessions', '*', '*', 'state.json'))
        push(join(root, 'sessions', '*', '*', 'agents', 'main', 'wire.jsonl'))
        push(join(root, 'sessions', '*', '*', 'state.json'))
        push(join(root, '.kimi', 'sessions', '*', '*', 'context.jsonl'))
        push(join(root, '.kimi', 'sessions', '*', '*', 'wire.jsonl'))
        push(join(root, 'sessions', '*', '*', 'context.jsonl'))
        break
      case 'agy':
        push(join(root, '.gemini', 'antigravity-cli', 'conversations', '*.db'))
        push(join(root, 'antigravity-cli', 'conversations', '*.db'))
        push(join(root, 'conversations', '*.db'))
        break
    }
  }

  return patterns
}

const readHeadUtf8 = (file: string, maxBytes: number): string => {
  let fd: number | null = null
  try {
    fd = openSync(file, 'r')
    const buf = Buffer.alloc(maxBytes)
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0)
    return buf.subarray(0, bytesRead).toString('utf8')
  } catch {
    return ''
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

interface SessionFileMeta {
  id: string | null
  cwd: string | null
  parentId: string | null
  isSubagent: boolean
  pending: boolean
}

const FIRST_LINE_CHUNK_BYTES = 16384
const FIRST_LINE_MAX_BYTES = 1024 * 1024

export const readFirstJsonLine = (
  file: string
): { head: string; value: Record<string, unknown> | null; pending: boolean } => {
  let fd: number | null = null
  try {
    fd = openSync(file, 'r')
    const chunks: Buffer[] = []
    let total = 0
    let hasNewline = false
    while (total < FIRST_LINE_MAX_BYTES) {
      const toRead = Math.min(FIRST_LINE_CHUNK_BYTES, FIRST_LINE_MAX_BYTES - total)
      const buf = Buffer.alloc(toRead)
      const bytesRead = readSync(fd, buf, 0, toRead, total)
      if (bytesRead <= 0) break
      const chunk = buf.subarray(0, bytesRead)
      const newlineIdx = chunk.indexOf(0x0a)
      if (newlineIdx >= 0) {
        chunks.push(chunk.subarray(0, newlineIdx))
        hasNewline = true
        break
      }
      chunks.push(chunk)
      total += bytesRead
    }
    const head = Buffer.concat(chunks).toString('utf8')
    const firstLine = head.trim()
    if (firstLine) {
      try {
        const parsed = JSON.parse(firstLine) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return { head, value: parsed as Record<string, unknown>, pending: false }
        }
      } catch {
        // Truncated mid-write without a newline yet; retry on the next poll unless capped.
      }
    }
    // Wait only when EOF was reached before any newline and we are still under the 1 MiB cap.
    const pending = !hasNewline && total < FIRST_LINE_MAX_BYTES
    return { head, value: null, pending }
  } catch {
    return { head: '', value: null, pending: false }
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

interface ClaudeSessionHead {
  cwd: string | null
  rootUuid: string | null
  summaryLeafUuid: string | null
  compactParentUuid: string | null
  logicalParentUuid: string | null
  firstParentUuid: string | null
}

const readClaudeSessionHead = (file: string): ClaudeSessionHead => {
  const head: ClaudeSessionHead = {
    cwd: null,
    rootUuid: null,
    summaryLeafUuid: null,
    compactParentUuid: null,
    logicalParentUuid: null,
    firstParentUuid: null,
  }
  for (const line of readHeadUtf8(file, 16384).split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const parsed = JSON.parse(trimmed) as {
        type?: string
        cwd?: string
        uuid?: string
        parentUuid?: string | null
        logicalParentUuid?: string | null
        leafUuid?: string
        isCompactSummary?: boolean
        snapshot?: { workingDirectory?: string }
        attachment?: { snapshot?: { workingDirectory?: string } }
      }
      if (!head.cwd) {
        const found =
          parsed.cwd ??
          parsed.snapshot?.workingDirectory ??
          parsed.attachment?.snapshot?.workingDirectory
        if (typeof found === 'string' && found.trim()) head.cwd = normalizePathKey(found)
      }
      if (
        parsed.type === 'summary' &&
        typeof parsed.leafUuid === 'string' &&
        !head.summaryLeafUuid
      ) {
        head.summaryLeafUuid = parsed.leafUuid
      }
      if (
        parsed.isCompactSummary &&
        typeof parsed.parentUuid === 'string' &&
        !head.compactParentUuid
      ) {
        head.compactParentUuid = parsed.parentUuid
      }
      if (typeof parsed.logicalParentUuid === 'string' && !head.logicalParentUuid) {
        head.logicalParentUuid = parsed.logicalParentUuid
      }
      if (typeof parsed.uuid === 'string' && parsed.uuid) {
        if (!head.rootUuid && parsed.parentUuid === null) {
          head.rootUuid = parsed.uuid
        }
        if (!head.firstParentUuid && typeof parsed.parentUuid === 'string' && parsed.parentUuid) {
          head.firstParentUuid = parsed.parentUuid
        }
      }
      if (head.cwd && head.rootUuid && head.firstParentUuid) break
    } catch {
      // Skip partial trailing line while the CLI is writing.
    }
  }
  return head
}

const readCodexSessionMeta = (file: string): SessionFileMeta => {
  const { value, pending } = readFirstJsonLine(file)
  const payload = (
    value?.payload && typeof value.payload === 'object' ? value.payload : value
  ) as Record<string, unknown> | null
  const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
  const threadSource = payload?.thread_source ?? payload?.source
  const isSubagent =
    Boolean(payload?.subagent_kind) ||
    Boolean(payload?.agent_nickname) ||
    Boolean(payload?.agent_role) ||
    (typeof threadSource === 'string' && threadSource === 'subagent') ||
    Boolean(
      threadSource &&
        typeof threadSource === 'object' &&
        ('subagent' in threadSource || 'Subagent' in threadSource)
    )
  const rawId = str(payload?.session_id) ?? str(payload?.id) ?? str(value?.sessionId)
  const rawCwd = str(payload?.cwd) ?? str(value?.cwd)
  const parentId =
    str(payload?.forked_from_id) ??
    str(payload?.forked_from_thread_id) ??
    str(payload?.parent_thread_id)
  return {
    id: rawId && UUID_EXACT.test(rawId) ? rawId : null,
    cwd: rawCwd ? normalizePathKey(rawCwd) : null,
    parentId,
    isSubagent,
    pending,
  }
}

const readChatSessionMeta = (file: string): SessionFileMeta => {
  let head = ''
  let value: Record<string, unknown> | null = null
  let pending = false
  if (file.endsWith('.json')) {
    head = readHeadUtf8(file, 16384)
    try {
      const parsed = JSON.parse(head) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        value = parsed as Record<string, unknown>
      }
    } catch {
      // Large legacy Gemini .json chat files put sessionId in the header keys.
      if (head.length < 16384) pending = true
    }
  } else {
    const parsed = readFirstJsonLine(file)
    head = parsed.head
    value = parsed.value
    pending = parsed.pending
  }
  const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
  let rawId = str(value?.sessionId) ?? str(value?.session_id)
  if (!rawId && head) {
    rawId = /"sessionId"\s*:\s*"([0-9a-fA-F-]{36})"/.exec(head)?.[1] ?? null
  }
  const kind = str(value?.kind) ?? str(value?.type)
  const isSubagent =
    kind === 'subagent' || value?.isSubagent === true || str(value?.parentSessionId) !== null
  const rawCwd = str(value?.cwd)
  return {
    id: rawId && UUID_EXACT.test(rawId) ? rawId : null,
    cwd: rawCwd ? normalizePathKey(rawCwd) : null,
    parentId: null,
    isSubagent,
    pending: !rawId && pending,
  }
}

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
    if (headPrompts.length > 0 || size <= PROMPT_SAMPLE_HEAD_BYTES) return headPrompts

    const tailLen = Math.min(size - PROMPT_SAMPLE_HEAD_BYTES, PROMPT_SAMPLE_TAIL_BYTES)
    const tailBuf = Buffer.alloc(tailLen)
    const tailRead = readSync(fd, tailBuf, 0, tailLen, size - tailLen)
    const tailText = tailBuf.subarray(0, tailRead).toString('utf8')
    const firstNewline = tailText.indexOf('\n')
    return extractSessionUserPrompts(
      brand,
      firstNewline >= 0 ? tailText.slice(firstNewline + 1) : tailText,
      false
    )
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

const sessionIdForBoundFile = (brand: string, file: string): string => {
  if (brand === 'kimi') return readKimiSessionDirAndCwd(file).id
  if (brand === 'codex') return readCodexSessionMeta(file).id ?? sessionIdFromFile(file)
  if (brand === 'gemini' || brand === 'qwen') {
    return readChatSessionMeta(file).id ?? sessionIdFromFile(file)
  }
  return sessionIdFromFile(file)
}

const TAIL_UUID_RE =
  /"(?:uuid|leafUuid)"\s*:\s*"([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})"/g

// Regex scan instead of JSON.parse so single tool-result lines larger than maxBytes still yield UUIDs.
const readTailUuidSet = (file: string, maxBytes = 65536): Set<string> => {
  const uuids = new Set<string>()
  let fd: number | null = null
  try {
    fd = openSync(file, 'r')
    const size = fstatSync(fd).size
    const buf = Buffer.alloc(Math.min(size, maxBytes))
    const bytesRead = readSync(fd, buf, 0, buf.length, Math.max(0, size - buf.length))
    for (const match of buf.subarray(0, bytesRead).toString('utf8').matchAll(TAIL_UUID_RE)) {
      if (match[1]) uuids.add(match[1])
    }
  } catch {
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
  return uuids
}

const kimiCodeIndexFiles = (roots: string[]): string[] => {
  const files: string[] = []
  for (const root of roots) {
    for (const candidate of [
      join(root, '.kimi-code', 'session_index.jsonl'),
      join(root, 'session_index.jsonl'),
    ]) {
      if (!files.includes(candidate)) files.push(candidate)
    }
  }
  return files
}

const readKimiCodeIndexEntries = (
  file: string
): Array<{ sessionId: string; sessionDir: string; workDir: string }> => {
  try {
    const raw = readFileSync(file, 'utf8')
    const out: Array<{ sessionId: string; sessionDir: string; workDir: string }> = []
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = JSON.parse(trimmed) as {
          sessionId?: string
          sessionDir?: string
          workDir?: string
        }
        if (
          typeof parsed.sessionId === 'string' &&
          parsed.sessionId.trim() &&
          typeof parsed.workDir === 'string' &&
          parsed.workDir.trim()
        ) {
          out.push({
            sessionId: parsed.sessionId.trim(),
            sessionDir: typeof parsed.sessionDir === 'string' ? parsed.sessionDir.trim() : '',
            workDir: normalizePathKey(parsed.workDir),
          })
        }
      } catch {
        // Skip malformed trailing line during concurrent writes.
      }
    }
    return out
  } catch {
    return []
  }
}

const snapshotKimiCodeIds = (files: string[]): Set<string> => {
  const ids = new Set<string>()
  for (const file of files) {
    for (const entry of readKimiCodeIndexEntries(file)) {
      ids.add(entry.sessionId)
    }
  }
  return ids
}

const readKimiSessionDirAndCwd = (file: string): { id: string; cwd: string | null } => {
  const isAgentWire =
    basename(file) === 'wire.jsonl' &&
    basename(dirname(file)) === 'main' &&
    basename(dirname(dirname(file))) === 'agents'
  const sessionDir = isAgentWire ? dirname(dirname(dirname(file))) : dirname(file)
  const id = basename(sessionDir)
  const state = safeReadJson<{ id?: string; cwd?: string }>(join(sessionDir, 'state.json'))
  const resolvedId = typeof state?.id === 'string' && state.id.trim() ? state.id.trim() : id
  const resolvedCwd =
    typeof state?.cwd === 'string' && state.cwd.trim() ? normalizePathKey(state.cwd) : null
  return { id: resolvedId, cwd: resolvedCwd }
}

const isAgyConversationInternal = (convDbPath: string, uuid: string): boolean => {
  const agyRoot = dirname(dirname(convDbPath))
  const meta = safeReadJson<{ conversations?: Record<string, { is_internal?: boolean }> }>(
    join(agyRoot, 'cache', 'conversation_metadata.json')
  )
  return meta?.conversations?.[uuid]?.is_internal === true
}

const agyLastConversationFiles = (roots: string[]): string[] => {
  const files: string[] = []
  for (const root of roots) {
    for (const candidate of [
      join(root, '.gemini', 'antigravity-cli', 'cache', 'last_conversations.json'),
      join(root, 'antigravity-cli', 'cache', 'last_conversations.json'),
      join(root, 'cache', 'last_conversations.json'),
    ]) {
      if (!files.includes(candidate)) files.push(candidate)
    }
  }
  return files
}

const readAgyLastConversationForCwd = (file: string, normalizedCwd: string): string | null => {
  const map = safeReadJson<Record<string, unknown>>(file)
  if (!map) return null
  for (const [key, value] of Object.entries(map)) {
    if (typeof value === 'string' && value.trim() && normalizePathKey(key) === normalizedCwd) {
      return value.trim()
    }
  }
  return null
}

const qwenRegistryFiles = (roots: string[], fresh = false): string[] => {
  const files: string[] = []
  for (const root of roots) {
    for (const pattern of [
      join(root, '.qwen', 'sessions', '*.json'),
      join(root, 'sessions', '*.json'),
    ]) {
      for (const file of listFilesMatching(pattern, fresh)) {
        if (!files.includes(file)) files.push(file)
      }
    }
  }
  return files
}

const readQwenRegistrySession = (
  file: string,
  normalizedCwd: string
): { sessionId: string; pid: number | null } | null => {
  const record = safeReadJson<{
    sessionId?: string
    cwd?: string
    projectRoot?: string
    pid?: number
    kind?: string
  }>(file)
  if (!record || typeof record.sessionId !== 'string') return null
  const sessionId = record.sessionId.trim()
  if (!sessionId || record.kind === 'subagent') return null
  const recordCwd = record.cwd ?? record.projectRoot
  if (typeof recordCwd !== 'string' || !recordCwd.trim()) return null
  if (normalizePathKey(recordCwd) !== normalizedCwd) return null
  return { sessionId, pid: typeof record.pid === 'number' ? record.pid : null }
}

const openCodeDataDirs = (roots: string[], presetEnv?: Record<string, string>): string[] => {
  const dirs: string[] = []
  const add = (p: string | undefined) => {
    const trimmed = p?.trim()
    if (trimmed && !dirs.includes(trimmed)) dirs.push(trimmed)
  }
  const xdgData = presetEnv?.XDG_DATA_HOME?.trim() || process.env.XDG_DATA_HOME?.trim()
  if (xdgData) add(join(xdgData, 'opencode'))
  for (const dataDir of [process.env.LOCALAPPDATA, process.env.APPDATA]) {
    if (dataDir?.trim()) add(join(dataDir.trim(), 'opencode'))
  }
  for (const root of roots) {
    add(join(root, '.local', 'share', 'opencode'))
    add(join(root, 'Library', 'Application Support', 'opencode'))
    add(join(root, 'opencode'))
    add(root)
    if (process.platform === 'win32') {
      add(join(root, 'AppData', 'Local', 'opencode'))
      add(join(root, 'AppData', 'Roaming', 'opencode'))
    }
  }
  return dirs
}

const openCodeDbCandidates = (
  roots: string[],
  presetEnv?: Record<string, string>,
  fresh = false
): string[] => {
  const paths: string[] = []
  const add = (p: string) => {
    if (!paths.includes(p)) paths.push(p)
  }
  const dataDirs = openCodeDataDirs(roots, presetEnv)
  // OpenCode channels default to opencode-<channel>.db (e.g. opencode-1.19.6.db) unless OPENCODE_DB is set.
  const explicitDb = presetEnv?.OPENCODE_DB?.trim() || process.env.OPENCODE_DB?.trim()
  if (explicitDb && explicitDb !== ':memory:') {
    if (resolve(explicitDb) === explicitDb) {
      add(explicitDb)
    } else {
      for (const dir of dataDirs) add(resolve(dir, explicitDb))
    }
  }
  for (const dir of dataDirs) {
    add(join(dir, 'opencode.db'))
    if (existsSync(dir)) {
      for (const match of listFilesMatching(join(dir, 'opencode-*.db'), fresh)) add(match)
    }
  }
  return paths
}

const queryNewOpenCodeSessions = (
  roots: string[],
  normalizedCwd: string,
  startedAt: number,
  knownIds: Set<string>,
  presetEnv?: Record<string, string>,
  fresh = false
): Array<{ id: string; mtimeMs: number }> => {
  const candidates: Array<{ id: string; mtimeMs: number }> = []
  for (const dbPath of openCodeDbCandidates(roots, presetEnv, fresh)) {
    if (!existsSync(dbPath)) continue
    let db: DatabaseSync | null = null
    try {
      db = new DatabaseSync(dbPath, { readOnly: true })
      const rows = db
        .prepare(
          'SELECT id, directory, parent_id, time_created, time_updated FROM session ORDER BY time_created DESC LIMIT 30'
        )
        .all() as Array<{
        id?: string
        directory?: string
        parent_id?: string | null
        time_created?: number
        time_updated?: number
      }>
      for (const row of rows) {
        if (row.parent_id) continue
        const id = typeof row.id === 'string' ? row.id.trim() : ''
        const dir = typeof row.directory === 'string' ? normalizePathKey(row.directory) : ''
        const created = Number(row.time_created ?? 0)
        const updated = Number(row.time_updated ?? created)
        if (
          id &&
          !knownIds.has(id) &&
          !candidates.some((c) => c.id === id) &&
          dir === normalizedCwd &&
          created >= startedAt - 5000
        ) {
          candidates.push({ id, mtimeMs: Math.max(created, updated) })
        }
      }
    } catch {
      // OpenCode DB schema may vary or be locked; ignore safely.
    } finally {
      try {
        db?.close()
      } catch {}
    }
  }
  return candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
}

const snapshotOpenCodeIds = (roots: string[], presetEnv?: Record<string, string>): Set<string> => {
  const ids = new Set<string>()
  for (const dbPath of openCodeDbCandidates(roots, presetEnv)) {
    if (!existsSync(dbPath)) continue
    let db: DatabaseSync | null = null
    try {
      db = new DatabaseSync(dbPath, { readOnly: true })
      const rows = db.prepare('SELECT id FROM session').all() as Array<{ id?: string }>
      for (const row of rows) {
        if (typeof row.id === 'string' && row.id.trim()) ids.add(row.id.trim())
      }
    } catch {
      // Ignore unreadable DB.
    } finally {
      try {
        db?.close()
      } catch {}
    }
  }
  return ids
}

const buildStdoutRegexes = (brand: string, spec: SessionCaptureSpec | undefined): RegExp[] => {
  const list: RegExp[] = []
  if (spec?.kind === 'stdout-regex') {
    const re = new RegExp(spec.pattern)
    list.push(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))
  }
  if (brand === 'agy') {
    list.push(
      /\bResume with[^\n]*?(?:\r?\n+\s*|[\s:]+)(?:\S*agy\s+)?--conversation[=:\s]+([0-9a-fA-F-]{36})/g
    )
    list.push(/^\s*Conversation ID:\s*([0-9a-fA-F-]{36})\b/gm)
    list.push(/^\s*Resuming conversation\s+([0-9a-fA-F-]{36})\b/gm)
  } else if (brand === 'codex') {
    list.push(
      /\bTo continue this session, run:?(?:\r?\n+\s*|\s+)(?:\S*codex\s+)?resume\s+([0-9a-fA-F-]{36})\b/g
    )
  } else if (brand === 'kimi') {
    list.push(/│\s+Session:\s+(session_[0-9a-fA-F-]{36}|[0-9a-fA-F-]{36})/g)
    list.push(/\bSession:\s+(session_[0-9a-fA-F-]{36})\b/g)
    list.push(/^\s*Session(?:\s+ID)?:\s*(session_[0-9a-fA-F-]{36}|[0-9a-fA-F-]{36})\b/gm)
    list.push(
      /\b(?:To resume[^\n]*?(?:\r?\n+\s*|[\s:]+))?(?:kimi\s+(?:-r|-S|--session)|--session)[=\s]+(session_[0-9a-fA-F-]{36}|[0-9a-fA-F-]{36})\b/g
    )
  }
  return list
}

export const extractSessionIdFromCommand = (command: string | null | undefined): string | null =>
  extractCommandSessionId(command)

const MODEL_TAIL_BYTES = 131072
const MODEL_JSON_MAX_BYTES = 2 * 1024 * 1024

const cleanTranscriptModel = (value: unknown): string | null => {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.startsWith('<') || trimmed.length > 200 || /[\r\n]/.test(trimmed)) {
    return null
  }
  return trimmed
}

const asObj = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

const modelFromRecord = (brand: string, obj: Record<string, unknown>): string | null => {
  if (obj.isSidechain === true) return null
  const type = typeof obj.type === 'string' ? obj.type : ''
  const message = asObj(obj.message)
  const payload = asObj(obj.payload)

  if (brand === 'claude') {
    return type === 'assistant' ? cleanTranscriptModel(message?.model) : null
  }
  if (brand === 'codex') {
    if (type === 'turn_context' || type === 'session_meta') {
      return cleanTranscriptModel(payload?.model)
    }
    return null
  }

  const role =
    (typeof obj.role === 'string' ? obj.role : null) ??
    (typeof message?.role === 'string' ? message.role : null)
  const isAssistantRecord =
    role === 'assistant' ||
    role === 'model' ||
    type === 'assistant' ||
    type === 'gemini' ||
    type === 'model' ||
    type === 'turn_context' ||
    type === 'session_meta'
  if (!isAssistantRecord) return null
  return (
    cleanTranscriptModel(message?.model) ??
    cleanTranscriptModel(payload?.model) ??
    cleanTranscriptModel(obj.model)
  )
}

export const extractTranscriptModel = (file: string, brand: string): string | null => {
  if (brand === 'agy' || brand === 'opencode') return null
  let fd: number | null = null
  try {
    fd = openSync(file, 'r')
    const size = fstatSync(fd).size
    if (size <= 0) return null

    if (file.endsWith('.json')) {
      if (size > MODEL_JSON_MAX_BYTES) return null
      const buf = Buffer.alloc(size)
      const bytesRead = readSync(fd, buf, 0, size, 0)
      const parsed = JSON.parse(buf.subarray(0, bytesRead).toString('utf8')) as unknown
      const doc = asObj(parsed)
      if (!doc) return null
      if (Array.isArray(doc.messages)) {
        for (let i = doc.messages.length - 1; i >= 0; i--) {
          const item = asObj(doc.messages[i])
          if (!item) continue
          const model = modelFromRecord(brand, item)
          if (model) return model
        }
      }
      return cleanTranscriptModel(doc.model)
    }

    const tailLen = Math.min(size, MODEL_TAIL_BYTES)
    const tailBuf = Buffer.alloc(tailLen)
    const tailRead = readSync(fd, tailBuf, 0, tailLen, size - tailLen)
    let tailText = tailBuf.subarray(0, tailRead).toString('utf8')
    if (size > tailLen) {
      const firstNewline = tailText.indexOf('\n')
      tailText = firstNewline >= 0 ? tailText.slice(firstNewline + 1) : ''
    }
    let end = tailText.length
    while (end > 0) {
      const nl = tailText.lastIndexOf('\n', end - 1)
      const line = tailText.slice(nl + 1, end)
      end = nl
      const start = line.charCodeAt(0) === 123 ? 0 : line.search(/\S/)
      if (start < 0 || line.charCodeAt(start) !== 123) continue
      try {
        const record = asObj(JSON.parse(line))
        if (!record) continue
        const model = modelFromRecord(brand, record)
        if (model) return model
      } catch {
        // Skip partially flushed trailing line.
      }
    }

    if (brand === 'codex') {
      const { value } = readFirstJsonLine(file)
      if (value?.type === 'session_meta') {
        return cleanTranscriptModel(asObj(value.payload)?.model)
      }
    }
    return null
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

export interface SessionCaptureCandidate {
  id: string
  mtimeMs: number
  lineageMatch?: boolean
  parentId?: string | null
  userPrompts?: string[]
  ambiguousBatch?: boolean
}

export interface SessionCaptureInput {
  spec: SessionCaptureSpec | undefined
  brand?: string
  preset?: Pick<CommandPreset, 'id' | 'base_preset_id' | 'command' | 'args' | 'env'> | null
  cwd: string
  startedAt: number
  initialSessionId?: string | null
  expectedInitialSessionId?: string | null
  getChildPid?: () => number | null | undefined
  getOutput: () => string
  getOutputLength?: () => number
  signal: AbortSignal
  onCapture: (sessionId: string) => void
  timeoutMs?: number
  excludeSessionIds?: Iterable<string>
  isSessionClaimed?: (sessionId: string) => boolean
  shouldDeferNewSession?: (candidate: SessionCaptureCandidate) => boolean
  onModelDetected?: (model: string) => void
}

export interface SessionCaptureHandle {
  flushNow: () => string | null
  noteOutput: () => void
  noteSessionSignal: () => void
  stop: () => void
  done: Promise<void>
}

export const startSessionCapture = (input: SessionCaptureInput): SessionCaptureHandle => {
  const { spec, cwd, startedAt, signal, onCapture } = input
  const brand = input.brand ?? resolveBrandForPreset(input.preset)
  const normalizedCwd = normalizePathKey(cwd)
  const roots = input.preset ? resolvePresetHomeRoots(input.preset, brand).roots : [homedir()]

  const globPatterns = buildBrandGlobPatterns(brand, spec, cwd, roots)
  const stdoutRegexes = buildStdoutRegexes(brand, spec)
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

  // Snapshot pre-existing filenames synchronously BEFORE the child writes anything.
  const seenFiles = new Set<string>()
  for (const pat of globPatterns) {
    for (const file of listFilesMatching(pat, true)) seenFiles.add(file)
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

  let captured: string | null = input.initialSessionId?.trim() || null
  const expectedInitialId = input.expectedInitialSessionId?.trim() || null
  const promptSampleCache = new Map<string, { key: string; prompts: string[] }>()
  const readCandidatePrompts = (file: string, mtimeMs: number): string[] => {
    if (!input.shouldDeferNewSession) return []
    let size = 0
    try {
      size = statSync(file).size
    } catch {
      return []
    }
    const key = `${mtimeMs}:${size}`
    const cached = promptSampleCache.get(file)
    if (cached && cached.key === key) return cached.prompts
    const prompts = readSessionPromptSample(file, brand)
    if (promptSampleCache.size > 128) promptSampleCache.clear()
    promptSampleCache.set(file, { key, prompts })
    return prompts
  }
  let boundFile: string | null = null
  let boundFileMtimeMs = startedAt
  let boundAnchorFile: string | null = null
  let boundRootUuid: string | null = null
  let boundTailKey = ''
  let boundTailUuids = new Set<string>()
  if (captured) {
    // Standard rollout filenames already carry the session UUID; only read file headers
    // when no filename matches (e.g. wrapper/custom names).
    const candidates = [...seenFiles].filter(
      (file) => !(brand === 'qwen' && isQwenSidecarOrRegistry(file))
    )
    const matched =
      candidates.find((file) => sessionIdFromFile(file) === captured) ??
      candidates.find((file) => sessionIdForBoundFile(brand, file) === captured)
    if (matched) {
      try {
        boundFileMtimeMs = statSync(matched).mtimeMs
        boundFile = matched
      } catch {}
    }
  }
  let scannedStdoutOffset = 0
  const abandonedIds = new Map<string, number>()
  if (captured) abandonedIds.set(captured, startedAt - 2000)

  const isUnavailable = (sessionId: string): boolean =>
    excludedIds.has(sessionId) ||
    sessionId === captured ||
    Boolean(input.isSessionClaimed?.(sessionId))

  const isStaleCandidate = (sessionId: string, mtimeMs: number): boolean => {
    const abandonedAt = abandonedIds.get(sessionId)
    if (abandonedAt !== undefined && mtimeMs <= abandonedAt + 1000) return true
    return Boolean(captured && mtimeMs < boundFileMtimeMs - 2000)
  }

  const emit = (sessionId: string, file?: string, mtimeMs?: number): string | null => {
    const trimmed = sessionId.trim()
    if (!trimmed || isUnavailable(trimmed)) return null
    const at = mtimeMs ?? Date.now()
    if (captured && captured !== trimmed) abandonedIds.set(captured, at)
    captured = trimmed
    if (file) {
      boundFile = file
      boundFileMtimeMs = Math.max(mtimeMs ?? Date.now(), boundFileMtimeMs - 1000)
    } else {
      boundFileMtimeMs = Math.max(boundFileMtimeMs, at)
    }
    onCapture(trimmed)
    return trimmed
  }

  const scanStdout = (): string | null => {
    const totalLength = input.getOutputLength?.()
    if (totalLength !== undefined && totalLength <= scannedStdoutOffset) return null
    const raw = input.getOutput()
    let rawSlice = raw
    if (totalLength !== undefined) {
      const bufferStart = Math.max(0, totalLength - raw.length)
      // Overlap 512 raw chars (>= 128 stripped chars in typical TUI output) across probes.
      const from = Math.max(bufferStart, scannedStdoutOffset - 512)
      rawSlice = raw.slice(from - bufferStart)
      scannedStdoutOffset = totalLength
    }
    const slice = stripAnsi(rawSlice)
    if (!slice) return null
    for (const globalRe of stdoutRegexes) {
      let latest: string | null = null
      for (const match of slice.matchAll(globalRe)) {
        const candidate = match[1]?.trim()
        if (candidate && !isUnavailable(candidate)) latest = candidate
      }
      if (latest) {
        const emitted = emit(latest)
        if (emitted) return emitted
      }
    }
    return null
  }

  const statOrNull = (file: string): Stats | null => {
    try {
      return statSync(file)
    } catch {
      return null
    }
  }

  const probeSessions = (boundStat: Stats | null, fresh = false): string | null => {
    // 1. Check stdout regexes (handles exit banners & startup banners; skips excluded predecessor IDs)
    if (stdoutRegexes.length > 0) {
      const emitted = scanStdout()
      if (emitted) return emitted
    }

    // 2. For AGY: check workspace-keyed cache/last_conversations.json first (exact cwd match!)
    if (brand === 'agy') {
      for (const file of agyLastFiles) {
        const current = readAgyLastConversationForCwd(file, normalizedCwd)
        const before = lastAgyLast.get(file) ?? null
        if (current && current !== before && !isUnavailable(current) && UUID_EXACT.test(current)) {
          try {
            const mtimeMs = statSync(file).mtimeMs
            if (mtimeMs >= startedAt - 2000) {
              if (isStaleCandidate(current, mtimeMs)) continue
              if (input.shouldDeferNewSession?.({ id: current, mtimeMs })) continue
              lastAgyLast.set(file, current)
              const emitted = emit(current, undefined, mtimeMs)
              if (emitted) return emitted
            }
          } catch {}
        }
      }
    }

    // 2.4 For Qwen Code: sessions/<pid>.json maps each live CLI process to its active sessionId
    // and is updated in place when the user runs /clear or switches sessions.
    if (brand === 'qwen') {
      let best: { id: string; mtimeMs: number; file: string } | null = null
      for (const file of qwenRegistryFiles(roots, fresh)) {
        let mtimeMs: number
        try {
          mtimeMs = statSync(file).mtimeMs
        } catch {
          continue
        }
        if (mtimeMs < startedAt - 2000) continue
        const record = readQwenRegistrySession(file, normalizedCwd)
        if (!record || !UUID_EXACT.test(record.sessionId)) continue
        const before = lastQwenRegistry.get(file) ?? null
        if (record.sessionId === before || isUnavailable(record.sessionId)) continue
        if (isStaleCandidate(record.sessionId, mtimeMs)) continue
        const childPid = input.getChildPid?.() ?? null
        const isOwnPid = childPid != null && record.pid != null && record.pid === childPid
        if (!isOwnPid && input.shouldDeferNewSession?.({ id: record.sessionId, mtimeMs })) {
          continue
        }
        if (isOwnPid) {
          lastQwenRegistry.set(file, record.sessionId)
          const emitted = emit(record.sessionId, file, mtimeMs)
          if (emitted) return emitted
        } else if (!best || mtimeMs > best.mtimeMs) {
          best = { id: record.sessionId, mtimeMs, file }
        }
      }
      if (best) {
        const picked = best as { id: string; mtimeMs: number; file: string }
        lastQwenRegistry.set(picked.file, picked.id)
        const emitted = emit(picked.id, picked.file, picked.mtimeMs)
        if (emitted) return emitted
      }
    }

    // 2.5 For Kimi Code 2.9+: check session_index.jsonl (exact workDir match!)
    if (brand === 'kimi') {
      for (const file of kimiIndexFiles) {
        let mtimeMs: number
        try {
          mtimeMs = statSync(file).mtimeMs
          if (mtimeMs < startedAt - 2000) continue
        } catch {
          continue
        }
        const entries = readKimiCodeIndexEntries(file)
        for (let i = entries.length - 1; i >= 0; i -= 1) {
          const entry = entries[i]
          if (entry && entry.workDir === normalizedCwd && !seenKimiIds.has(entry.sessionId)) {
            if (isStaleCandidate(entry.sessionId, mtimeMs)) continue
            if (input.shouldDeferNewSession?.({ id: entry.sessionId, mtimeMs })) continue
            seenKimiIds.add(entry.sessionId)
            const emitted = emit(entry.sessionId, undefined, mtimeMs)
            if (emitted) return emitted
          }
        }
      }
    }

    // 3. For OpenCode: check SQLite session table (top-level sessions only, newest first)
    if (brand === 'opencode') {
      const candidates = queryNewOpenCodeSessions(
        roots,
        normalizedCwd,
        startedAt,
        seenOpenCodeIds,
        presetEnv,
        fresh
      )
      for (const candidate of candidates) {
        if (isUnavailable(candidate.id)) {
          seenOpenCodeIds.add(candidate.id)
          continue
        }
        if (input.shouldDeferNewSession?.(candidate)) continue
        seenOpenCodeIds.add(candidate.id)
        const emitted = emit(candidate.id, undefined, candidate.mtimeMs)
        if (emitted) return emitted
      }
    }

    // 4. Glob-based session file detection across all roots (including wrapper homes!)
    if (globPatterns.length > 0) {
      if (boundFile) {
        const st = boundStat ?? statOrNull(boundFile)
        if (st) boundFileMtimeMs = Math.max(boundFileMtimeMs, st.mtimeMs)
      }
      const accepted: Array<{
        file: string
        id: string
        mtimeMs: number
        lineageMatch: boolean
        parentId: string | null
        userPrompts?: string[]
      }> = []
      let deferred = false
      for (const pat of globPatterns) {
        for (const file of listFilesMatching(pat, fresh)) {
          if (seenFiles.has(file)) continue
          if (brand === 'qwen' && isQwenSidecarOrRegistry(file)) {
            seenFiles.add(file)
            continue
          }
          let mtimeMs: number
          try {
            mtimeMs = statSync(file).mtimeMs
          } catch {
            continue
          }
          if (mtimeMs < startedAt - 2000) {
            seenFiles.add(file)
            continue
          }
          let id = ''
          let parentId: string | null = null
          if (brand === 'kimi') {
            if (
              file.endsWith('state.json') ||
              file.endsWith('wire.jsonl') ||
              file.endsWith('context.jsonl')
            ) {
              const parsed = readKimiSessionDirAndCwd(file)
              if (parsed.cwd && parsed.cwd !== normalizedCwd) {
                seenFiles.add(file)
                continue
              }
              id = parsed.id
            } else {
              id = sessionIdFromFile(file)
            }
          } else if (brand === 'codex') {
            const meta = readCodexSessionMeta(file)
            if (meta.pending && !meta.id) continue
            if (meta.isSubagent || (meta.cwd && meta.cwd !== normalizedCwd)) {
              seenFiles.add(file)
              continue
            }
            id = meta.id ?? sessionIdFromFile(file)
            parentId = meta.parentId
          } else if (brand === 'gemini' || brand === 'qwen') {
            const meta = readChatSessionMeta(file)
            if (meta.pending && !meta.id) continue
            if (meta.isSubagent || (meta.cwd && meta.cwd !== normalizedCwd)) {
              seenFiles.add(file)
              continue
            }
            id = meta.id ?? sessionIdFromFile(file)
          } else {
            id = sessionIdFromFile(file)
          }
          if (!id || isUnavailable(id)) {
            seenFiles.add(file)
            continue
          }
          if (brand === 'agy' && file.endsWith('.db') && isAgyConversationInternal(file, id)) {
            seenFiles.add(file)
            continue
          }
          let lineageMatch = false
          if (brand === 'codex') {
            lineageMatch = Boolean(parentId && captured && parentId === captured)
          } else if (brand === 'claude') {
            const head = readClaudeSessionHead(file)
            if (head.cwd && head.cwd !== normalizedCwd) {
              seenFiles.add(file)
              continue
            }
            if (captured && boundFile) {
              if (boundAnchorFile !== boundFile) {
                boundAnchorFile = boundFile
                boundRootUuid = readClaudeSessionHead(boundFile).rootUuid
                boundTailKey = ''
              }
              if (boundRootUuid && head.rootUuid && head.rootUuid === boundRootUuid) {
                lineageMatch = true
              } else if (
                head.summaryLeafUuid ||
                head.compactParentUuid ||
                head.logicalParentUuid ||
                head.firstParentUuid
              ) {
                try {
                  const bst = statSync(boundFile)
                  const key = `${bst.mtimeMs}:${bst.size}`
                  if (boundTailKey !== key) {
                    boundTailKey = key
                    boundTailUuids = readTailUuidSet(boundFile)
                  }
                } catch {}
                lineageMatch =
                  Boolean(head.summaryLeafUuid && boundTailUuids.has(head.summaryLeafUuid)) ||
                  Boolean(head.compactParentUuid && boundTailUuids.has(head.compactParentUuid)) ||
                  Boolean(head.logicalParentUuid && boundTailUuids.has(head.logicalParentUuid)) ||
                  Boolean(
                    head.firstParentUuid &&
                      head.firstParentUuid !== head.rootUuid &&
                      boundTailUuids.has(head.firstParentUuid)
                  )
              }
            }
          }
          // Once bound to a session, only follow newer activity (e.g. /clear or --resume forks)
          // and yield startup-created files to unbound peers sharing the same cwd first.
          // Allow a 2s skew because CLIs often flush the outgoing transcript right after
          // creating the new session file on /clear or /resume.
          if (isStaleCandidate(id, mtimeMs)) {
            seenFiles.add(file)
            continue
          }
          if (expectedInitialId && !captured && id === expectedInitialId) {
            seenFiles.add(file)
            const emitted = emit(id, file, mtimeMs)
            if (emitted) return emitted
            continue
          }
          if (
            expectedInitialId &&
            !captured &&
            !input.shouldDeferNewSession &&
            Date.now() - startedAt < 15_000
          ) {
            deferred = true
            continue
          }
          const userPrompts = readCandidatePrompts(file, mtimeMs)
          if (input.shouldDeferNewSession?.({ id, mtimeMs, lineageMatch, parentId, userPrompts })) {
            deferred = true
            continue
          }
          seenFiles.add(file)
          accepted.push({ file, id, mtimeMs, lineageMatch, parentId, userPrompts })
        }
      }
      if (accepted.length > 0) {
        let eligible = accepted
        if (accepted.length > 1 && input.shouldDeferNewSession) {
          const evidenced = accepted.filter(
            (item) =>
              item.lineageMatch || Boolean(item.parentId) || (item.userPrompts?.length ?? 0) > 0
          )
          if (evidenced.length > 0) {
            eligible = evidenced
          } else {
            eligible = accepted.filter(
              (item) => !input.shouldDeferNewSession?.({ ...item, ambiguousBatch: true })
            )
            if (eligible.length === 0) return null
          }
        }
        const first = eligible[0]
        if (!first) return null
        let picked = first
        for (const item of eligible) {
          if (item.mtimeMs > picked.mtimeMs) picked = item
        }
        const emitted = emit(picked.id, picked.file, picked.mtimeMs)
        if (emitted) return emitted
      } else if (deferred) {
        return null
      }
    }

    return captured
  }

  let lastModelSession: string | null = null
  let lastModelFile: string | null = null
  let lastModelFileKey = ''
  let lastReportedModel: string | null = null
  let transcriptFile: string | null = null

  const probeBoundModel = (boundStat: Stats | null) => {
    const onModel = input.onModelDetected
    if (!onModel || !captured) return
    if (captured !== lastModelSession) {
      lastModelSession = captured
      lastModelFile = null
      lastModelFileKey = ''
      lastReportedModel = null
      transcriptFile = null
    }
    // Qwen binds sessions/<pid>.json first; sample the session's chats/*.jsonl for the model.
    const usableBound =
      boundFile && !(brand === 'qwen' && isQwenSidecarOrRegistry(boundFile)) ? boundFile : null
    if (!usableBound && !transcriptFile) {
      transcriptFile =
        locateSessionTranscripts({ brand, preset: input.preset, cwd, sessionId: captured })[0] ??
        null
    }
    const file = usableBound ?? transcriptFile
    if (!file) return
    if (file !== lastModelFile) {
      lastModelFile = file
      lastModelFileKey = ''
    }
    const fileStat = (file === boundFile ? boundStat : null) ?? statOrNull(file)
    if (!fileStat) {
      if (file === transcriptFile) transcriptFile = null
      return
    }
    const fileKey = `${fileStat.mtimeMs}:${fileStat.size}`
    if (fileKey === lastModelFileKey) return
    lastModelFileKey = fileKey
    const model = extractTranscriptModel(file, brand)
    if (model && model !== lastReportedModel) {
      lastReportedModel = model
      onModel(model)
    }
  }

  const probeOnce = (fresh = false): string | null => {
    const initialBound = boundFile
    const boundStat = initialBound ? statOrNull(initialBound) : null
    const result = probeSessions(boundFile === initialBound ? boundStat : null, fresh)
    probeBoundModel(boundFile === initialBound ? boundStat : null)
    return result
  }

  const scheduler = createSessionProbeScheduler({
    probe: () => probeOnce(),
    enabled:
      globPatterns.length > 0 ||
      stdoutRegexes.length > 0 ||
      agyLastFiles.length > 0 ||
      kimiIndexFiles.length > 0 ||
      brand === 'opencode',
    timeoutMs: input.timeoutMs,
    signal,
  })

  return {
    flushNow: () => probeOnce(true),
    noteOutput: scheduler.noteOutput,
    noteSessionSignal: scheduler.noteSessionSignal,
    stop: () => {
      probeOnce(true)
      scheduler.stop()
    },
    done: scheduler.done,
  }
}

export const captureSessionId = async (input: SessionCaptureInput): Promise<void> => {
  let handle: SessionCaptureHandle | null = null
  await new Promise<void>((resolveDone) => {
    handle = startSessionCapture({
      ...input,
      timeoutMs: input.timeoutMs ?? 25000,
      onCapture: (id) => {
        input.onCapture(id)
        queueMicrotask(() => handle?.stop())
        resolveDone()
      },
    })
    if (input.signal.aborted) resolveDone()
    else void handle.done.then(resolveDone)
  })
}

const isExistingFile = (path: string): boolean => {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

export interface LocateSessionTranscriptsInput {
  brand?: string
  preset?: Pick<CommandPreset, 'id' | 'base_preset_id' | 'command' | 'args' | 'env'> | null
  cwd: string
  sessionId: string | null | undefined
  baseHome?: string
}

/**
 * Locate existing on-disk transcript / session storage files for a CLI session across both
 * standard homes and wrapper-isolated harness homes. Returns ordered, deduplicated paths.
 */
export const locateSessionTranscripts = (input: LocateSessionTranscriptsInput): string[] => {
  const sessionId = input.sessionId?.trim()
  if (!sessionId) return []
  const brand = input.brand ?? resolveBrandForPreset(input.preset)
  const baseHome = input.baseHome ?? homedir()
  const roots = input.preset
    ? resolvePresetHomeRoots(input.preset, brand, baseHome).roots
    : [baseHome]
  const cwdSlug = input.cwd.replace(/[^a-zA-Z0-9]/g, '-')

  const found: string[] = []
  const addFile = (path: string) => {
    if (isExistingFile(path) && !found.includes(path)) found.push(path)
  }
  const addGlob = (pattern: string) => {
    for (const file of listFilesMatching(pattern, true)) {
      if (!found.includes(file)) found.push(file)
    }
  }
  if (brand === 'opencode') {
    for (const file of openCodeDbCandidates(roots, input.preset?.env, true)) addFile(file)
  }

  for (const root of roots) {
    switch (brand) {
      case 'agy': {
        const agyBases = [
          join(root, '.gemini', 'antigravity-cli'),
          join(root, 'antigravity-cli'),
          root,
        ]
        for (const base of agyBases) {
          addFile(join(base, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl'))
          addFile(
            join(base, 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl')
          )
        }
        if (found.length === 0) {
          for (const base of agyBases) {
            addFile(join(base, 'conversations', `${sessionId}.db`))
          }
        }
        break
      }
      case 'claude': {
        addFile(join(root, '.claude', 'projects', cwdSlug, `${sessionId}.jsonl`))
        addFile(join(root, 'projects', cwdSlug, `${sessionId}.jsonl`))
        if (found.length === 0) {
          addGlob(join(root, '.claude', 'projects', '*', `${sessionId}.jsonl`))
          addGlob(join(root, 'projects', '*', `${sessionId}.jsonl`))
        }
        break
      }
      case 'codex': {
        addGlob(join(root, '.codex', 'sessions', '**', `*${sessionId}*.jsonl`))
        addGlob(join(root, 'sessions', '**', `*${sessionId}*.jsonl`))
        addGlob(join(root, '.codex', 'archived_sessions', `*${sessionId}*.jsonl`))
        addGlob(join(root, 'archived_sessions', `*${sessionId}*.jsonl`))
        break
      }
      case 'kimi': {
        addGlob(
          join(root, '.kimi-code', 'sessions', '*', sessionId, 'agents', 'main', 'wire.jsonl')
        )
        addGlob(join(root, 'sessions', '*', sessionId, 'agents', 'main', 'wire.jsonl'))
        if (found.length === 0) {
          addGlob(
            join(
              root,
              '.kimi-code',
              'sessions',
              '*',
              `*${sessionId}*`,
              'agents',
              'main',
              'wire.jsonl'
            )
          )
          addGlob(join(root, 'sessions', '*', `*${sessionId}*`, 'agents', 'main', 'wire.jsonl'))
        }
        addGlob(join(root, '.kimi', 'sessions', '*', sessionId, 'context.jsonl'))
        addGlob(join(root, 'sessions', '*', sessionId, 'context.jsonl'))
        addGlob(join(root, '.kimi', 'sessions', '*', sessionId, 'wire.jsonl'))
        addGlob(join(root, 'sessions', '*', sessionId, 'wire.jsonl'))
        break
      }
      case 'gemini': {
        // Gemini filenames are session-<epochMs>-<id8>.jsonl; the full UUID lives in line 1.
        const shortId = sessionId.slice(0, 8)
        for (const chatsGlob of [
          join(root, '.gemini', 'tmp', '*', 'chats', `*${shortId}*.jsonl`),
          join(root, '.gemini', 'tmp', '*', 'chats', `*${shortId}*.json`),
          join(root, 'tmp', '*', 'chats', `*${shortId}*.jsonl`),
          join(root, 'tmp', '*', 'chats', `*${shortId}*.json`),
        ]) {
          for (const file of listFilesMatching(chatsGlob, true)) {
            const metaId = readChatSessionMeta(file).id
            if (
              (metaId ? metaId === sessionId : file.includes(sessionId)) &&
              !found.includes(file)
            ) {
              found.push(file)
            }
          }
        }
        break
      }
      case 'qwen': {
        for (const pattern of [
          join(root, '.qwen', 'sessions', `*${sessionId}*.json`),
          join(root, '.qwen', 'projects', '*', 'chats', `*${sessionId}*.jsonl`),
          join(root, 'projects', '*', 'chats', `*${sessionId}*.jsonl`),
          join(root, '.qwen', 'tmp', '*', 'chats', `*${sessionId}*.jsonl`),
          join(root, '.qwen', 'tmp', '*', 'chats', `*${sessionId}*.json`),
          join(root, 'tmp', '*', 'chats', `*${sessionId}*.jsonl`),
          join(root, 'tmp', '*', 'chats', `*${sessionId}*.json`),
        ]) {
          for (const file of listFilesMatching(pattern, true)) {
            if (!isQwenSidecar(file) && !found.includes(file)) found.push(file)
          }
        }
        break
      }
    }
  }

  return found
}
