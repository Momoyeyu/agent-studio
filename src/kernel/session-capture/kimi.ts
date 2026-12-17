import { readFileSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { normalizePathKey, safeReadJson } from './fs.ts'
import type { SessionProbeHooks, TranscriptSink } from './types.ts'

export const kimiCodeIndexFiles = (roots: string[]): string[] => {
  const files: string[] = []
  for (const root of roots) {
    for (const candidate of [
      join(root, '.kimi-code', 'session_index.jsonl'),
      join(root, 'session_index.jsonl'),
    ]) {
      if (!files.includes(candidate)) files.push(candidate)
    }
  }
  return files
}

const readKimiCodeIndexEntries = (
  file: string
): Array<{ sessionId: string; sessionDir: string; workDir: string }> => {
  try {
    const raw = readFileSync(file, 'utf8')
    const out: Array<{ sessionId: string; sessionDir: string; workDir: string }> = []
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = JSON.parse(trimmed) as {
          sessionId?: string
          sessionDir?: string
          workDir?: string
        }
        if (
          typeof parsed.sessionId === 'string' &&
          parsed.sessionId.trim() &&
          typeof parsed.workDir === 'string' &&
          parsed.workDir.trim()
        ) {
          out.push({
            sessionId: parsed.sessionId.trim(),
            sessionDir: typeof parsed.sessionDir === 'string' ? parsed.sessionDir.trim() : '',
            workDir: normalizePathKey(parsed.workDir),
          })
        }
      } catch {
        // Skip malformed trailing line during concurrent writes.
      }
    }
    return out
  } catch {
    return []
  }
}

export const snapshotKimiCodeIds = (files: string[]): Set<string> => {
  const ids = new Set<string>()
  for (const file of files) {
    for (const entry of readKimiCodeIndexEntries(file)) {
      ids.add(entry.sessionId)
    }
  }
  return ids
}

export const readKimiSessionDirAndCwd = (file: string): { id: string; cwd: string | null } => {
  const isAgentWire =
    basename(file) === 'wire.jsonl' &&
    basename(dirname(file)) === 'main' &&
    basename(dirname(dirname(file))) === 'agents'
  const sessionDir = isAgentWire ? dirname(dirname(dirname(file))) : dirname(file)
  const id = basename(sessionDir)
  const state = safeReadJson<{ id?: string; cwd?: string }>(join(sessionDir, 'state.json'))
  const resolvedId = typeof state?.id === 'string' && state.id.trim() ? state.id.trim() : id
  const resolvedCwd =
    typeof state?.cwd === 'string' && state.cwd.trim() ? normalizePathKey(state.cwd) : null
  return { id: resolvedId, cwd: resolvedCwd }
}

// Kimi Code 2.9+ records sessions in session_index.jsonl with an exact workDir.
export const probeKimiIndex = (
  files: string[],
  seenIds: Set<string>,
  hooks: SessionProbeHooks
): string | null => {
  for (const file of files) {
    let mtimeMs: number
    try {
      mtimeMs = statSync(file).mtimeMs
      if (mtimeMs < hooks.startedAt - 2000) continue
    } catch {
      continue
    }
    const entries = readKimiCodeIndexEntries(file)
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i]
      if (entry && entry.workDir === hooks.normalizedCwd && !seenIds.has(entry.sessionId)) {
        if (hooks.isStaleCandidate(entry.sessionId, mtimeMs)) continue
        if (hooks.shouldDeferNewSession?.({ id: entry.sessionId, mtimeMs, source: 'registry' }))
          continue
        seenIds.add(entry.sessionId)
        const emitted = hooks.emit(entry.sessionId, undefined, mtimeMs)
        if (emitted) return emitted
      }
    }
  }
  return null
}

export const locateKimiTranscripts = (root: string, sessionId: string, sink: TranscriptSink) => {
  sink.addGlob(join(root, '.kimi-code', 'sessions', '*', sessionId, 'agents', 'main', 'wire.jsonl'))
  sink.addGlob(join(root, 'sessions', '*', sessionId, 'agents', 'main', 'wire.jsonl'))
  if (sink.found.length === 0) {
    sink.addGlob(
      join(root, '.kimi-code', 'sessions', '*', `*${sessionId}*`, 'agents', 'main', 'wire.jsonl')
    )
    sink.addGlob(join(root, 'sessions', '*', `*${sessionId}*`, 'agents', 'main', 'wire.jsonl'))
  }
  sink.addGlob(join(root, '.kimi', 'sessions', '*', sessionId, 'context.jsonl'))
  sink.addGlob(join(root, 'sessions', '*', sessionId, 'context.jsonl'))
  sink.addGlob(join(root, '.kimi', 'sessions', '*', sessionId, 'wire.jsonl'))
  sink.addGlob(join(root, 'sessions', '*', sessionId, 'wire.jsonl'))
}
