import { basename, join } from 'node:path'
import { normalizePathKey, readFirstJsonLine, sessionIdFromFile, UUID_EXACT } from './fs.ts'
import type { SessionFileMeta, TranscriptSink } from './types.ts'

export const codexThreadIdFromFilename = (file: string): string | null => {
  if (!/^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-/.test(basename(file))) return null
  const id = sessionIdFromFile(file)
  return UUID_EXACT.test(id) ? id : null
}

export const readCodexSessionMeta = (file: string): SessionFileMeta => {
  const { value, pending } = readFirstJsonLine(file)
  const payload = (
    value?.payload && typeof value.payload === 'object' ? value.payload : value
  ) as Record<string, unknown> | null
  const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
  const threadSource = payload?.thread_source ?? payload?.source
  const isSubagent =
    Boolean(payload?.subagent_kind) ||
    Boolean(payload?.agent_nickname) ||
    Boolean(payload?.agent_role) ||
    (typeof threadSource === 'string' && threadSource === 'subagent') ||
    Boolean(
      threadSource &&
        typeof threadSource === 'object' &&
        ('subagent' in threadSource || 'Subagent' in threadSource)
    )
  const rawId = str(payload?.session_id) ?? str(payload?.id) ?? str(value?.sessionId)
  const rawCwd = str(payload?.cwd) ?? str(value?.cwd)
  const parentId =
    str(payload?.forked_from_id) ??
    str(payload?.forked_from_thread_id) ??
    str(payload?.parent_thread_id)
  return {
    id: rawId && UUID_EXACT.test(rawId) ? rawId : null,
    cwd: rawCwd ? normalizePathKey(rawCwd) : null,
    parentId,
    isSubagent,
    pending,
  }
}

export const codexSessionIdForFile = (file: string): string =>
  codexThreadIdFromFilename(file) ?? readCodexSessionMeta(file).id ?? sessionIdFromFile(file)

export const locateCodexTranscripts = (root: string, sessionId: string, sink: TranscriptSink) => {
  sink.addGlob(join(root, '.codex', 'sessions', '**', `*${sessionId}*.jsonl`))
  sink.addGlob(join(root, 'sessions', '**', `*${sessionId}*.jsonl`))
  sink.addGlob(join(root, '.codex', 'archived_sessions', `*${sessionId}*.jsonl`))
  sink.addGlob(join(root, 'archived_sessions', `*${sessionId}*.jsonl`))
}
