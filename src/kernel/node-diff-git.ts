import { execFile } from 'node:child_process'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import type { DiffFileStatus, NodeDiffFilePatch } from '../shared/diff-types.ts'
import { auxiliaryProcessEnv } from './auxiliary-env.ts'

export const MAX_PATCH_BYTES = 512 * 1024
export const MAX_PATCH_LINES = 5000
const MAX_UNTRACKED_READ_BYTES = 256 * 1024
const MAX_CONCURRENCY = 4
const GIT_TIMEOUT_MS = 5000
const MAX_BUFFER_BYTES = 8 * 1024 * 1024
export const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

let activeCount = 0
const waitQueue: Array<() => void> = []

const acquireSlot = (): Promise<void> => {
  if (activeCount < MAX_CONCURRENCY) {
    activeCount += 1
    return Promise.resolve()
  }
  return new Promise((resolveSlot) => {
    waitQueue.push(() => {
      activeCount += 1
      resolveSlot()
    })
  })
}

const releaseSlot = (): void => {
  activeCount = Math.max(0, activeCount - 1)
  const next = waitQueue.shift()
  if (next) next()
}

export interface CommandResult {
  code: number
  stdout: string
  stderr: string
  timedOut?: boolean
}

// Worktree config can run programs (fsmonitor, diff drivers): never hand them Studio tokens.
const gitEnv = (): NodeJS.ProcessEnv => ({
  ...auxiliaryProcessEnv(process.env),
  GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0',
  LC_ALL: 'C',
})

export const runReadonlyGit = async (
  cwd: string,
  args: readonly string[],
  timeoutMs = GIT_TIMEOUT_MS
): Promise<CommandResult> => {
  await acquireSlot()
  try {
    return await new Promise<CommandResult>((resolveResult) => {
      execFile(
        'git',
        [
          '--no-optional-locks',
          '--literal-pathspecs',
          '-c',
          'core.pager=cat',
          '-c',
          'color.ui=false',
          '-c',
          'core.fsmonitor=false',
          ...args,
        ],
        {
          cwd,
          env: gitEnv(),
          timeout: timeoutMs,
          maxBuffer: MAX_BUFFER_BYTES,
          windowsHide: true,
          encoding: 'utf8',
        },
        (error, stdout, stderr) => {
          const err = error as
            | (NodeJS.ErrnoException & {
                code?: number | string
                killed?: boolean
                signal?: string | null
              })
            | null
          const timedOut = Boolean(err?.killed || err?.signal === 'SIGTERM')
          let code = 0
          if (typeof err?.code === 'number') code = err.code
          else if (err) code = 1
          resolveResult({ code, stdout: stdout ?? '', stderr: stderr ?? '', timedOut })
        }
      )
    })
  } finally {
    releaseSlot()
  }
}

export const probePrUrl = async (cwd: string): Promise<string | null> => {
  await acquireSlot()
  try {
    return await new Promise<string | null>((resolveResult) => {
      execFile(
        'gh',
        ['pr', 'view', '--json', 'url', '-q', '.url'],
        {
          cwd,
          env: {
            ...auxiliaryProcessEnv(process.env),
            GH_PROMPT_DISABLED: '1',
            GIT_TERMINAL_PROMPT: '0',
            LC_ALL: 'C',
          },
          timeout: 3000,
          maxBuffer: 256 * 1024,
          windowsHide: true,
          encoding: 'utf8',
        },
        (error, stdout) => {
          if (error) {
            resolveResult(null)
            return
          }
          const url = (stdout ?? '').trim()
          resolveResult(/^https?:\/\/\S+$/i.test(url) ? url : null)
        }
      )
    })
  } catch {
    return null
  } finally {
    releaseSlot()
  }
}

export interface StatusEntry {
  path: string
  oldPath: string | null
  status: DiffFileStatus
  untracked: boolean
}

const mapStatusCode = (xy: string): DiffFileStatus => {
  if (xy === '??') return 'untracked'
  if (xy.includes('U') || xy === 'AA' || xy === 'DD') return 'conflicted'
  if (xy[0] === 'R' || xy[1] === 'R') return 'renamed'
  if (xy[0] === 'D' || xy[1] === 'D') return 'deleted'
  if (xy[0] === 'A') return 'added'
  return 'modified'
}

