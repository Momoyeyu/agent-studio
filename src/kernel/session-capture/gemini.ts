import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import {
  listFilesMatching,
  normalizePathKey,
  readFirstJsonLine,
  readHeadUtf8,
  UUID_EXACT,
} from './fs.ts'
import type { SessionFileMeta, TranscriptSink } from './types.ts'

// Gemini CLI hashes process.cwd() into ~/.gemini/tmp/<sha256>/chats; Qwen Code uses either that
// hash or a sanitized path slug under ~/.qwen/projects/<slug>/chats. Neither format guarantees a
// `cwd` field in the file, so the project directory name is the ownership boundary.
export const projectDirNamesForCwd = (cwd: string): Set<string> => {
  const names = new Set<string>()
  const addPath = (raw: string) => {
    const trimmed = raw.replace(/[\\/]+$/, '') || raw
    const slug = trimmed.replace(/[^a-zA-Z0-9]/g, '-')
    for (const variant of [slug, slug.replace(/^-+/, ''), slug.toLowerCase()]) {
      if (variant) names.add(variant)
    }
    names.add(createHash('sha256').update(trimmed).digest('hex'))
  }
  addPath(cwd)
  const resolved = resolve(cwd)
  addPath(resolved)
  try {
    addPath(realpathSync(resolved))
  } catch {
    // Best-effort realpath variant for symlinked cwds (e.g. macOS /tmp -> /private/tmp).
  }
  const normalized = normalizePathKey(cwd)
  addPath(normalized)
  if (process.platform === 'win32') {
    names.add(createHash('sha256').update(normalized.toLowerCase()).digest('hex'))
  }
  return names
}

export const chatFileMatchesProject = (
  file: string,
  meta: Pick<SessionFileMeta, 'cwd' | 'projectHash'>,
  normalizedCwd: string,
  rawCwd = normalizedCwd
): boolean => {
  if (meta.cwd) return meta.cwd === normalizedCwd
  const names = projectDirNamesForCwd(rawCwd)
  if (meta.projectHash && names.has(meta.projectHash)) return true
  return names.has(basename(dirname(dirname(file))))
}

// Shared by Gemini CLI and Qwen Code chat transcripts (.json documents or .jsonl lines).
export const readChatSessionMeta = (file: string): SessionFileMeta => {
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
  const projectHash = str(value?.projectHash)
  return {
    id: rawId && UUID_EXACT.test(rawId) ? rawId : null,
    cwd: rawCwd ? normalizePathKey(rawCwd) : null,
    parentId: null,
    projectHash,
    isSubagent,
    pending: !rawId && pending,
  }
}

export const locateGeminiTranscripts = (root: string, sessionId: string, sink: TranscriptSink) => {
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
        !sink.found.includes(file)
      ) {
        sink.found.push(file)
      }
    }
  }
}
