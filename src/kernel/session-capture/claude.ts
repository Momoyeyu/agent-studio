import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { normalizePathKey, readHeadUtf8 } from './fs.ts'
import type { TranscriptSink } from './types.ts'

interface ClaudeSessionHead {
  cwd: string | null
  rootUuid: string | null
  summaryLeafUuid: string | null
  compactParentUuid: string | null
  logicalParentUuid: string | null
  firstParentUuid: string | null
}

const applyClaudeHeadLine = (head: ClaudeSessionHead, parsed: Record<string, unknown>): void => {
  const snapshot = parsed.snapshot as { workingDirectory?: unknown } | undefined
  const attachment = parsed.attachment as { snapshot?: { workingDirectory?: unknown } } | undefined
  if (!head.cwd) {
    const found = parsed.cwd ?? snapshot?.workingDirectory ?? attachment?.snapshot?.workingDirectory
    if (typeof found === 'string' && found.trim()) head.cwd = normalizePathKey(found)
  }
  if (parsed.type === 'summary' && typeof parsed.leafUuid === 'string' && !head.summaryLeafUuid) {
    head.summaryLeafUuid = parsed.leafUuid
  }
  if (parsed.isCompactSummary && typeof parsed.parentUuid === 'string' && !head.compactParentUuid) {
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
}

export const readClaudeSessionHead = (file: string): ClaudeSessionHead => {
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
      applyClaudeHeadLine(head, JSON.parse(trimmed) as Record<string, unknown>)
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

const linksToBoundTail = (head: ClaudeSessionHead, tailUuids: Set<string>): boolean =>
  Boolean(head.summaryLeafUuid && tailUuids.has(head.summaryLeafUuid)) ||
  Boolean(head.compactParentUuid && tailUuids.has(head.compactParentUuid)) ||
  Boolean(head.logicalParentUuid && tailUuids.has(head.logicalParentUuid)) ||
  Boolean(
    head.firstParentUuid &&
      head.firstParentUuid !== head.rootUuid &&
      tailUuids.has(head.firstParentUuid)
  )

export interface ClaudeLineageTracker {
  matches: (
    boundFile: string | null,
    candidateFile: string,
    normalizedCwd: string
  ) => boolean | null
}

// Caches the bound transcript's root UUID and tail UUIDs to recognize /clear, compact, and
// --resume forks of the same Claude conversation. Returns null when the cwd belongs elsewhere.
export const createClaudeLineageTracker = (): ClaudeLineageTracker => {
  let anchorFile: string | null = null
  let rootUuid: string | null = null
  let tailKey = ''
  let tailUuids = new Set<string>()

  const refreshTail = (boundFile: string) => {
    try {
      const st = statSync(boundFile)
      const key = `${st.mtimeMs}:${st.size}`
      if (tailKey !== key) {
        tailKey = key
        tailUuids = readTailUuidSet(boundFile)
      }
    } catch {}
  }

  return {
    matches: (boundFile, candidateFile, normalizedCwd) => {
      const head = readClaudeSessionHead(candidateFile)
      if (head.cwd && head.cwd !== normalizedCwd) return null
      if (!boundFile) return false
      if (anchorFile !== boundFile) {
        anchorFile = boundFile
        rootUuid = readClaudeSessionHead(boundFile).rootUuid
        tailKey = ''
      }
      if (rootUuid && head.rootUuid && head.rootUuid === rootUuid) return true
      if (
        head.summaryLeafUuid ||
        head.compactParentUuid ||
        head.logicalParentUuid ||
        head.firstParentUuid
      ) {
        refreshTail(boundFile)
        return linksToBoundTail(head, tailUuids)
      }
      return false
    },
  }
}

export const locateClaudeTranscripts = (
  root: string,
  sessionId: string,
  cwdSlug: string,
  sink: TranscriptSink
) => {
  sink.addFile(join(root, '.claude', 'projects', cwdSlug, `${sessionId}.jsonl`))
  sink.addFile(join(root, 'projects', cwdSlug, `${sessionId}.jsonl`))
  if (sink.found.length === 0) {
    sink.addGlob(join(root, '.claude', 'projects', '*', `${sessionId}.jsonl`))
    sink.addGlob(join(root, 'projects', '*', `${sessionId}.jsonl`))
  }
}
