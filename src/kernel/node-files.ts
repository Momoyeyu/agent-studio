import type { Dirent } from 'node:fs'
import { readdir, realpath, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { NodeFileListResult } from '../shared/file-list-types.ts'
import { runReadonlyGit } from './node-diff-git.ts'

export const MAX_NODE_FILES = 20_000
export const MAX_NODE_PATH_BYTES = 1536 * 1024
export const MAX_NODE_DIRS = 5000
export const MAX_NODE_DIR_BYTES = 256 * 1024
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
  maxDirs?: number
  maxDirBytes?: number
}

interface ListLimits {
  maxFiles: number
  maxPathBytes: number
  maxDirs: number
  maxDirBytes: number
}

interface CappedList {
  entries: string[]
  truncated: boolean
}

interface CacheEntry {
  at: number
  result: NodeFileListResult
}

const cache = new Map<string, CacheEntry>()

export const resetNodeFileListCache = (): void => {
  cache.clear()
}

const emptyWalkResult = (): NodeFileListResult => ({
  files: [],
  dirs: [],
  truncated: false,
  source: 'walk',
})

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

const applyCaps = (sorted: readonly string[], maxEntries: number, maxBytes: number): CappedList => {
  const entries: string[] = []
  let bytes = 0
  for (const relPath of sorted) {
    const nextBytes = pathBytes(relPath)
    if (entries.length >= maxEntries || bytes + nextBytes > maxBytes) {
      return { entries, truncated: true }
    }
    entries.push(relPath)
    bytes += nextBytes
  }
  return { entries, truncated: false }
}

const buildResult = (
  files: readonly string[],
  dirs: readonly string[],
  limits: ListLimits,
  source: NodeFileListResult['source']
): NodeFileListResult => {
  const cappedFiles = applyCaps(files, limits.maxFiles, limits.maxPathBytes)
  const cappedDirs = applyCaps(dirs, limits.maxDirs, limits.maxDirBytes)
  return {
    files: cappedFiles.entries,
    dirs: cappedDirs.entries,
    truncated: cappedFiles.truncated || cappedDirs.truncated,
    source,
  }
}

const addAncestors = (relPath: string, dirs: Set<string>): void => {
  let slash = relPath.indexOf('/')
  while (slash !== -1) {
    dirs.add(relPath.slice(0, slash))
    slash = relPath.indexOf('/', slash + 1)
  }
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
  const files = new Set<string>()
  const dirs = new Set<string>()
  for (const raw of res.stdout.split('\0')) {
    const rel = normalizeRelPath(raw)
    if (!rel) continue
    files.add(rel)
    addAncestors(rel, dirs)
  }
  return buildResult([...files].sort(), [...dirs].sort(), limits, 'git')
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
  const dirs: string[] = []
  const queue: string[] = ['']
  let fileBytes = 0
  let dirBytes = 0
  let filesDone = false
  let dirsDone = false

  for (let head = 0; head < queue.length && (!filesDone || !dirsDone); head += 1) {
    if (head >= MAX_WALK_DIRS) {
      filesDone = true
      dirsDone = true
      break
    }
    const relDir = queue[head] ?? ''
    if (relDir && !dirsDone) {
      const nextBytes = pathBytes(relDir)
      if (dirs.length >= limits.maxDirs || dirBytes + nextBytes > limits.maxDirBytes) {
        dirsDone = true
      } else {
        dirs.push(relDir)
        dirBytes += nextBytes
      }
    }
    const entries = await readDirSafe(relDir ? join(cwd, relDir) : cwd)
    for (const dirent of entries) {
      if (dirent.isDirectory()) {
        if (!isSkippedDir(dirent.name))
          queue.push(relDir ? `${relDir}/${dirent.name}` : dirent.name)
        continue
      }
      // Symlinks, sockets, and `.git` gitfiles are never listed by the walk fallback.
      if (filesDone || !dirent.isFile() || dirent.name === '.git') continue
      const relPath = relDir ? `${relDir}/${dirent.name}` : dirent.name
      const nextBytes = pathBytes(relPath)
      if (files.length >= limits.maxFiles || fileBytes + nextBytes > limits.maxPathBytes) {
        filesDone = true
        continue
      }
      files.push(relPath)
      fileBytes += nextBytes
    }
  }
  files.sort()
  dirs.sort()
  return { files, dirs, truncated: filesDone || dirsDone, source: 'walk' }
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
    maxDirs: options.maxDirs ?? MAX_NODE_DIRS,
    maxDirBytes: options.maxDirBytes ?? MAX_NODE_DIR_BYTES,
  }
  const cacheKey = [
    realCwd,
    limits.maxFiles,
    limits.maxPathBytes,
    limits.maxDirs,
    limits.maxDirBytes,
  ].join('\0')
  if (!options.force) {
    const cached = readCache(cacheKey, Date.now())
    if (cached) return cached
  }

  const result = (await collectFromGit(realCwd, limits)) ?? (await collectFromWalk(realCwd, limits))
  writeCache(cacheKey, Date.now(), result)
  return result
}
