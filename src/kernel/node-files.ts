import type { Dirent } from 'node:fs'
import { readdir, realpath, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { NodeFileListResult } from '../shared/file-list-types.ts'
import { runReadonlyGit } from './node-diff-git.ts'

export const MAX_NODE_FILES = 20_000
export const MAX_NODE_PATH_BYTES = 1536 * 1024
const MAX_WALK_DIRS = 20_000
const CACHE_TTL_MS = 5000
const CACHE_MAX_ENTRIES = 32

const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'out',
  'build',
  '.next',
  'target',
  'coverage',
  '.venv',
  '__pycache__',
])

export interface ListNodeFilesOptions {
  force?: boolean
  maxFiles?: number
  maxPathBytes?: number
}

interface ListLimits {
  maxFiles: number
  maxPathBytes: number
}

interface CacheEntry {
  at: number
  result: NodeFileListResult
}

const cache = new Map<string, CacheEntry>()

export const resetNodeFileListCache = (): void => {
  cache.clear()
}

const emptyWalkResult = (): NodeFileListResult => ({ files: [], truncated: false, source: 'walk' })

const resolveCwd = async (cwd: string): Promise<string | null> => {
  if (!cwd.trim()) return null
  const abs = resolve(cwd)
  try {
    const info = await stat(abs)
    if (!info.isDirectory()) return null
    return await realpath(abs)
  } catch {
    return null
  }
}

const normalizeRelPath = (raw: string): string | null => {
  const posix = process.platform === 'win32' ? raw.replace(/\\/g, '/') : raw
  const rel = posix.startsWith('./') ? posix.slice(2) : posix
  if (!rel || rel.endsWith('/')) return null
  if (rel === '.git' || rel.startsWith('.git/')) return null
  return rel
}

const pathBytes = (relPath: string): number => Buffer.byteLength(relPath, 'utf8') + 1

const applyCaps = (
  sorted: readonly string[],
  limits: ListLimits,
  source: NodeFileListResult['source']
): NodeFileListResult => {
  const files: string[] = []
  let bytes = 0
  for (const relPath of sorted) {
    const nextBytes = pathBytes(relPath)
    if (files.length >= limits.maxFiles || bytes + nextBytes > limits.maxPathBytes) {
      return { files, truncated: true, source }
    }
    files.push(relPath)
    bytes += nextBytes
  }
  return { files, truncated: false, source }
}

const collectFromGit = async (
  cwd: string,
  limits: ListLimits
): Promise<NodeFileListResult | null> => {
  const res = await runReadonlyGit(cwd, [
    'ls-files',
    '--cached',
    '--others',
    '--exclude-standard',
    '-z',
  ])
  if (res.code !== 0 || res.timedOut) return null
  const unique = new Set<string>()
  for (const raw of res.stdout.split('\0')) {
    const rel = normalizeRelPath(raw)
    if (rel) unique.add(rel)
  }
  return applyCaps([...unique].sort(), limits, 'git')
}

const readDirSafe = async (absDir: string): Promise<Dirent[]> => {
  try {
    return await readdir(absDir, { withFileTypes: true })
  } catch {
    return []
  }
}

const isSkippedDir = (name: string): boolean => name.startsWith('.') || SKIP_DIRS.has(name)

const collectFromWalk = async (cwd: string, limits: ListLimits): Promise<NodeFileListResult> => {
  const files: string[] = []
  const queue: string[] = ['']
  let bytes = 0
  let truncated = false

  for (let head = 0; head < queue.length && !truncated; head += 1) {
    if (head >= MAX_WALK_DIRS) {
      truncated = true
      break
    }
    const relDir = queue[head] ?? ''
    const entries = await readDirSafe(relDir ? join(cwd, relDir) : cwd)
    for (const dirent of entries) {
      if (dirent.isDirectory()) {
        if (!isSkippedDir(dirent.name))
          queue.push(relDir ? `${relDir}/${dirent.name}` : dirent.name)
        continue
      }
      // Symlinks, sockets, and `.git` gitfiles are never listed by the walk fallback.
      if (!dirent.isFile() || dirent.name === '.git') continue
      const relPath = relDir ? `${relDir}/${dirent.name}` : dirent.name
      const nextBytes = pathBytes(relPath)
      if (files.length >= limits.maxFiles || bytes + nextBytes > limits.maxPathBytes) {
        truncated = true
        break
      }
      files.push(relPath)
      bytes += nextBytes
    }
  }
  files.sort()
  return { files, truncated, source: 'walk' }
}

const readCache = (key: string, nowMs: number): NodeFileListResult | null => {
  const hit = cache.get(key)
  if (!hit || nowMs - hit.at >= CACHE_TTL_MS) return null
  cache.delete(key)
  cache.set(key, hit)
  return hit.result
}

const writeCache = (key: string, nowMs: number, result: NodeFileListResult): void => {
  cache.delete(key)
  cache.set(key, { at: nowMs, result })
  while (cache.size > CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next()
    if (oldest.done) break
    cache.delete(oldest.value)
  }
}

export const listFilesInDirectory = async (
  cwd: string,
  options: ListNodeFilesOptions = {}
): Promise<NodeFileListResult> => {
  const realCwd = await resolveCwd(cwd)
  if (!realCwd) return emptyWalkResult()

  const limits: ListLimits = {
    maxFiles: options.maxFiles ?? MAX_NODE_FILES,
    maxPathBytes: options.maxPathBytes ?? MAX_NODE_PATH_BYTES,
  }
  const cacheKey = `${realCwd}\0${limits.maxFiles}\0${limits.maxPathBytes}`
  if (!options.force) {
    const cached = readCache(cacheKey, Date.now())
    if (cached) return cached
  }

  const result = (await collectFromGit(realCwd, limits)) ?? (await collectFromWalk(realCwd, limits))
  writeCache(cacheKey, Date.now(), result)
  return result
}
