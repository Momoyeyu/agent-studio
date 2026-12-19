import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { listFilesMatching, normalizePathKey } from './fs.ts'
import type { SessionProbeHooks } from './types.ts'

export const openCodeDataDirs = (roots: string[], presetEnv?: Record<string, string>): string[] => {
  const dirs: string[] = []
  const add = (p: string | undefined) => {
    const trimmed = p?.trim()
    if (trimmed && !dirs.includes(trimmed)) dirs.push(trimmed)
  }
  const xdgData = presetEnv?.XDG_DATA_HOME?.trim() || process.env.XDG_DATA_HOME?.trim()
  if (xdgData) add(join(xdgData, 'opencode'))
  for (const dataDir of [process.env.LOCALAPPDATA, process.env.APPDATA]) {
    if (dataDir?.trim()) add(join(dataDir.trim(), 'opencode'))
  }
  for (const root of roots) {
    add(join(root, '.local', 'share', 'opencode'))
    add(join(root, 'Library', 'Application Support', 'opencode'))
    add(join(root, 'opencode'))
    add(root)
    if (process.platform === 'win32') {
      add(join(root, 'AppData', 'Local', 'opencode'))
      add(join(root, 'AppData', 'Roaming', 'opencode'))
    }
  }
  return dirs
}

export const openCodeDbCandidates = (
  roots: string[],
  presetEnv?: Record<string, string>,
  fresh = false
): string[] => {
  const paths: string[] = []
  const add = (p: string) => {
    if (!paths.includes(p)) paths.push(p)
  }
  const dataDirs = openCodeDataDirs(roots, presetEnv)
  // OpenCode channels default to opencode-<channel>.db (e.g. opencode-1.19.6.db) unless OPENCODE_DB is set.
  const explicitDb = presetEnv?.OPENCODE_DB?.trim() || process.env.OPENCODE_DB?.trim()
  if (explicitDb && explicitDb !== ':memory:') {
    if (resolve(explicitDb) === explicitDb) {
      add(explicitDb)
    } else {
      for (const dir of dataDirs) add(resolve(dir, explicitDb))
    }
  }
  for (const dir of dataDirs) {
    add(join(dir, 'opencode.db'))
    if (existsSync(dir)) {
      for (const match of listFilesMatching(join(dir, 'opencode-*.db'), fresh)) add(match)
    }
  }
  return paths
}

const withOpenCodeDb = <T>(dbPath: string, read: (db: DatabaseSync) => T, fallback: T): T => {
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    return read(db)
  } catch {
    // OpenCode DB schema may vary or be locked; ignore safely.
    return fallback
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

export const queryNewOpenCodeSessions = (
  roots: string[],
  normalizedCwd: string,
  startedAt: number,
  knownIds: Set<string>,
  presetEnv?: Record<string, string>,
  fresh = false
): Array<{ id: string; mtimeMs: number }> => {
  const candidates: Array<{ id: string; mtimeMs: number }> = []
  for (const dbPath of openCodeDbCandidates(roots, presetEnv, fresh)) {
    if (!existsSync(dbPath)) continue
    withOpenCodeDb(
      dbPath,
      (db) => {
        const rows = db
          .prepare(
            'SELECT id, directory, parent_id, time_created, time_updated FROM session ORDER BY time_created DESC LIMIT 30'
          )
          .all() as Array<{
          id?: string
          directory?: string
          parent_id?: string | null
          time_created?: number
          time_updated?: number
        }>
        for (const row of rows) {
          if (row.parent_id) continue
          const id = typeof row.id === 'string' ? row.id.trim() : ''
          const dir = typeof row.directory === 'string' ? normalizePathKey(row.directory) : ''
          const created = Number(row.time_created ?? 0)
          const updated = Number(row.time_updated ?? created)
          if (
            id &&
            !knownIds.has(id) &&
            !candidates.some((c) => c.id === id) &&
            dir === normalizedCwd &&
            created >= startedAt - 5000
          ) {
            candidates.push({ id, mtimeMs: Math.max(created, updated) })
          }
        }
        return null
      },
      null
    )
  }
  return candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
}

export const snapshotOpenCodeIds = (
  roots: string[],
  presetEnv?: Record<string, string>
): Set<string> => {
  const ids = new Set<string>()
  for (const dbPath of openCodeDbCandidates(roots, presetEnv)) {
    if (!existsSync(dbPath)) continue
    withOpenCodeDb(
      dbPath,
      (db) => {
        const rows = db.prepare('SELECT id FROM session').all() as Array<{ id?: string }>
        for (const row of rows) {
          if (typeof row.id === 'string' && row.id.trim()) ids.add(row.id.trim())
        }
        return null
      },
      null
    )
  }
  return ids
}

export const probeOpenCodeSessions = (
  roots: string[],
  seenIds: Set<string>,
  presetEnv: Record<string, string> | undefined,
  hooks: SessionProbeHooks,
  fresh: boolean
): string | null => {
  const candidates = queryNewOpenCodeSessions(
    roots,
    hooks.normalizedCwd,
    hooks.startedAt,
    seenIds,
    presetEnv,
    fresh
  )
  for (const candidate of candidates) {
    if (hooks.isUnavailable(candidate.id)) {
      seenIds.add(candidate.id)
      continue
    }
    if (hooks.shouldDeferNewSession?.({ ...candidate, source: 'registry' })) continue
    seenIds.add(candidate.id)
    const emitted = hooks.emit(candidate.id, undefined, candidate.mtimeMs)
    if (emitted) return emitted
  }
  return null
}
