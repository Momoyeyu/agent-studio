import { homedir } from 'node:os'
import { resolveBrandForPreset, resolvePresetHomeRoots } from '../cli-roots.ts'
import { locateAgyTranscripts } from './agy.ts'
import { locateClaudeTranscripts } from './claude.ts'
import { locateCodexTranscripts } from './codex.ts'
import { createTranscriptSink } from './fs.ts'
import { locateGeminiTranscripts } from './gemini.ts'
import { locateKimiTranscripts } from './kimi.ts'
import { openCodeDbCandidates } from './opencode.ts'
import { locateQwenTranscripts } from './qwen.ts'
import type { LocateSessionTranscriptsInput, TranscriptSink } from './types.ts'

export type { LocateSessionTranscriptsInput } from './types.ts'

const locateInRoot = (
  brand: string,
  root: string,
  sessionId: string,
  cwdSlug: string,
  sink: TranscriptSink
) => {
  switch (brand) {
    case 'agy':
      locateAgyTranscripts(root, sessionId, sink)
      break
    case 'claude':
      locateClaudeTranscripts(root, sessionId, cwdSlug, sink)
      break
    case 'codex':
      locateCodexTranscripts(root, sessionId, sink)
      break
    case 'kimi':
      locateKimiTranscripts(root, sessionId, sink)
      break
    case 'gemini':
      locateGeminiTranscripts(root, sessionId, sink)
      break
    case 'qwen':
      locateQwenTranscripts(root, sessionId, sink)
      break
  }
}

/**
 * Locate existing on-disk transcript / session storage files for a CLI session across both
 * standard homes and wrapper-isolated harness homes. Returns ordered, deduplicated paths.
 */
export const locateSessionTranscripts = (input: LocateSessionTranscriptsInput): string[] => {
  const sessionId = input.sessionId?.trim()
  if (!sessionId) return []
  const brand = input.brand ?? resolveBrandForPreset(input.preset)
  const baseHome = input.baseHome ?? homedir()
  const roots = input.preset
    ? resolvePresetHomeRoots(input.preset, brand, baseHome).roots
    : [baseHome]
  const cwdSlug = input.cwd.replace(/[^a-zA-Z0-9]/g, '-')

  const sink = createTranscriptSink()
  if (brand === 'opencode') {
    for (const file of openCodeDbCandidates(roots, input.preset?.env, true)) sink.addFile(file)
  }
  for (const root of roots) {
    locateInRoot(brand, root, sessionId, cwdSlug, sink)
  }
  return sink.found
}
