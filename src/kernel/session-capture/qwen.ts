import { statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { listFilesMatching, normalizePathKey, safeReadJson, UUID_EXACT } from './fs.ts'
import type { SessionProbeHooks, TranscriptSink } from './types.ts'

export const isQwenSidecar = (file: string): boolean => {
  const base = basename(file)
  return (
    base.endsWith('.ledger.jsonl') ||
    /\.(?:pr|artifacts|goal|runtime|title|prompt-time)\.json$/.test(base)
  )
}

export const isQwenSidecarOrRegistry = (file: string): boolean =>
  isQwenSidecar(file) || /(?:^|[\\/])sessions[\\/][^\\/]+\.json$/.test(file)

export const qwenRegistryFiles = (roots: string[], fresh = false): string[] => {
  const files: string[] = []
  for (const root of roots) {
    for (const pattern of [
      join(root, '.qwen', 'sessions', '*.json'),
      join(root, 'sessions', '*.json'),
    ]) {
      for (const file of listFilesMatching(pattern, fresh)) {
        if (!files.includes(file)) files.push(file)
      }
    }
  }
  return files
}

export const readQwenRegistrySession = (
  file: string,
  normalizedCwd: string
): { sessionId: string; pid: number | null } | null => {
  const record = safeReadJson<{
    sessionId?: string
    cwd?: string
    projectRoot?: string
    pid?: number
    kind?: string
  }>(file)
  if (!record || typeof record.sessionId !== 'string') return null
  const sessionId = record.sessionId.trim()
  if (!sessionId || record.kind === 'subagent') return null
  const recordCwd = record.cwd ?? record.projectRoot
  if (typeof recordCwd !== 'string' || !recordCwd.trim()) return null
  if (normalizePathKey(recordCwd) !== normalizedCwd) return null
  return { sessionId, pid: typeof record.pid === 'number' ? record.pid : null }
}

// Qwen Code's sessions/<pid>.json maps each live CLI process to its active sessionId and is
// updated in place on /clear. Own-PID records win immediately; others go through arbitration.
export const probeQwenRegistry = (
  roots: string[],
  lastSeen: Map<string, string | null>,
  hooks: SessionProbeHooks,
  fresh: boolean
): string | null => {
  let best: { id: string; mtimeMs: number; file: string } | null = null
  for (const file of qwenRegistryFiles(roots, fresh)) {
    let mtimeMs: number
    try {
      mtimeMs = statSync(file).mtimeMs
    } catch {
      continue
    }
    if (mtimeMs < hooks.startedAt - 2000) continue
    const record = readQwenRegistrySession(file, hooks.normalizedCwd)
    if (!record || !UUID_EXACT.test(record.sessionId)) continue
    const before = lastSeen.get(file) ?? null
    if (record.sessionId === before || hooks.isUnavailable(record.sessionId)) continue
    if (hooks.isStaleCandidate(record.sessionId, mtimeMs)) continue
    const childPid = hooks.getChildPid?.() ?? null
    const isOwnPid = childPid != null && record.pid != null && record.pid === childPid
    if (
      !isOwnPid &&
      hooks.shouldDeferNewSession?.({ id: record.sessionId, mtimeMs, source: 'registry' })
    ) {
      continue
    }
    if (isOwnPid) {
      lastSeen.set(file, record.sessionId)
      const emitted = hooks.emit(record.sessionId, file, mtimeMs)
      if (emitted) return emitted
    } else if (!best || mtimeMs > best.mtimeMs) {
      best = { id: record.sessionId, mtimeMs, file }
    }
  }
  if (best) {
    const picked = best as { id: string; mtimeMs: number; file: string }
    lastSeen.set(picked.file, picked.id)
    const emitted = hooks.emit(picked.id, picked.file, picked.mtimeMs)
    if (emitted) return emitted
  }
  return null
}

export const locateQwenTranscripts = (root: string, sessionId: string, sink: TranscriptSink) => {
  for (const pattern of [
    join(root, '.qwen', 'sessions', `*${sessionId}*.json`),
    join(root, '.qwen', 'projects', '*', 'chats', `*${sessionId}*.jsonl`),
    join(root, 'projects', '*', 'chats', `*${sessionId}*.jsonl`),
    join(root, '.qwen', 'tmp', '*', 'chats', `*${sessionId}*.jsonl`),
    join(root, '.qwen', 'tmp', '*', 'chats', `*${sessionId}*.json`),
    join(root, 'tmp', '*', 'chats', `*${sessionId}*.jsonl`),
    join(root, 'tmp', '*', 'chats', `*${sessionId}*.json`),
  ]) {
    for (const file of listFilesMatching(pattern, true)) {
      if (!isQwenSidecar(file) && !sink.found.includes(file)) sink.found.push(file)
    }
  }
}
