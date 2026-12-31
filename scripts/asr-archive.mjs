import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream, mkdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'

export const TAR_REQUIREMENT_MESSAGE =
  'Safe model-archive reading requires a system `tar` with bzip2 support (bsdtar or GNU tar; preinstalled on macOS, Linux CI runners, and Windows 10+/GitHub runners)'

const LIST_TIMEOUT_MS = 60_000
const EXTRACT_TIMEOUT_MS = 15 * 60_000
const MAX_LISTING_BYTES = 16 * 1024 * 1024
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/

const hasControlChar = (text) => {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

// Pure member-path validation (rejects traversal, absolute/drive/UNC/backslash/control-char names).
export const normalizeArchivePath = (rawName) => {
  if (typeof rawName !== 'string' || rawName.length === 0) {
    throw new Error('archive member has an empty name')
  }
  if (hasControlChar(rawName)) {
    throw new Error(`archive member contains control characters: ${JSON.stringify(rawName)}`)
  }
  if (rawName.includes('\\')) {
    throw new Error(`archive member uses backslash separators: ${JSON.stringify(rawName)}`)
  }
  if (rawName.startsWith('/') || WINDOWS_DRIVE_RE.test(rawName)) {
    throw new Error(`archive member is an absolute or drive path: ${JSON.stringify(rawName)}`)
  }
  const name = rawName.endsWith('/') ? rawName.slice(0, -1) : rawName
  if (name.length === 0) throw new Error(`archive member resolves to an empty path: ${rawName}`)
  const parts = name.split('/')
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') {
      throw new Error(`archive member has an unsafe path segment: ${JSON.stringify(rawName)}`)
    }
  }
  return name
}

const MODE_TOKEN_RE = /^([-.dlcbpsh])[rwxstST-]{9,10}$/

const classifyVerboseEntry = (line) => {
  const mode = line.split(/\s+/, 1)[0] ?? ''
  if (!MODE_TOKEN_RE.test(mode)) return 'unknown'
  if (/\s->\s/.test(line) || /\slink to\s/.test(line)) return 'link'
  const typeChar = mode[0]
  if (typeChar === '-' || typeChar === '.') return 'file'
  if (typeChar === 'd') return 'dir'
  if (typeChar === 'l' || typeChar === 'h') return 'link'
  return 'special'
}

// Pairs verbatim names (`tar -tjf`) with verbose listing (`tar -tvjf`) to check every member's
// path and type, enforces a single top-level archive root (matching `expectedRoot`), and rejects
// symlinks/hardlinks/devices/duplicates (case-insensitive for cross-platform extraction safety).
export const validateArchiveEntries = (names, verboseLines, { expectedRoot } = {}) => {
  const cleanNames = names.filter((name) => name !== '')
  const cleanVerbose = verboseLines.filter((line) => line !== '')
  if (cleanNames.length === 0) throw new Error('archive listing is empty')
  if (cleanNames.length !== cleanVerbose.length) {
    throw new Error(
      `archive listing mismatch (${cleanNames.length} names vs ${cleanVerbose.length} verbose rows)`
    )
  }
  const entries = []
  const roots = new Set()
  const seenKeys = new Set()
  for (const [index, rawName] of cleanNames.entries()) {
    const path = normalizeArchivePath(rawName)
    const kind = classifyVerboseEntry(cleanVerbose[index] ?? '')
    if (kind !== 'file' && kind !== 'dir') {
      throw new Error(
        `archive member is not a regular file or directory (${kind}): ${JSON.stringify(rawName)}`
      )
    }
    const parts = path.split('/')
    const root = parts[0]
    if (expectedRoot && root !== expectedRoot) {
      throw new Error(`archive member escapes expected root ${expectedRoot}: ${path}`)
    }
    roots.add(root)
    const fileKey = `file:${path.toLowerCase()}`
    const dirKey = `dir:${path.toLowerCase()}`
    if (kind === 'file') {
      if (seenKeys.has(fileKey)) throw new Error(`duplicate archive member: ${path}`)
      if (seenKeys.has(dirKey)) throw new Error(`archive member conflicts with a dir: ${path}`)
      seenKeys.add(fileKey)
    } else {
      if (seenKeys.has(fileKey)) {
        throw new Error(`archive member conflicts with a file entry: ${path}`)
      }
      seenKeys.add(dirKey)
    }
    const rel = parts.slice(1).join('/')
    const isRootDir = kind === 'dir' && parts.length === 1
    if (!isRootDir && rel.length === 0) {
      throw new Error(`archive member is not under a single top-level directory: ${path}`)
    }
    entries.push({ member: path, rel, kind })
  }
  if (roots.size !== 1) {
    throw new Error(`archive must contain a single top-level directory (found ${roots.size})`)
  }
  return { root: [...roots][0], entries }
}

