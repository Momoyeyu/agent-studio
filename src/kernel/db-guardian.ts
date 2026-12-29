import { randomBytes } from 'node:crypto'
import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  type BackupRecord,
  type BackupVersion,
  formatUtcCompact,
  listBackupFiles,
  nextBackupFileName,
  readLastBackupRecord,
  readRecordForBackup,
  readSchemaVersion,
  readTableCounts,
  removeBackupFileSafe,
  resolveBackupVersion,
  resolveSafeBackupFile,
  rotateBackups,
  sha256File,
  shouldCreateBackup,
  tightenBackupDirPermissions,
  writeBackupRecord,
} from './db-backup.ts'
import { chmodBestEffortSync } from './file-permissions.ts'
import { renameWithRetrySync } from './paths.ts'

export type GuardianErrorCode = 'backup_failed' | 'db_corrupt'

export const BACKUP_FAILED_MESSAGE =
  '数据库写入前自动备份失败，已停止启动以保护数据。请检查磁盘空间与数据目录权限后重试；备份位于数据目录下的 backups/，必要时可恢复最近备份或重装 0.7.12 回滚。'

export const DB_CORRUPT_MESSAGE =
  '检测到本地数据库损坏，且没有通过完整性与 sha256 校验的备份，已停止启动并保持原文件不变。请从数据目录下的 backups/ 恢复最近备份，或重装 0.7.12 回滚。'

export const DB_UNVERIFIABLE_MESSAGE =
  '无法校验本地数据库（可能是临时目录空间不足或权限受限），已停止启动并保持原文件与 backups/ 备份不变。请检查磁盘空间与目录权限后重试。'

export const DB_RESTORE_FAILED_MESSAGE =
  '从备份恢复数据库时中断，已保留损坏现场与 backups/ 备份并停止启动。请重试；若仍失败，请从数据目录下的 backups/ 手动恢复最近备份，或重装 0.7.12 回滚。'

export class GuardianBootError extends Error {
  constructor(
    readonly code: GuardianErrorCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options)
    this.name = 'GuardianBootError'
  }
}

export interface RestoredFromBackup {
  backup_file: string
  created_at: number
}

export interface GuardianResult {
  restoredFromBackup?: RestoredFromBackup
}

interface ValidBackup {
  file: string
  path: string
  record: BackupRecord
}

type IntegrityVerdict = 'healthy' | 'corrupt' | 'unknown'

const SQLITE_CORRUPT = 11
const SQLITE_NOTADB = 26

const sqlitePrimaryCode = (error: unknown): number | null => {
  const errcode = (error as { errcode?: unknown } | null)?.errcode
  return typeof errcode === 'number' ? errcode & 0xff : null
}

const openReadOnly = (filePath: string): DatabaseSync =>
  new DatabaseSync(filePath, { readOnly: true, timeout: 5000 })

const isQuickCheckOk = (db: DatabaseSync): boolean => {
  const rows = db.prepare('PRAGMA quick_check').all() as Array<{ quick_check?: unknown }>
  return rows.length === 1 && rows[0]?.quick_check === 'ok'
}

const closeQuietly = (db: DatabaseSync | null): void => {
  try {
    db?.close()
  } catch {
    // Ignore close errors on read-only handles.
  }
}

const quickCheckVerdict = (db: DatabaseSync): IntegrityVerdict => {
  try {
    return isQuickCheckOk(db) ? 'healthy' : 'corrupt'
  } catch (error) {
    const code = sqlitePrimaryCode(error)
    return code === SQLITE_CORRUPT || code === SQLITE_NOTADB ? 'corrupt' : 'unknown'
  }
}

const removeScratchDir = (dir: string): void => {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  } catch {
    // Best-effort cleanup; never mask a GuardianBootError with a transient temp-dir lock.
  }
}

// Inspect a private copy (db + wal, never -shm) so even a read-only quick_check never creates or
// rewrites -shm/-wal next to a corrupt database: without a valid backup the directory is untouched.
// COPYFILE_FICLONE uses copy-on-write clones where supported (APFS/btrfs/XFS) and falls back otherwise.
const openScratchCopy = (dbFile: string): { dir: string; db: DatabaseSync } => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-guardian-'))
  try {
    const copyPath = join(dir, 'studio.db')
    copyFileSync(dbFile, copyPath, constants.COPYFILE_FICLONE)
    if (existsSync(`${dbFile}-wal`)) {
      copyFileSync(`${dbFile}-wal`, `${copyPath}-wal`, constants.COPYFILE_FICLONE)
    }
    return { dir, db: openReadOnly(copyPath) }
  } catch (error) {
    removeScratchDir(dir)
    throw error
  }
}

