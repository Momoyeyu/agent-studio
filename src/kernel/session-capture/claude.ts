import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { normalizePathKey, readHeadUtf8 } from './fs.ts'
import type { TranscriptSink } from './types.ts'

interface ClaudeSessionHead {
  cwd: string | null
}

interface ClaudeTail {
  uuids: Set<string>
  tipUuid: string | null
  summaryLinks: string[]
  recordLinks: Array<{ uuid: string | null; parentUuid: string | null }>
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const FALLBACK_UUID_RE =
  /"(uuid|parentUuid|leafUuid|logicalParentUuid|compactParentUuid)"\s*:\s*"([0-9a-fA-F-]{36})"/g

const asUuid = (value: unknown): string | null =>
  typeof value === 'string' && UUID_RE.test(value) ? value : null

export const readClaudeSessionHead = (file: string): ClaudeSessionHead => {
  let cwd: string | null = null
  for (const line of readHeadUtf8(file, 16384).split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>
      const snapshot = parsed.snapshot as { workingDirectory?: unknown } | undefined
      const attachment = parsed.attachment as
        | { snapshot?: { workingDirectory?: unknown } }
        | undefined
      const found =
        parsed.cwd ?? snapshot?.workingDirectory ?? attachment?.snapshot?.workingDirectory
      if (typeof found === 'string' && found.trim()) {
        cwd = normalizePathKey(found)
        break
      }
    } catch {
      // Skip partial trailing line while the CLI is writing.
    }
  }
  return { cwd }
}

const MAX_TAIL_READ_BYTES = 1024 * 1024
const OVERSIZED_RECORD_HEAD_BYTES = 8192

