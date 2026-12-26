import { realpathSync, type Stats, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'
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

/**
 * A session id is interpolated into transcript paths and globs, and agents can supply one through
 * `studio handoff/switch --session-id`. Only a single plain path token may reach the locators:
 * separators (either platform), `..`, glob syntax, drive or stream colons and control characters
 * could otherwise resolve another session's transcript inside an allowed CLI root.
 */
export const isPathSafeSessionId = (sessionId: string): boolean =>
  sessionId.length <= 256 &&
  !sessionId.includes('..') &&
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it rejects.
  !/[\\/*?[\]{}:\u0000-\u001f\u007f]/.test(sessionId)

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
  // A Windows profile or AppData directory may contain the more specific CLI home.
  // Resolve against the closest enclosing root so a link cannot fall back to an ancestor.
  let owner: string | undefined
  for (const root of allowedRoots) {
    if (owner && root.length <= owner.length) continue
    if (isInsideRoot(root, filePath)) owner = root
  }
  if (!owner) return null
  try {
    const realPath = realpathSync(filePath)
    if (!isInsideRoot(realpathSync(owner), realPath)) return null
    const stat = statSync(realPath)
    return stat.isFile() ? { path: filePath, realPath, stat } : null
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

function* locateVerifiedTranscripts(
  db: StudioDb,
  node: AgentNode,
  segment: ChatSessionSegment,
  preferredPath?: string | null
): Generator<SafeTranscriptFile, void> {
  if (!segment.session_id || !isPathSafeSessionId(segment.session_id)) return
  const { brand, preset } = resolveSegmentPreset(db, node, segment)
  if (!SUPPORTED_CHAT_BRANDS.has(brand)) return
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
    yield safe
  }
}

export const locateSegmentTranscript = (
  db: StudioDb,
  node: AgentNode,
  segment: ChatSessionSegment,
  preferredPath?: string | null
): SafeTranscriptFile | null => {
  for (const file of locateVerifiedTranscripts(db, node, segment, preferredPath)) return file
  return null
}

const CODEX_ROLLOUT_NAME = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-/

export const locateCodexHistoryTranscripts = (
  db: StudioDb,
  node: AgentNode,
  segment: ChatSessionSegment,
  hint: string | null
): SafeTranscriptFile[] => {
  const verified = [...locateVerifiedTranscripts(db, node, segment)]
  const files = [...new Map(verified.map((file) => [file.realPath, file])).values()]
  if (files.every((file) => CODEX_ROLLOUT_NAME.test(basename(file.path)))) {
    files.sort((a, b) => basename(b.path).localeCompare(basename(a.path)))
  }
  if (hint) {
    const key = normalizePathKey(hint)
    const index = files.findIndex((file) => normalizePathKey(file.realPath) === key)
    if (index > 0) files.unshift(...files.splice(index, 1))
  }
  return files
}