export const resolveArchiveMembers = (validated, pinnedFiles) => {
  const byRel = new Map()
  for (const entry of validated.entries) {
    if (entry.kind === 'file') byRel.set(entry.rel, entry.member)
  }
  return pinnedFiles.map((file) => {
    const member = byRel.get(file.archiveMember)
    if (!member) {
      throw new Error(`pinned member missing from archive: ${file.archiveMember}`)
    }
    return { ...file, member }
  })
}

const defaultListTar = (archivePath) => {
  const run = (flags) => {
    const result = spawnSync('tar', [...flags, archivePath], {
      encoding: 'utf8',
      timeout: LIST_TIMEOUT_MS,
      maxBuffer: MAX_LISTING_BYTES,
    })
    if (result.error) {
      const code = result.error.code ? ` (${result.error.code})` : ''
      throw new Error(`${TAR_REQUIREMENT_MESSAGE}: ${result.error.message}${code}`)
    }
    if (result.status !== 0) {
      throw new Error(
        `${TAR_REQUIREMENT_MESSAGE}: tar ${flags.join(' ')} exited ${result.status}: ${(result.stderr || '').trim()}`
      )
    }
    return result.stdout.split('\n')
  }
  return { names: run(['-tjf']), verbose: run(['-tvjf']) }
}

const defaultStreamMember = (archivePath, member, destPath) =>
  new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash('sha256')
    let bytes = 0
    const child = spawn('tar', ['-xOjf', archivePath, '--', member], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const out = createWriteStream(destPath, { flags: 'wx', mode: 0o600 })
    let stderr = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), EXTRACT_TIMEOUT_MS)
    let settled = false
    const fail = (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.kill('SIGKILL')
      out.destroy()
      rejectPromise(err)
    }
    child.on('error', (err) =>
      fail(new Error(`${TAR_REQUIREMENT_MESSAGE}: ${err.message} (${err.code ?? 'spawn'})`))
    )
    out.on('error', (err) => fail(err))
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4096) stderr += String(chunk)
    })
    child.stdout.on('data', (chunk) => {
      hash.update(chunk)
      bytes += chunk.length
    })
    child.stdout.pipe(out)
    let exitDone = false
    let outDone = false
    const finish = () => {
      if (settled || !exitDone || !outDone) return
      settled = true
      clearTimeout(timer)
      if (exitCode !== 0) {
        rejectPromise(
          new Error(`tar extraction failed for ${member} (exit ${exitCode}): ${stderr.trim()}`)
        )
        return
      }
      resolvePromise({ bytes, sha256: hash.digest('hex') })
    }
    let exitCode = null
    child.on('close', (code) => {
      exitCode = code
      exitDone = true
      finish()
    })
    out.on('close', () => {
      outDone = true
      finish()
    })
  })

// Streams ONLY pinned regular members from a validated .tar.bz2 into flat files under destDir,
// verifying byte size + SHA-256 before atomically renaming (mismatch fails hard, no leftovers).
export const extractPinnedArchiveMembers = async ({
  archivePath,
  archiveStem,
  files,
  destDir,
  listTar = defaultListTar,
  streamMember = defaultStreamMember,
}) => {
  if (!Array.isArray(files) || files.some((file) => typeof file.archiveMember !== 'string')) {
    throw new Error('extractPinnedArchiveMembers requires files with archiveMember entries')
  }
  const { names, verbose } = listTar(archivePath)
  const validated = validateArchiveEntries(names, verbose, { expectedRoot: archiveStem })
  const selected = resolveArchiveMembers(validated, files)
  mkdirSync(destDir, { recursive: true })
  const results = []
  for (const file of selected) {
    const target = join(destDir, file.name)
    const partial = `${target}.partial`
    rmSync(partial, { force: true })
    try {
      const actual = await streamMember(archivePath, file.member, partial)
      if (actual.bytes !== file.bytes) {
        throw new Error(
          `Extracted ${file.archiveMember} has ${actual.bytes} bytes, expected ${file.bytes}`
        )
      }
      if (actual.sha256 !== file.sha256) {
        throw new Error(
          `SHA-256 mismatch for extracted ${file.archiveMember}: got ${actual.sha256}, expected ${file.sha256}`
        )
      }
      renameSync(partial, target)
      results.push({ file: file.name, state: 'extracted' })
    } catch (err) {
      rmSync(partial, { force: true })
      throw err
    }
  }
  return results
}