export const parsePorcelainZ = (raw: string): StatusEntry[] => {
  const tokens = raw.split('\0')
  const out: StatusEntry[] = []
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i] ?? ''
    if (entry.length < 4) continue
    const xy = entry.slice(0, 2)
    if (xy === '!!') continue
    const path = entry.slice(3)
    const status = mapStatusCode(xy)
    let oldPath: string | null = null
    if (xy[0] === 'R' || xy[0] === 'C') {
      oldPath = tokens[i + 1] ?? null
      i += 1
    }
    out.push({ path, oldPath, status, untracked: xy === '??' })
  }
  return out
}

export interface NumstatEntry {
  added: number
  deleted: number
  binary: boolean
}

export const parseNumstatZ = (raw: string): Map<string, NumstatEntry> => {
  const map = new Map<string, NumstatEntry>()
  const tokens = raw.split('\0')
  for (let i = 0; i < tokens.length; i += 1) {
    const record = tokens[i]
    if (!record) continue
    const parts = record.split('\t')
    if (parts.length < 3) continue
    const binary = parts[0] === '-' || parts[1] === '-'
    const added = binary ? 0 : Number.parseInt(parts[0] ?? '0', 10) || 0
    const deleted = binary ? 0 : Number.parseInt(parts[1] ?? '0', 10) || 0
    let path = parts.slice(2).join('\t')
    if (path === '') {
      path = tokens[i + 2] ?? tokens[i + 1] ?? ''
      i += 2
    }
    if (path) map.set(path, { added, deleted, binary })
  }
  return map
}

const isInsideDir = (rootReal: string, targetReal: string): boolean => {
  const rel = relative(rootReal, targetReal)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

export const resolveSafeRepoPath = (
  cwd: string,
  relPath: string
): { absPath: string; exists: boolean; isFile: boolean } | null => {
  const normalized = relPath.replace(/\\/g, '/').trim()
  if (
    !normalized ||
    normalized.includes('\0') ||
    isAbsolute(normalized) ||
    /^[a-zA-Z]:/.test(normalized)
  ) {
    return null
  }
  if (normalized.split('/').some((seg) => seg === '..')) return null
  const rootAbs = resolve(cwd)
  const absPath = resolve(rootAbs, normalized)
  if (!isInsideDir(rootAbs, absPath)) return null
  try {
    const rootReal = realpathSync(rootAbs)
    const lst = lstatSync(absPath)
    const realTarget = realpathSync(absPath)
    if (!isInsideDir(rootReal, realTarget)) return null
    if (lst.isSymbolicLink()) return { absPath, exists: true, isFile: false }
    const st = statSync(absPath)
    return { absPath, exists: true, isFile: st.isFile() }
  } catch {
    try {
      const parentReal = realpathSync(dirname(absPath))
      const rootReal = realpathSync(rootAbs)
      if (!isInsideDir(rootReal, parentReal) && parentReal !== rootReal) return null
    } catch {
      // Deleted file whose parent directory was also removed is still safe for git diff by relative path.
    }
    return { absPath, exists: false, isFile: false }
  }
}

export const gitIndexMtime = async (cwd: string): Promise<number> => {
  const res = await runReadonlyGit(cwd, ['rev-parse', '--git-path', 'index'])
  if (res.code !== 0) return 0
  const indexPath = resolve(cwd, res.stdout.trim())
  try {
    return statSync(indexPath).mtimeMs
  } catch {
    return 0
  }
}

export const countLines = (text: string): number => {
  if (!text) return 0
  let count = 0
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) count += 1
  return text.endsWith('\n') ? count : count + 1
}

export const countPatchStats = (patch: string): { added: number; deleted: number } => {
  let added = 0
  let deleted = 0
  for (const line of patch.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) added += 1
    else if (line.startsWith('-')) deleted += 1
  }
  return { added, deleted }
}

