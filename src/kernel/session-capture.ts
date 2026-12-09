import { existsSync, globSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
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
    key = realpathSync(resolved).replace(/[\\/]+$/, '')
  } catch {
    key = resolved.replace(/[\\/]+$/, '')
  }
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

const readCodexSessionCwd = (file: string): string | null => {
  try {
    const firstChunk = readFileSync(file, 'utf8').slice(0, 4096)
    const firstLine = firstChunk.split('\n')[0]
    if (!firstLine) return null
    const parsed = JSON.parse(firstLine) as { payload?: { cwd?: string }; cwd?: string }
    const found = parsed.payload?.cwd ?? parsed.cwd
    return typeof found === 'string' && found.trim() ? normalizePathKey(found) : null
  } catch {
    return null
  }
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

export const extractSessionIdFromCommand = (command: string | null | undefined): string | null => {
  const trimmed = command?.trim()
  if (!trimmed) return null
  const patterns = [
    /--conversation[=\s]+["']?([0-9a-fA-F-]{36})["']?/,
    /--resume[=\s]+["']?([A-Za-z0-9_.:-]+)["']?/,
    /(?:^|\s)resume\s+["']?([0-9a-fA-F-]{36}|[A-Za-z0-9_.:-]+)["']?/,
    /(?:--session|-S|-r)[=\s]+["']?([A-Za-z0-9_.:-]+)["']?/,
  ]
  for (const re of patterns) {
    const m = re.exec(trimmed)
    const id = m?.[1]?.trim()
    if (id && !id.startsWith('-') && id !== '<session-id>' && id !== '<id>') return id
  }
  return null
}

export interface SessionCaptureInput {
  spec: SessionCaptureSpec | undefined
  brand?: string
  preset?: Pick<CommandPreset, 'id' | 'base_preset_id' | 'command' | 'args' | 'env'> | null
  cwd: string
  startedAt: number
  getOutput: () => string
  signal: AbortSignal
  onCapture: (sessionId: string) => void
  timeoutMs?: number
  excludeSessionIds?: Iterable<string>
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
  const existingFiles = new Set<string>()
  for (const pat of globPatterns) {
    for (const file of listFilesMatching(pat)) existingFiles.add(file)
  }
  const initialAgyLast = new Map<string, string | null>()
  for (const file of agyLastFiles) {
    initialAgyLast.set(file, readAgyLastConversationForCwd(file, normalizedCwd))
  }
  const initialKimiIds = brand === 'kimi' ? snapshotKimiCodeIds(kimiIndexFiles) : new Set<string>()
  const initialOpenCodeIds = brand === 'opencode' ? snapshotOpenCodeIds(roots) : new Set<string>()
  for (const id of excludedIds) {
    initialKimiIds.add(id)
    initialOpenCodeIds.add(id)
  }

  let captured: string | null = null
  let stopped = false

  const emit = (sessionId: string): string | null => {
    const trimmed = sessionId.trim()
    if (!trimmed || excludedIds.has(trimmed)) return null
    if (!captured) {
      captured = trimmed
      onCapture(trimmed)
    }
    return captured
  }

  const probeOnce = (): string | null => {
    if (captured) return captured

    // 1. Check stdout regexes (handles exit banners & startup banners; skips excluded predecessor IDs)
    if (stdoutRegexes.length > 0) {
      const clean = stripAnsi(input.getOutput())
      for (const regex of stdoutRegexes) {
        const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`
        const globalRe = new RegExp(regex.source, flags)
        for (const match of clean.matchAll(globalRe)) {
          const candidate = match[1]?.trim()
          if (candidate && !excludedIds.has(candidate)) {
            const emitted = emit(candidate)
            if (emitted) return emitted
          }
        }
      }
    }

    // 2. For AGY: check workspace-keyed cache/last_conversations.json first (exact cwd match!)
    if (brand === 'agy') {
      for (const file of agyLastFiles) {
        const current = readAgyLastConversationForCwd(file, normalizedCwd)
        const before = initialAgyLast.get(file) ?? null
        if (
          current &&
          current !== before &&
          !excludedIds.has(current) &&
          UUID_EXACT.test(current)
        ) {
          try {
            if (statSync(file).mtimeMs >= startedAt - 2000) {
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
          if (entry && !initialKimiIds.has(entry.sessionId) && entry.workDir === normalizedCwd) {
            return emit(entry.sessionId)
          }
        }
      }
    }

    // 3. For OpenCode: check SQLite session table
    if (brand === 'opencode') {
      const found = queryNewestOpenCodeSession(roots, normalizedCwd, startedAt, initialOpenCodeIds)
      if (found) return emit(found)
    }

    // 4. Glob-based new session file detection across all roots (including wrapper homes!)
    if (globPatterns.length > 0) {
      let newest: { file: string; id: string; mtimeMs: number } | null = null
      for (const pat of globPatterns) {
        for (const file of listFilesMatching(pat)) {
          if (existingFiles.has(file)) continue
          try {
            const stat = statSync(file)
            if (stat.mtimeMs < startedAt - 2000) continue
            let id = ''
            if (brand === 'kimi') {
              if (
                file.endsWith('state.json') ||
                file.endsWith('wire.jsonl') ||
                file.endsWith('context.jsonl')
              ) {
                const parsed = readKimiSessionDirAndCwd(file)
                if (parsed.cwd && parsed.cwd !== normalizedCwd) continue
                id = parsed.id
              } else {
                id = sessionIdFromFile(file)
              }
            } else {
              id = sessionIdFromFile(file)
            }
            if (!id || excludedIds.has(id)) continue
            if (brand === 'agy' && file.endsWith('.db') && isAgyConversationInternal(file, id)) {
              continue
            }
            if (brand === 'codex') {
              const metaCwd = readCodexSessionCwd(file)
              if (metaCwd && metaCwd !== normalizedCwd) continue
            }
            if (!newest || stat.mtimeMs > newest.mtimeMs) {
              newest = { file, id, mtimeMs: stat.mtimeMs }
            }
          } catch {}
        }
      }
      if (newest) return emit(newest.id)
    }

    return null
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
    while (!stopped && !signal.aborted && !captured && Date.now() < deadline) {
      if (probeOnce()) return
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
  const handle = startSessionCapture({
    ...input,
    timeoutMs: input.timeoutMs ?? 25000,
  })
  await handle.done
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