const verifyBackup = (backupsDir: string, file: string): ValidBackup | null => {
  const target = resolveSafeBackupFile(backupsDir, file)
  if (!target) return null
  const record = readRecordForBackup(backupsDir, file)
  if (!record) return null
  let db: DatabaseSync | null = null
  try {
    if (sha256File(target) !== record.sha256) return null
    db = openReadOnly(target)
    if (quickCheckVerdict(db) !== 'healthy') return null
    return { file, path: target, record }
  } catch {
    return null
  } finally {
    closeQuietly(db)
  }
}

const findLatestValidBackup = (backupsDir: string): ValidBackup | null => {
  for (const file of listBackupFiles(backupsDir)) {
    const valid = verifyBackup(backupsDir, file)
    if (valid) return valid
  }
  return null
}

const nextCorruptBase = (backupsDir: string, now: number): string => {
  const stamp = formatUtcCompact(now)
  for (let suffix = 0; ; suffix += 1) {
    const name = suffix === 0 ? `corrupt-${stamp}.db` : `corrupt-${stamp}-${suffix}.db`
    const candidate = join(backupsDir, name)
    if (!existsSync(candidate)) return candidate
  }
}

const rollbackQuarantine = (dbFile: string, corruptBase: string, sidecars: string[]): void => {
  for (const suffix of sidecars) {
    try {
      if (existsSync(`${corruptBase}${suffix}`)) {
        renameWithRetrySync(`${corruptBase}${suffix}`, `${dbFile}${suffix}`)
      }
    } catch {
      // Best-effort rollback; the quarantined copy remains in backups/.
    }
  }
  try {
    if (!existsSync(dbFile) && existsSync(corruptBase)) renameWithRetrySync(corruptBase, dbFile)
  } catch {
    // Best-effort rollback; the quarantined copy remains in backups/.
  }
}

const restoreFromBackup = (
  dbFile: string,
  backupsDir: string,
  backup: ValidBackup,
  now: number
): RestoredFromBackup => {
  const dbDir = dirname(dbFile)
  const staged = join(dbDir, `.studio-restore-${process.pid}-${randomBytes(4).toString('hex')}.tmp`)
  let corruptBase: string | null = null
  let isInstalled = false
  const movedSidecars: string[] = []
  try {
    // Stage the replacement copy first so a copy failure leaves the corrupt scene untouched.
    copyFileSync(backup.path, staged)
    chmodBestEffortSync(staged, 0o600)
    mkdirSync(backupsDir, { recursive: true, mode: 0o700 })
    corruptBase = nextCorruptBase(backupsDir, now)
    renameWithRetrySync(dbFile, corruptBase)
    for (const suffix of ['-wal', '-shm']) {
      if (!existsSync(`${dbFile}${suffix}`)) continue
      renameWithRetrySync(`${dbFile}${suffix}`, `${corruptBase}${suffix}`)
      movedSidecars.push(suffix)
    }
    for (const suffix of ['', '-wal', '-shm']) {
      chmodBestEffortSync(`${corruptBase}${suffix}`, 0o600)
    }
    renameWithRetrySync(staged, dbFile)
    isInstalled = true
    return { backup_file: backup.file, created_at: backup.record.created_at }
  } catch (error) {
    if (corruptBase && !isInstalled) rollbackQuarantine(dbFile, corruptBase, movedSidecars)
    try {
      rmSync(staged, { force: true, maxRetries: 3, retryDelay: 50 })
    } catch {
      // Best-effort cleanup of the staged copy.
    }
    throw new GuardianBootError('db_corrupt', DB_RESTORE_FAILED_MESSAGE, { cause: error })
  }
}

const cleanupBackupTemp = (backupsDir: string, tmpName: string): void => {
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    removeBackupFileSafe(backupsDir, `${tmpName}${suffix}`)
  }
}

