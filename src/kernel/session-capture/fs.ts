import {
  closeSync,
  type Dirent,
  existsSync,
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
import type { SessionCaptureSpec } from '../../shared/types.ts'
import type { TranscriptSink } from './types.ts'

const TRAILING_UUID = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
export const UUID_EXACT =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const DUAL_TRAILING_UUID = new RegExp(`(${UUID_EXACT.source})_${UUID_EXACT.source}$`)

export const isExistingFile = (path: string): boolean => {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

export const statOrNull = (file: string): Stats | null => {
  try {
    return statSync(file)
  } catch {
    return null
  }
}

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
export const listFilesMatching = (expanded: string, fresh = false): string[] => {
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
    return globSync(pattern).filter(isExistingFile)
  } catch {
    return []
  }
}

export const sessionIdFromFile = (file: string): string => {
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

export const safeReadJson = <T = Record<string, unknown>>(file: string): T | null => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T
  } catch {
    return null
  }
}

export const normalizePathKey = (p: string): string => {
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

const brandGlobPatterns = (brand: string, root: string, cwdSlug: string): string[] => {
  switch (brand) {
    case 'claude':
      return [
        join(root, '.claude', 'projects', cwdSlug, '*.jsonl'),
        join(root, 'projects', cwdSlug, '*.jsonl'),
      ]
    case 'codex':
      return [
        join(root, '.codex', 'sessions', '**', '*.jsonl'),
        join(root, 'sessions', '**', '*.jsonl'),
      ]
    case 'gemini':
      return [
        join(root, '.gemini', 'tmp', '*', 'chats', '*.jsonl'),
        join(root, '.gemini', 'tmp', '*', 'chats', '*.json'),
        join(root, 'tmp', '*', 'chats', '*.jsonl'),
        join(root, 'tmp', '*', 'chats', '*.json'),
      ]
    case 'qwen':
      return [
        join(root, '.qwen', 'projects', '*', 'chats', '*.jsonl'),
        join(root, 'projects', '*', 'chats', '*.jsonl'),
        join(root, '.qwen', 'tmp', '*', 'chats', '*.jsonl'),
        join(root, '.qwen', 'tmp', '*', 'chats', '*.json'),
        join(root, 'tmp', '*', 'chats', '*.jsonl'),
        join(root, 'tmp', '*', 'chats', '*.json'),
      ]
    case 'kimi':
      return [
        join(root, '.kimi-code', 'sessions', '*', '*', 'agents', 'main', 'wire.jsonl'),
        join(root, '.kimi-code', 'sessions', '*', '*', 'state.json'),
        join(root, 'sessions', '*', '*', 'agents', 'main', 'wire.jsonl'),
        join(root, 'sessions', '*', '*', 'state.json'),
        join(root, '.kimi', 'sessions', '*', '*', 'context.jsonl'),
        join(root, '.kimi', 'sessions', '*', '*', 'wire.jsonl'),
        join(root, 'sessions', '*', '*', 'context.jsonl'),
      ]
    case 'agy':
      return [
        join(root, '.gemini', 'antigravity-cli', 'conversations', '*.db'),
        join(root, 'antigravity-cli', 'conversations', '*.db'),
        join(root, 'conversations', '*.db'),
      ]
    default:
      return []
  }
}

export const buildBrandGlobPatterns = (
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
    for (const pattern of brandGlobPatterns(brand, root, cwdSlug)) push(pattern)
  }

  return patterns
}

export const readHeadUtf8 = (file: string, maxBytes: number): string => {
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

export const createTranscriptSink = (): TranscriptSink => {
  const found: string[] = []
  return {
    found,
    addFile: (path) => {
      if (isExistingFile(path) && !found.includes(path)) found.push(path)
    },
    addGlob: (pattern) => {
      for (const file of listFilesMatching(pattern, true)) {
        if (!found.includes(file)) found.push(file)
      }
    },
  }
}