const openRegularFileReadonly = (absPath: string): { fd: number; size: number } | null => {
  const lst = lstatSync(absPath)
  if (lst.isSymbolicLink() || !lst.isFile()) return null
  const fd = openSync(absPath, constants.O_RDONLY)
  return { fd, size: fstatSync(fd).size }
}

const closeQuietly = (fd: number): void => {
  try {
    closeSync(fd)
  } catch {
    // Ignore close errors.
  }
}

export const readUntrackedStats = (
  absPath: string
): { binary: boolean; added: number; tooLarge: boolean } => {
  let handle: { fd: number; size: number } | null = null
  try {
    handle = openRegularFileReadonly(absPath)
    if (!handle) return { binary: true, added: 0, tooLarge: false }
    const buffer = Buffer.allocUnsafe(Math.min(handle.size, MAX_PATCH_BYTES))
    const n = readSync(handle.fd, buffer, 0, buffer.length, 0)
    if (buffer.subarray(0, Math.min(n, 8192)).includes(0))
      return { binary: true, added: 0, tooLarge: false }
    const added = countLines(buffer.subarray(0, n).toString('utf8'))
    return {
      binary: false,
      added,
      tooLarge: handle.size > MAX_PATCH_BYTES || added > MAX_PATCH_LINES,
    }
  } catch {
    return { binary: true, added: 0, tooLarge: false }
  } finally {
    if (handle) closeQuietly(handle.fd)
  }
}

export const readUntrackedPatch = (absPath: string, base: NodeDiffFilePatch): NodeDiffFilePatch => {
  const untrackedBase: NodeDiffFilePatch = { ...base, status: 'untracked' }
  let handle: { fd: number; size: number } | null = null
  try {
    handle = openRegularFileReadonly(absPath)
    if (!handle) return { ...untrackedBase, binary: true }
    if (handle.size > MAX_PATCH_BYTES) return { ...untrackedBase, too_large: true }
    const buffer = Buffer.allocUnsafe(Math.min(handle.size, MAX_UNTRACKED_READ_BYTES))
    const n = readSync(handle.fd, buffer, 0, buffer.length, 0)
    if (buffer.subarray(0, Math.min(n, 8192)).includes(0)) return { ...untrackedBase, binary: true }
    const text = buffer.subarray(0, n).toString('utf8')
    const lines = text ? text.replace(/\n$/, '').split('\n') : []
    if (lines.length > MAX_PATCH_LINES)
      return { ...untrackedBase, too_large: true, added: lines.length }
    const header = [
      `diff --git a/${base.path} b/${base.path}`,
      'new file mode 100644',
      '--- /dev/null',
      `+++ b/${base.path}`,
      `@@ -0,0 +1,${lines.length} @@`,
    ].join('\n')
    const body = lines.map((l) => `+${l}`).join('\n')
    return {
      ...untrackedBase,
      patch: lines.length ? `${header}\n${body}\n` : `${header}\n`,
      truncated: handle.size > MAX_UNTRACKED_READ_BYTES,
      added: lines.length,
    }
  } catch {
    return untrackedBase
  } finally {
    if (handle) closeQuietly(handle.fd)
  }
}

const mapDiffLetter = (letter: string): DiffFileStatus => {
  if (letter === 'A') return 'added'
  if (letter === 'D') return 'deleted'
  if (letter === 'R') return 'renamed'
  if (letter === 'U') return 'conflicted'
  return 'modified'
}

export const parseNameStatusZ = (
  raw: string
): Map<string, { status: DiffFileStatus; oldPath: string | null }> => {
  const map = new Map<string, { status: DiffFileStatus; oldPath: string | null }>()
  const tokens = raw.split('\0')
  for (let i = 0; i < tokens.length - 1; i += 1) {
    const code = tokens[i] ?? ''
    if (!code) continue
    const letter = code[0] ?? 'M'
    const path = tokens[i + 1] ?? ''
    i += 1
    let oldPath: string | null = null
    if (letter === 'R' || letter === 'C') {
      oldPath = path
      i += 1
    }
    const nextPath = oldPath ? (tokens[i] ?? '') : path
    if (nextPath) map.set(nextPath, { status: mapDiffLetter(letter), oldPath })
  }
  return map
}