const createOnlineBackup = (
  sourceDb: DatabaseSync,
  backupsDir: string,
  version: BackupVersion,
  now: number
): void => {
  const tmpName = `.tmp-${process.pid}-${randomBytes(4).toString('hex')}.db`
  let finalName: string | null = null
  try {
    mkdirSync(backupsDir, { recursive: true, mode: 0o700 })
    const previous = readLastBackupRecord(backupsDir)
    const schemaVersion = readSchemaVersion(sourceDb)
    const fileName = nextBackupFileName(backupsDir, now, previous?.app_version, version.appVersion)
    const tmpPath = join(backupsDir, tmpName)
    sourceDb.prepare('VACUUM INTO ?').run(tmpPath)
    // Tighten before rename so the published backup .db is never visible as 0644.
    chmodBestEffortSync(tmpPath, 0o600)
    let counts = { tasks: 0, nodes: 0, messages: 0, reports: 0 }
    let checkDb: DatabaseSync | null = null
    try {
      checkDb = openReadOnly(tmpPath)
      if (!isQuickCheckOk(checkDb)) throw new Error('backup quick_check failed')
      counts = readTableCounts(checkDb)
    } finally {
      closeQuietly(checkDb)
    }
    const record: BackupRecord = {
      app_version: version.appVersion,
      channel: version.channel,
      schema_version: schemaVersion,
      created_at: now,
      file: fileName,
      sha256: sha256File(tmpPath),
      counts,
    }
    renameWithRetrySync(tmpPath, join(backupsDir, fileName))
    finalName = fileName
    writeBackupRecord(backupsDir, record)
    rotateBackups(backupsDir)
  } catch (error) {
    cleanupBackupTemp(backupsDir, tmpName)
    if (finalName) {
      removeBackupFileSafe(backupsDir, finalName)
      removeBackupFileSafe(backupsDir, `${finalName}.json`)
    }
    throw new GuardianBootError('backup_failed', BACKUP_FAILED_MESSAGE, { cause: error })
  }
}

const existingDbSize = (dbPath: string): number => {
  if (dbPath === ':memory:') return 0
  try {
    const st = statSync(resolve(dbPath))
    return st.isFile() ? st.size : 0
  } catch {
    return 0
  }
}

const runPreWriteBackup = (sourceDb: DatabaseSync, backupsDir: string, now: number): void => {
  try {
    const version = resolveBackupVersion()
    const schemaVersion = readSchemaVersion(sourceDb)
    const last = readLastBackupRecord(backupsDir)
    if (shouldCreateBackup(last, { ...version, schemaVersion }, backupsDir, now)) {
      createOnlineBackup(sourceDb, backupsDir, version, now)
    }
  } catch (error) {
    if (error instanceof GuardianBootError) throw error
    throw new GuardianBootError('backup_failed', BACKUP_FAILED_MESSAGE, { cause: error })
  }
}

// Runs under kernel.lock before StudioDb opens the database for writing: G2 read-only quick_check
// on a private copy (with verified-backup restore) followed by G1 pre-write VACUUM INTO backup.
export const guardDatabaseBeforeOpen = (dbPath: string): GuardianResult => {
  if (existingDbSize(dbPath) <= 0) return {}
  const dbFile = resolve(dbPath)
  const backupsDir = join(dirname(dbFile), 'backups')
  tightenBackupDirPermissions(backupsDir)
  const now = Date.now()

  let scratch: { dir: string; db: DatabaseSync } | null = null
  let verdict: IntegrityVerdict = 'unknown'
  try {
    scratch = openScratchCopy(dbFile)
    verdict = quickCheckVerdict(scratch.db)
  } catch {
    verdict = 'unknown'
  }

  if (verdict === 'healthy' && scratch) {
    try {
      runPreWriteBackup(scratch.db, backupsDir, now)
    } finally {
      closeQuietly(scratch.db)
      removeScratchDir(scratch.dir)
    }
    return {}
  }
  if (scratch) {
    closeQuietly(scratch.db)
    removeScratchDir(scratch.dir)
  }

  if (verdict !== 'corrupt') throw new GuardianBootError('db_corrupt', DB_UNVERIFIABLE_MESSAGE)
  const backup = findLatestValidBackup(backupsDir)
  if (!backup) throw new GuardianBootError('db_corrupt', DB_CORRUPT_MESSAGE)
  const restoredFromBackup = restoreFromBackup(dbFile, backupsDir, backup, now)
  // VACUUM INTO outputs rollback-journal files, so the restored DB opens read-only with no sidecars.
  let restoredDb: DatabaseSync | null = null
  try {
    restoredDb = openReadOnly(dbFile)
    runPreWriteBackup(restoredDb, backupsDir, now)
  } finally {
    closeQuietly(restoredDb)
  }
  return { restoredFromBackup }
}
