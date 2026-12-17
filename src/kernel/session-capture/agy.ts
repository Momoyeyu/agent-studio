import { statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { normalizePathKey, safeReadJson, UUID_EXACT } from './fs.ts'
import type { SessionProbeHooks, TranscriptSink } from './types.ts'

export const isAgyConversationInternal = (convDbPath: string, uuid: string): boolean => {
  const agyRoot = dirname(dirname(convDbPath))
  const meta = safeReadJson<{ conversations?: Record<string, { is_internal?: boolean }> }>(
    join(agyRoot, 'cache', 'conversation_metadata.json')
  )
  return meta?.conversations?.[uuid]?.is_internal === true
}

export const agyLastConversationFiles = (roots: string[]): string[] => {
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

export const readAgyLastConversationForCwd = (
  file: string,
  normalizedCwd: string
): string | null => {
  const map = safeReadJson<Record<string, unknown>>(file)
  if (!map) return null
  for (const [key, value] of Object.entries(map)) {
    if (typeof value === 'string' && value.trim() && normalizePathKey(key) === normalizedCwd) {
      return value.trim()
    }
  }
  return null
}

// Antigravity updates workspace-keyed cache/last_conversations.json on new/resumed sessions.
export const probeAgyLastConversations = (
  files: string[],
  lastSeen: Map<string, string | null>,
  hooks: SessionProbeHooks
): string | null => {
  for (const file of files) {
    const current = readAgyLastConversationForCwd(file, hooks.normalizedCwd)
    const before = lastSeen.get(file) ?? null
    if (
      !current ||
      current === before ||
      hooks.isUnavailable(current) ||
      !UUID_EXACT.test(current)
    ) {
      continue
    }
    try {
      const mtimeMs = statSync(file).mtimeMs
      if (mtimeMs < hooks.startedAt - 2000) continue
      if (hooks.isStaleCandidate(current, mtimeMs)) continue
      if (hooks.shouldDeferNewSession?.({ id: current, mtimeMs, source: 'registry' })) continue
      lastSeen.set(file, current)
      const emitted = hooks.emit(current, undefined, mtimeMs)
      if (emitted) return emitted
    } catch {}
  }
  return null
}

export const locateAgyTranscripts = (root: string, sessionId: string, sink: TranscriptSink) => {
  const agyBases = [join(root, '.gemini', 'antigravity-cli'), join(root, 'antigravity-cli'), root]
  for (const base of agyBases) {
    sink.addFile(join(base, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl'))
    sink.addFile(
      join(base, 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl')
    )
  }
  if (sink.found.length === 0) {
    for (const base of agyBases) {
      sink.addFile(join(base, 'conversations', `${sessionId}.db`))
    }
  }
}
