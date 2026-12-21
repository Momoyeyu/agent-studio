import { lstatSync, realpathSync, type Stats, statSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import type { AgentNode, ChatSessionSegment, CommandPreset } from '../shared/types.ts'
import { isSqliteChatPath, sqliteHasSession } from './chat-sqlite.ts'
import { resolveBrandForPreset, resolvePresetHomeRoots } from './cli-roots.ts'
import type { StudioDb } from './db.ts'
import { resolveSessionCapturePreset } from './presets.ts'
import { normalizePathKey } from './session-capture/fs.ts'
import { openCodeDataDirs } from './session-capture/opencode.ts'
import { isQwenSidecar } from './session-capture/qwen.ts'
import { locateSessionTranscripts } from './session-capture/transcripts.ts'

export const SUPPORTED_CHAT_BRANDS = new Set([
  'claude',
  'codex',
  'gemini',
  'qwen',
  'kimi',
  'agy',
  'opencode',
])

export interface SafeTranscriptFile {
  path: string
  realPath: string
  stat: Stats
}

const isInsideRoot = (rootReal: string, targetReal: string): boolean => {
  const rel = relative(rootReal, targetReal)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

export const openSafeTranscriptStat = (
  filePath: string,
  allowedRoots: readonly string[],
  allowAnyExtension = false
): SafeTranscriptFile | null => {
  if (!allowAnyExtension && !/\.(?:jsonl|json)$/i.test(filePath) && !isSqliteChatPath(filePath)) {
    return null
  }
  if (isQwenSidecar(filePath)) return null
  try {
    const lst = lstatSync(filePath)
    let target = filePath
    if (lst.isSymbolicLink()) {
      target = realpathSync(filePath)
      if (lstatSync(target).isSymbolicLink()) return null
    }
    const realPath = realpathSync(target)
    const stat = statSync(realPath)
    if (!stat.isFile()) return null
    for (const root of allowedRoots) {
      try {
        if (isInsideRoot(realpathSync(root), realPath)) {
          return { path: filePath, realPath, stat }
        }
      } catch {
        // Skip unreadable candidate roots.
      }
    }
    return null
  } catch {
    return null
  }
}

export const resolveSegmentPreset = (
  db: StudioDb,
  node: AgentNode,
  segment: ChatSessionSegment
): { brand: string; preset: CommandPreset | null } => {
  const brand = resolveBrandForPreset({
    id: segment.preset_id,
    base_preset_id: segment.base_preset_id,
  })
  const startupCommand =
    node.preset_id === segment.preset_id && segment.ended_at === null ? node.startup_command : null
  const preset = resolveSessionCapturePreset(
    db,
    { preset_id: segment.preset_id, startup_command: startupCommand },
    brand
  )
  return { brand, preset }
}

export const locateSegmentTranscript = (
  db: StudioDb,
  node: AgentNode,
  segment: ChatSessionSegment,
  preferredPath?: string | null
): SafeTranscriptFile | null => {
  if (!segment.session_id) return null
  const { brand, preset } = resolveSegmentPreset(db, node, segment)
  if (!SUPPORTED_CHAT_BRANDS.has(brand)) return null
  const { roots } = resolvePresetHomeRoots(preset, brand)
  let allowedRoots = roots
  let explicitOpenCodeDb: string | null = null
  if (brand === 'opencode') {
    allowedRoots = [...roots, ...openCodeDataDirs(roots, preset?.env)]
    const rawExplicit = preset?.env?.OPENCODE_DB?.trim() || process.env.OPENCODE_DB?.trim()
    if (rawExplicit && rawExplicit !== ':memory:' && isAbsolute(rawExplicit)) {
      explicitOpenCodeDb = resolve(rawExplicit)
      allowedRoots.push(dirname(explicitOpenCodeDb))
    }
  }
  const candidates = locateSessionTranscripts({
    brand,
    preset,
    cwd: segment.cwd,
    sessionId: segment.session_id,
  })
  const preferred = preferredPath ? normalizePathKey(preferredPath) : null
  for (const candidate of candidates) {
    if (preferred && normalizePathKey(candidate) !== preferred) continue
    const isExplicitDb = explicitOpenCodeDb !== null && resolve(candidate) === explicitOpenCodeDb
    const safe = openSafeTranscriptStat(candidate, allowedRoots, isExplicitDb)
    if (!safe) continue
    if (
      isSqliteChatPath(safe.realPath) &&
      !sqliteHasSession(safe.realPath, brand, segment.session_id)
    ) {
      continue
    }
    return safe
  }
  return null
}
