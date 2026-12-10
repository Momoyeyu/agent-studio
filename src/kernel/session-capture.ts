import {
  closeSync,
  existsSync,
  globSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { extractCommandSessionId } from '../shared/handoff-command.ts'
import type { CommandPreset, SessionCaptureSpec } from '../shared/types.ts'
import { stripAnsi } from './ansi.ts'
import { resolveBrandForPreset, resolvePresetHomeRoots } from './cli-roots.ts'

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

const listFilesMatching = (expanded: string): string[] => {
  const segments = expanded.split(/[\\/]/)
  const wildcardIndex = segments.findIndex((seg) => /[*?[\]]/.test(seg))
  const staticRoot =
    wildcardIndex < 0
      ? expanded
      : wildcardIndex === 0
        ? sep
        : wildcardIndex === 1 && /^[a-zA-Z]:$/.test(segments[0] ?? '')
          ? `${segments[0]}${sep}`
          : segments.slice(0, wildcardIndex).join(sep) || sep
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

const sessionIdFromFile = (file: string): string => {
  if (file.endsWith('.jsonl') || file.endsWith('.json') || file.endsWith('.db')) {
    const stem = basename(file, extname(file))
    const uuid = TRAILING_UUID.exec(stem)?.[0]
    return uuid ?? stem
  }
  return basename(dirname(file)) || basename(file, extname(file)) || file
}

const safeReadJson = <T = Record<string, unknown>>(file: string): T | null => {
  if (!existsSync(file)) return null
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
        push(join(root, '.gemini', 'tmp', '*', 'chats', '*.json'))
        push(join(root, 'tmp', '*', 'chats', '*.json'))
        break
      case 'qwen':
        push(join(root, '.qwen', 'sessions', '**', '*.json'))
        push(join(root, 'sessions', '**', '*.json'))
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

const readCodexSessionCwd = (file: string): string | null => {
  const firstLine = readHeadUtf8(file, 4096).split('\n')[0]
  if (!firstLine) return null
  try {
    const parsed = JSON.parse(firstLine) as { payload?: { cwd?: string }; cwd?: string }
    const found = parsed.payload?.cwd ?? parsed.cwd
    return typeof found === 'string' && found.trim() ? normalizePathKey(found) : null
  } catch {
    return null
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

const TAIL_UUID_RE =
  /"(?:uuid|leafUuid)"\s*:\s*"([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})"/g

// Regex scan instead of JSON.parse so single tool-result lines larger than maxBytes still yield UUIDs.
const readTailUuidSet = (file: string, maxBytes = 65536): Set<string> => {
  const uuids = new Set<string>()
  let fd: number | null = null
  try {
    const size = statSync(file).size
    fd = openSync(file, 'r')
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
  if (!existsSync(file)) return []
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

const openCodeDbCandidates = (roots: string[]): string[] => {
  const paths: string[] = []
  const add = (p: string) => {
    if (!paths.includes(p)) paths.push(p)
  }
  for (const dataDir of [
    process.env.LOCALAPPDATA,
    process.env.APPDATA,
    process.env.XDG_DATA_HOME,
  ]) {
    if (dataDir?.trim()) add(join(dataDir.trim(), 'opencode', 'opencode.db'))
  }
  for (const root of roots) {
    add(join(root, '.local', 'share', 'opencode', 'opencode.db'))
    add(join(root, 'opencode.db'))
    add(join(root, 'opencode', 'opencode.db'))
    if (process.platform === 'win32') {
      add(join(root, 'AppData', 'Local', 'opencode', 'opencode.db'))
      add(join(root, 'AppData', 'Roaming', 'opencode', 'opencode.db'))
    }
  }
  return paths
}

const queryNewestOpenCodeSession = (
  roots: string[],
  normalizedCwd: string,
  startedAt: number,
  knownIds: Set<string>
): string | null => {
  for (const dbPath of openCodeDbCandidates(roots)) {
    if (!existsSync(dbPath)) continue
    let db: DatabaseSync | null = null
    try {
      db = new DatabaseSync(dbPath, { readOnly: true })
      const rows = db
        .prepare(
          'SELECT id, directory, time_created FROM session ORDER BY time_created DESC LIMIT 20'
        )
        .all() as Array<{ id?: string; directory?: string; time_created?: number }>
      for (const row of rows) {
        const id = typeof row.id === 'string' ? row.id.trim() : ''
        const dir = typeof row.directory === 'string' ? normalizePathKey(row.directory) : ''
        const created = Number(row.time_created ?? 0)
        if (id && !knownIds.has(id) && dir === normalizedCwd && created >= startedAt - 5000) {
          return id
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
  return null
}

const snapshotOpenCodeIds = (roots: string[]): Set<string> => {
  const ids = new Set<string>()
  for (const dbPath of openCodeDbCandidates(roots)) {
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
    list.push(new RegExp(spec.pattern))
  }
  if (brand === 'agy') {
    list.push(/--conversation[=\s]+([0-9a-fA-F-]{36})/)
  } else if (brand === 'kimi') {
    list.push(/│\s+Session:\s+(session_[0-9a-fA-F-]{36}|[0-9a-fA-F-]{36})/)
    list.push(/\bSession:\s+(session_[0-9a-fA-F-]{36})\b/)
    list.push(/(?:kimi\s+(?:-r|-S|--session)|--session)[=\s]+([A-Za-z0-9_-]+)/)
  }
  return list
}

export const extractSessionIdFromCommand = (command: string | null | undefined): string | null =>
  extractCommandSessionId(command)

export interface SessionCaptureCandidate {
  id: string
  mtimeMs: number
  lineageMatch?: boolean
}

export interface SessionCaptureInput {
  spec: SessionCaptureSpec | undefined
  brand?: string
  preset?: Pick<CommandPreset, 'id' | 'base_preset_id' | 'command' | 'args' | 'env'> | null
  cwd: string
  startedAt: number
  initialSessionId?: string | null
  getOutput: () => string
  getOutputLength?: () => number
  signal: AbortSignal
  onCapture: (sessionId: string) => void
  timeoutMs?: number
  excludeSessionIds?: Iterable<string>
  isSessionClaimed?: (sessionId: string) => boolean
  shouldDeferNewSession?: (candidate: SessionCaptureCandidate) => boolean
}

export interface SessionCaptureHandle {
  flushNow: () => string | null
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

  const excludedIds = new Set<string>()
  if (input.excludeSessionIds) {
    for (const rawId of input.excludeSessionIds) {
      const trimmed = rawId?.trim()
      if (trimmed) excludedIds.add(trimmed)
    }
  }

  // Snapshot pre-existing state synchronously BEFORE the child writes anything
  const knownFileMtimes = new Map<string, number>()
  for (const pat of globPatterns) {
    for (const file of listFilesMatching(pat)) {
      try {
        knownFileMtimes.set(file, statSync(file).mtimeMs)
      } catch {}
    }
  }
  const lastAgyLast = new Map<string, string | null>()
  for (const file of agyLastFiles) {
    lastAgyLast.set(file, readAgyLastConversationForCwd(file, normalizedCwd))
  }
  const seenKimiIds = brand === 'kimi' ? snapshotKimiCodeIds(kimiIndexFiles) : new Set<string>()
  const seenOpenCodeIds = brand === 'opencode' ? snapshotOpenCodeIds(roots) : new Set<string>()
  for (const id of excludedIds) {
    seenKimiIds.add(id)
    seenOpenCodeIds.add(id)
  }

  let captured: string | null = input.initialSessionId?.trim() || null
  let boundFile: string | null = null
  let boundFileMtimeMs = startedAt
  let boundAnchorFile: string | null = null
  let boundRootUuid: string | null = null
  let boundTailKey = ''
  let boundTailUuids = new Set<string>()
  if (captured) {
    for (const [file, mtimeMs] of knownFileMtimes) {
      if (sessionIdFromFile(file) === captured) {
        boundFile = file
        boundFileMtimeMs = mtimeMs
        break
      }
    }
  }
  let scannedStdoutOffset = 0
  let stopped = false

  const isUnavailable = (sessionId: string): boolean =>
    excludedIds.has(sessionId) ||
    sessionId === captured ||
    Boolean(input.isSessionClaimed?.(sessionId))

  const emit = (sessionId: string, file?: string, mtimeMs?: number): string | null => {
    const trimmed = sessionId.trim()
    if (!trimmed || isUnavailable(trimmed)) return null
    captured = trimmed
    if (file) {
      boundFile = file
      boundFileMtimeMs = mtimeMs ?? Date.now()
    }
    onCapture(trimmed)
    return trimmed
  }

  const scanStdout = (): string | null => {
    const clean = stripAnsi(input.getOutput())
    let slice = clean
    const totalLength = input.getOutputLength?.()
    if (totalLength !== undefined) {
      const bufferStart = Math.max(0, totalLength - clean.length)
      const from = Math.max(bufferStart, scannedStdoutOffset - 128)
      slice = clean.slice(from - bufferStart)
      scannedStdoutOffset = totalLength
    }
    if (!slice) return null
    for (const regex of stdoutRegexes) {
      const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`
      const globalRe = new RegExp(regex.source, flags)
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

  const probeOnce = (): string | null => {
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
            if (statSync(file).mtimeMs >= startedAt - 2000) {
              lastAgyLast.set(file, current)
              const emitted = emit(current)
              if (emitted) return emitted
            }
          } catch {}
        }
      }
    }

    // 2.5 For Kimi Code 2.9+: check session_index.jsonl (exact workDir match!)
    if (brand === 'kimi') {
      for (const file of kimiIndexFiles) {
        if (!existsSync(file)) continue
        try {
          if (statSync(file).mtimeMs < startedAt - 2000) continue
        } catch {
          continue
        }
        const entries = readKimiCodeIndexEntries(file)
        for (let i = entries.length - 1; i >= 0; i -= 1) {
          const entry = entries[i]
          if (entry && entry.workDir === normalizedCwd && !seenKimiIds.has(entry.sessionId)) {
            seenKimiIds.add(entry.sessionId)
            const emitted = emit(entry.sessionId)
            if (emitted) return emitted
          }
        }
      }
    }

    // 3. For OpenCode: check SQLite session table
    if (brand === 'opencode') {
      const found = queryNewestOpenCodeSession(roots, normalizedCwd, startedAt, seenOpenCodeIds)
      if (found) {
        seenOpenCodeIds.add(found)
        const emitted = emit(found)
        if (emitted) return emitted
      }
    }

    // 4. Glob-based session file detection across all roots (including wrapper homes!)
    if (globPatterns.length > 0) {
      if (boundFile) {
        try {
          boundFileMtimeMs = Math.max(boundFileMtimeMs, statSync(boundFile).mtimeMs)
        } catch {}
      }
      let newest: { file: string; id: string; mtimeMs: number } | null = null
      let deferred = false
      for (const pat of globPatterns) {
        for (const file of listFilesMatching(pat)) {
          if (knownFileMtimes.has(file)) continue
          let mtimeMs: number
          try {
            mtimeMs = statSync(file).mtimeMs
          } catch {
            continue
          }
          if (mtimeMs < startedAt - 2000) {
            knownFileMtimes.set(file, mtimeMs)
            continue
          }
          let id = ''
          if (brand === 'kimi') {
            if (
              file.endsWith('state.json') ||
              file.endsWith('wire.jsonl') ||
              file.endsWith('context.jsonl')
            ) {
              const parsed = readKimiSessionDirAndCwd(file)
              if (parsed.cwd && parsed.cwd !== normalizedCwd) {
                knownFileMtimes.set(file, mtimeMs)
                continue
              }
              id = parsed.id
            } else {
              id = sessionIdFromFile(file)
            }
          } else {
            id = sessionIdFromFile(file)
          }
          if (!id || isUnavailable(id)) {
            knownFileMtimes.set(file, mtimeMs)
            continue
          }
          if (brand === 'agy' && file.endsWith('.db') && isAgyConversationInternal(file, id)) {
            knownFileMtimes.set(file, mtimeMs)
            continue
          }
          let lineageMatch = false
          if (brand === 'codex' || brand === 'claude') {
            if (brand === 'codex') {
              const metaCwd = readCodexSessionCwd(file)
              if (metaCwd && metaCwd !== normalizedCwd) {
                knownFileMtimes.set(file, mtimeMs)
                continue
              }
            } else {
              const head = readClaudeSessionHead(file)
              if (head.cwd && head.cwd !== normalizedCwd) {
                knownFileMtimes.set(file, mtimeMs)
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
          }
          // Once bound to a session, only follow newer activity (e.g. /clear or --resume forks)
          // and yield startup-created files to unbound peers sharing the same cwd first.
          // Allow a 2s skew because CLIs often flush the outgoing transcript right after
          // creating the new session file on /clear or /resume.
          if (captured && mtimeMs < boundFileMtimeMs - 2000) {
            knownFileMtimes.set(file, mtimeMs)
            continue
          }
          if (input.shouldDeferNewSession?.({ id, mtimeMs, lineageMatch })) {
            deferred = true
            continue
          }
          knownFileMtimes.set(file, mtimeMs)
          if (!newest || mtimeMs > newest.mtimeMs) {
            newest = { file, id, mtimeMs }
          }
        }
      }
      if (newest) {
        const picked = newest as { file: string; id: string; mtimeMs: number }
        const emitted = emit(picked.id, picked.file, picked.mtimeMs)
        if (emitted) return emitted
      } else if (deferred) {
        return null
      }
    }

    return captured
  }

  const hasAnyDetector =
    globPatterns.length > 0 ||
    stdoutRegexes.length > 0 ||
    agyLastFiles.length > 0 ||
    kimiIndexFiles.length > 0 ||
    brand === 'opencode'

  const done = (async () => {
    if (!hasAnyDetector) return
    const deadline = input.timeoutMs ? Date.now() + input.timeoutMs : Number.POSITIVE_INFINITY
    const fastUntil = Date.now() + 12000
    while (!stopped && !signal.aborted && Date.now() < deadline) {
      probeOnce()
      const interval = Date.now() < fastUntil ? 350 : 1500
      await new Promise<void>((r) => {
        const timer = setTimeout(r, interval)
        timer.unref?.()
        if (signal.aborted) {
          clearTimeout(timer)
          r()
        }
      })
    }
  })()

  return {
    flushNow: () => probeOnce(),
    stop: () => {
      probeOnce()
      stopped = true
    },
    done,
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
    return existsSync(path) && statSync(path).isFile()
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
    for (const file of listFilesMatching(pattern)) {
      if (!found.includes(file)) found.push(file)
    }
  }
  if (brand === 'opencode') {
    for (const file of openCodeDbCandidates(roots)) addFile(file)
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
        addGlob(join(root, '.gemini', 'tmp', '*', 'chats', `*${sessionId}*.json`))
        addGlob(join(root, 'tmp', '*', 'chats', `*${sessionId}*.json`))
        break
      }
      case 'qwen': {
        addGlob(join(root, '.qwen', 'sessions', '**', `*${sessionId}*.json`))
        addGlob(join(root, 'sessions', '**', `*${sessionId}*.json`))
        break
      }
    }
  }

  return found
}
