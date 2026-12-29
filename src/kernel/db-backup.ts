import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import {
  BUILD_CHANNEL,
  type ReleaseChannel,
  resolveReleaseChannel,
} from '../shared/release-channel.ts'
import { chmodBestEffortSync } from './file-permissions.ts'
import { writeFileAtomicSync } from './paths.ts'

export const BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000
export const MAX_BACKUP_FILES = 5
export const LAST_BACKUP_FILE = 'last-backup.json'

const BACKUP_FILE_RE = /^studio-\d{8}T\d{6}Z-.+\.db$/
const PACKAGE_JSON_CANDIDATES = ['../../package.json', '../../../package.json', '../package.json']
const moduleDir = dirname(fileURLToPath(import.meta.url))

export interface BackupCounts {
  tasks: number
  nodes: number
  messages: number
  reports: number
}

export interface BackupRecord {
  app_version: string
  channel: ReleaseChannel
  schema_version: string
  created_at: number
  file: string
  sha256: string
  counts: BackupCounts
}

export interface BackupVersion {
  appVersion: string
  channel: ReleaseChannel
}

const readPackageVersion = (): string => {
  for (const candidate of PACKAGE_JSON_CANDIDATES) {
    try {
      const parsed = JSON.parse(readFileSync(resolve(moduleDir, candidate), 'utf8')) as {
        name?: unknown
        version?: unknown
      }
      if (parsed.name === 'agent-studio' && typeof parsed.version === 'string' && parsed.version) {
        return parsed.version
      }
    } catch {
      // Try the next layout (src/kernel in dev vs out/main/kernel in packaged builds).
    }
  }
  return '0.0.0'
}

export const resolveBackupVersion = (env: NodeJS.ProcessEnv = process.env): BackupVersion => {
  const envVersion = env.AGENT_STUDIO_APP_VERSION?.trim()
  const envChannel = env.AGENT_STUDIO_CHANNEL?.trim()
  return {
    appVersion: envVersion || readPackageVersion(),
    channel: envChannel ? resolveReleaseChannel(envChannel) : BUILD_CHANNEL,
  }
}

export const formatUtcCompact = (epochMs: number): string =>
  new Date(epochMs)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z')

const sanitizeVersionPart = (value: string): string =>
  value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'unknown'

export const sha256File = (filePath: string): string =>
  createHash('sha256').update(readFileSync(filePath)).digest('hex')

export const readSchemaVersion = (db: DatabaseSync): string => {
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
  const userVersion = Number(row?.user_version ?? 0)
  if (Number.isInteger(userVersion) && userVersion > 0) return `v${userVersion}`
  const ddl = db
    .prepare(
      "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type, name"
    )
    .all()
  return `ddl:${createHash('sha256').update(JSON.stringify(ddl)).digest('hex').slice(0, 12)}`
}

export const readTableCounts = (db: DatabaseSync): BackupCounts => {
  const tables = new Set(
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
        name: string
      }>
    ).map((row) => row.name)
  )
  const countOf = (table: string): number => {
    if (!tables.has(table)) return 0
    const row = db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n?: number } | undefined
    return Number(row?.n ?? 0)
  }
  return {
    tasks: countOf('tasks'),
    nodes: countOf('nodes'),
    messages: countOf('messages'),
    reports: countOf('reports'),
  }
}

// A backup file may only be touched when it is a plain, non-symlink regular file whose realpath
// stays strictly inside backups/ (guards rotation and failure cleanup against symlink escapes).
export const resolveSafeBackupFile = (backupsDir: string, name: string): string | null => {
  if (!name || basename(name) !== name || name.includes('/') || name.includes('\\')) return null
  const target = join(backupsDir, name)
  try {
    const lst = lstatSync(target)
    if (lst.isSymbolicLink() || !lst.isFile()) return null
    const rel = relative(realpathSync(backupsDir), realpathSync(target))
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null
    return target
  } catch {
    return null
  }
}

export const removeBackupFileSafe = (backupsDir: string, name: string): void => {
  const target = resolveSafeBackupFile(backupsDir, name)
  if (!target) return
  try {
    rmSync(target, { force: true })
  } catch {
    // Best-effort cleanup; never mask the original error.
  }
}