const readTailText = (file: string, maxBytes: number): { text: string; hasFullLine: boolean } => {
  let fd: number | null = null
  try {
    fd = openSync(file, 'r')
    const size = fstatSync(fd).size
    const start = Math.max(0, size - maxBytes)
    const buf = Buffer.alloc(size - start)
    const bytesRead = readSync(fd, buf, 0, buf.length, start)
    const text = buf.subarray(0, bytesRead).toString('utf8')
    if (start === 0) return { text, hasFullLine: true }
    const firstNewline = text.indexOf('\n')
    if (firstNewline < 0 || firstNewline === text.length - 1) {
      return { text: '', hasFullLine: false }
    }
    return { text: text.slice(firstNewline + 1), hasFullLine: true }
  } catch {
    return { text: '', hasFullLine: true }
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

const parseTailRecord = (trimmed: string, tail: ClaudeTail, orderedUuids: string[]): void => {
  let parsed: Record<string, unknown> | null = null
  try {
    parsed = JSON.parse(trimmed) as Record<string, unknown>
  } catch {
    // Fall back to regex extraction for truncated or oversized records.
  }
  if (parsed) {
    const uuid = asUuid(parsed.uuid)
    const parentUuid = asUuid(parsed.parentUuid)
    if (uuid) {
      tail.uuids.add(uuid)
      orderedUuids.push(uuid)
    }
    if (typeof parsed.parentUuid === 'string' || uuid) {
      tail.recordLinks.push({ uuid, parentUuid })
    }
    if (parsed.type === 'summary') {
      const leaf = asUuid(parsed.leafUuid)
      if (leaf) tail.summaryLinks.push(leaf)
    }
    const logical = asUuid(parsed.logicalParentUuid)
    if (logical) tail.summaryLinks.push(logical)
    if (parsed.isCompactSummary && parentUuid) tail.summaryLinks.push(parentUuid)
    return
  }
  const fields = new Map<string, string>()
  for (const match of trimmed.matchAll(FALLBACK_UUID_RE)) {
    if (match[1] && match[2]) fields.set(match[1], match[2])
  }
  const uuid = fields.get('uuid') ?? null
  if (uuid) {
    tail.uuids.add(uuid)
    orderedUuids.push(uuid)
  }
  tail.recordLinks.push({ uuid, parentUuid: fields.get('parentUuid') ?? null })
  for (const key of ['leafUuid', 'logicalParentUuid', 'compactParentUuid']) {
    const value = fields.get(key)
    if (value) tail.summaryLinks.push(value)
  }
}

// Reads the tail window, expanding backwards (up to 1MB) when a single trailing tool-result line
// exceeds the window so its leading uuid/parentUuid still anchor the lineage tip.
export const readClaudeTail = (file: string, maxBytes = 65536): ClaudeTail => {
  const tail: ClaudeTail = {
    uuids: new Set(),
    tipUuid: null,
    summaryLinks: [],
    recordLinks: [],
  }
  const orderedUuids: string[] = []
  const limit = Math.max(maxBytes, MAX_TAIL_READ_BYTES)
  let windowBytes = maxBytes
  while (true) {
    const { text, hasFullLine } = readTailText(file, windowBytes)
    for (const rawLine of text.split('\n')) {
      const trimmed = rawLine.trim()
      if (!trimmed.startsWith('{')) continue
      // Oversized records keep their top-level uuid/parentUuid in the first few KB; scanning the
      // line head via regex fallback avoids JSON-parsing a multi-hundred-KB tool result.
      const head =
        trimmed.length > maxBytes ? trimmed.slice(0, OVERSIZED_RECORD_HEAD_BYTES) : trimmed
      parseTailRecord(head, tail, orderedUuids)
    }
    if (hasFullLine || windowBytes >= limit) break
    windowBytes = Math.min(windowBytes * 2, limit)
  }
  tail.tipUuid = orderedUuids.at(-1) ?? null
  return tail
}

const tailContinuesFrom = (candidate: ClaudeTail, bound: ClaudeTail): boolean => {
  const boundSummaries = new Set(bound.summaryLinks)
  for (const link of candidate.summaryLinks) {
    if (!boundSummaries.has(link) && bound.uuids.has(link)) return true
  }
  for (const record of candidate.recordLinks) {
    if (record.uuid && bound.uuids.has(record.uuid)) continue
    // Transcripts are immutable once written: only a copy/continuation of `bound` can contain a
    // record parented directly to bound's tip. Diverged siblings never see each other's tip.
    if (record.parentUuid && record.parentUuid === bound.tipUuid) return true
  }
  // `claude --resume` copies the transcript verbatim before appending the first new turn.
  return Boolean(candidate.tipUuid && bound.tipUuid && candidate.tipUuid === bound.tipUuid)
}

export interface ClaudeLineageTracker {
  matches: (
    boundFile: string | null,
    candidateFile: string,
    normalizedCwd: string
  ) => boolean | null
}

// Matches only direct continuations of the bound transcript's tail (copy-fork tip, a new turn
// parented to the bound tip, or a compact summary pointing into the bound tail). Sibling forks
// share rootUuid and early history but have diverged tails, so rootUuid alone is never sufficient.
export const createClaudeLineageTracker = (): ClaudeLineageTracker => {
  const cache = new Map<string, { key: string; tail: ClaudeTail }>()

  const getTail = (file: string): ClaudeTail => {
    try {
      const st = statSync(file)
      const key = `${st.mtimeMs}:${st.size}`
      const cached = cache.get(file)
      if (cached && cached.key === key) return cached.tail
      const tail = readClaudeTail(file)
      if (cache.size > 32) cache.clear()
      cache.set(file, { key, tail })
      return tail
    } catch {
      return readClaudeTail(file)
    }
  }

  return {
    matches: (boundFile, candidateFile, normalizedCwd) => {
      const head = readClaudeSessionHead(candidateFile)
      if (head.cwd && head.cwd !== normalizedCwd) return null
      if (!boundFile || boundFile === candidateFile) return false
      const bound = getTail(boundFile)
      if (!bound.tipUuid) return false
      return tailContinuesFrom(getTail(candidateFile), bound)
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