export const backupRecordPath = (backupsDir: string, file: string): string =>
  join(backupsDir, `${file}.json`)

const isBackupRecord = (value: unknown): value is BackupRecord => {
  if (!value || typeof value !== 'object') return false
  const record = value as Partial<BackupRecord>
  return (
    typeof record.app_version === 'string' &&
    (record.channel === 'stable' || record.channel === 'beta') &&
    typeof record.schema_version === 'string' &&
    typeof record.created_at === 'number' &&
    Number.isFinite(record.created_at) &&
    typeof record.file === 'string' &&
    typeof record.sha256 === 'string' &&
    Boolean(record.counts) &&
    typeof record.counts === 'object'
  )
}

export const readBackupRecord = (recordPath: string): BackupRecord | null => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(recordPath, 'utf8'))
    return isBackupRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

export const readLastBackupRecord = (backupsDir: string): BackupRecord | null =>
  readBackupRecord(join(backupsDir, LAST_BACKUP_FILE))

// Each backup carries its own immutable `<file>.json` manifest so G2 can verify the sha256 of
// every retained backup, not only the newest one recorded in last-backup.json.
export const readRecordForBackup = (backupsDir: string, file: string): BackupRecord | null => {
  const sidecar = readBackupRecord(backupRecordPath(backupsDir, file))
  if (sidecar?.file === file) return sidecar
  const last = readLastBackupRecord(backupsDir)
  return last?.file === file ? last : null
}

export const writeBackupRecord = (backupsDir: string, record: BackupRecord): void => {
  const body = `${JSON.stringify(record, null, 2)}\n`
  writeFileAtomicSync(backupRecordPath(backupsDir, record.file), body, false, 0o600)
  writeFileAtomicSync(join(backupsDir, LAST_BACKUP_FILE), body, false, 0o600)
}

/** Tightens backups/ to 0700 and every plain `.db` / `.json` inside it to 0600 (symlinks skipped). */
export const tightenBackupDirPermissions = (backupsDir: string): void => {
  if (process.platform === 'win32') return
  let names: string[]
  try {
    names = readdirSync(backupsDir)
  } catch {
    return
  }
  chmodBestEffortSync(backupsDir, 0o700)
  for (const name of names) {
    if (!name.endsWith('.db') && !name.endsWith('.json')) continue
    const target = resolveSafeBackupFile(backupsDir, name)
    if (target) chmodBestEffortSync(target, 0o600)
  }
}

const compareNewestFirst = (a: string, b: string): number => {
  if (a === b) return 0
  return a > b ? -1 : 1
}

export const listBackupFiles = (backupsDir: string): string[] => {
  let names: string[]
  try {
    names = readdirSync(backupsDir)
  } catch {
    return []
  }
  return names
    .filter((name) => BACKUP_FILE_RE.test(name))
    .filter((name) => resolveSafeBackupFile(backupsDir, name) !== null)
    .sort(compareNewestFirst)
}

export const shouldCreateBackup = (
  last: BackupRecord | null,
  current: BackupVersion & { schemaVersion: string },
  backupsDir: string,
  now: number
): boolean => {
  if (!last) return true
  if (last.app_version !== current.appVersion) return true
  if (last.channel !== current.channel) return true
  if (last.schema_version !== current.schemaVersion) return true
  if (!resolveSafeBackupFile(backupsDir, last.file)) return true
  return now - last.created_at >= BACKUP_INTERVAL_MS
}

export const nextBackupFileName = (
  backupsDir: string,
  now: number,
  fromVersion: string | undefined,
  toVersion: string
): string => {
  const base = `studio-${formatUtcCompact(now)}-${sanitizeVersionPart(fromVersion ?? 'unknown')}-to-${sanitizeVersionPart(toVersion)}`
  for (let suffix = 0; ; suffix += 1) {
    const name = suffix === 0 ? `${base}.db` : `${base}-${suffix}.db`
    try {
      lstatSync(join(backupsDir, name))
    } catch {
      return name
    }
  }
}

export const rotateBackups = (backupsDir: string): void => {
  const files = listBackupFiles(backupsDir)
  for (const stale of files.slice(MAX_BACKUP_FILES)) {
    removeBackupFileSafe(backupsDir, stale)
    removeBackupFileSafe(backupsDir, `${stale}.json`)
  }
}
