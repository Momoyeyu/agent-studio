import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import {
  type BackupRecord,
  backupRecordPath,
  formatUtcCompact,
  LAST_BACKUP_FILE,
  readBackupRecord,
  readLastBackupRecord,
  sha256File,
  writeBackupRecord,
} from '../../src/kernel/db-backup.ts'
import {
  DB_CORRUPT_MESSAGE,
  GuardianBootError,
  guardDatabaseBeforeOpen,
} from '../../src/kernel/db-guardian.ts'

const T1 = Date.UTC(2026, 0, 10, 8, 0, 0)
const T2 = T1 + 60 * 60 * 1000
const T3 = T2 + 60 * 1000
const OLDER_ROWS = Array.from({ length: 24 }, (_, i) => `older-${String(i).padStart(2, '0')}`)
const NEWER_ROWS = Array.from({ length: 6 }, (_, i) => `newer-${String(i).padStart(2, '0')}`)
const SORTED_OLDER = [...OLDER_ROWS].sort()

const dirs: string[] = []
const openDbs: StudioDb[] = []

const makeDir = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'studio-guardian-restore-')))
  dirs.push(dir)
  return dir
}

const backupsDirOf = (dbPath: string): string => join(dirname(dbPath), 'backups')

const listNames = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).sort() : [])

const seedProjects = (dbPath: string, names: string[]): void => {
  const db = new StudioDb(dbPath)
  try {
    for (const name of names) db.createProject({ name, root_dir: dirname(dbPath) })
  } finally {
    db.close()
  }
}

const projectNames = (dbPath: string): string[] => {
  const db = new StudioDb(dbPath)
  openDbs.push(db)
  return db
    .listProjects()
    .map((project) => project.name)
    .sort()
}

const restoredRef = (record: BackupRecord) => ({
  backup_file: record.file,
  created_at: record.created_at,
})

const runGuardAt = (dbPath: string, version: string, now: number) => {
  vi.stubEnv('AGENT_STUDIO_APP_VERSION', version)
  vi.setSystemTime(now)
  return guardDatabaseBeforeOpen(dbPath)
}

const makeBackup = (dbPath: string, version: string, now: number): BackupRecord => {
  expect(runGuardAt(dbPath, version, now)).toEqual({})
  const record = readLastBackupRecord(backupsDirOf(dbPath))
  expect(record).not.toBeNull()
  return record as BackupRecord
}

const seedTwoBackups = (dbPath: string) => {
  seedProjects(dbPath, OLDER_ROWS)
  const older = makeBackup(dbPath, '0.7.12', T1)
  seedProjects(dbPath, NEWER_ROWS)
  const newer = makeBackup(dbPath, '0.8.0', T2)
  expect(newer.file > older.file).toBe(true)
  return { older, newer }
}

const writeGarbageHeader = (dbPath: string, fill = 0x41): Buffer => {
  const bytes = Buffer.alloc(8192, fill)
  writeFileSync(dbPath, bytes)
  return bytes
}

// Probes a copy so the read-only check never leaves -shm/-wal beside the original corrupt file.
const expectQuickCheckFails = (sourcePath: string): number | null => {
  const probePath = `${sourcePath}.probe`
  copyFileSync(sourcePath, probePath)
  let probe: DatabaseSync | null = null
  let isOk = false
  let primaryCode: number | null = null
  try {
    probe = new DatabaseSync(probePath, { readOnly: true })
    const rows = probe.prepare('PRAGMA quick_check').all() as Array<{ quick_check?: unknown }>
    isOk = rows.length === 1 && rows[0]?.quick_check === 'ok'
  } catch (error) {
    const errcode = (error as { errcode?: unknown } | null)?.errcode
    primaryCode = typeof errcode === 'number' ? errcode & 0xff : null
  } finally {
    try {
      probe?.close()
    } catch {
      // Ignore close errors on a corrupt probe copy.
    }
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${probePath}${suffix}`, { force: true })
  }
  expect(isOk).toBe(false)
  return primaryCode
}

const corruptPageTwoCellPointers = (dbPath: string): void => {
  const bytes = readFileSync(dbPath)
  const pageSize = bytes.readUInt16BE(16)
  expect(bytes.length).toBeGreaterThanOrEqual(pageSize * 3)
  const pageType = bytes[pageSize]
  const headerLen = pageType === 0x05 || pageType === 0x02 ? 12 : 8
  const cellCount = bytes.readUInt16BE(pageSize + 3)
  expect(cellCount).toBeGreaterThan(0)
  for (let i = 0; i < cellCount * 2; i += 1) {
    const offset = pageSize + headerLen + i
    bytes[offset] = (bytes[offset] ?? 0) ^ 0xff
  }
  writeFileSync(dbPath, bytes)
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(T1)
  vi.stubEnv('AGENT_STUDIO_APP_VERSION', '0.7.12')
  vi.stubEnv('AGENT_STUDIO_CHANNEL', 'stable')
})

afterEach(() => {
  for (const db of openDbs.splice(0)) db.close()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('guardDatabaseBeforeOpen G2 integrity check and restore', () => {
  it('1. returns {} for a healthy DB with a fresh matching manifest and writes nothing', () => {
    const dbPath = join(makeDir(), 'studio.db')
    seedProjects(dbPath, OLDER_ROWS)
    const backup = makeBackup(dbPath, '0.8.0', T1)
    const backupsDir = backupsDirOf(dbPath)
    const before = listNames(backupsDir)
    expect(before).toContain(backup.file)

    const result = runGuardAt(dbPath, '0.8.0', T1 + 60 * 60 * 1000)

    expect(result).toEqual({})
    expect(result.restoredFromBackup).toBeUndefined()
    expect(listNames(backupsDir)).toEqual(before)
    expect(before.some((name) => name.startsWith('corrupt-'))).toBe(false)
  })

  it('2. restores a truncated DB from a valid backup and quarantines the truncated bytes', () => {
    const dbPath = join(makeDir(), 'studio.db')
    seedProjects(dbPath, OLDER_ROWS)
    const backup = makeBackup(dbPath, '0.7.12', T1)
    const backupsDir = backupsDirOf(dbPath)
    const backupBytes = readFileSync(join(backupsDir, backup.file))
    expect(statSync(dbPath).size).toBeGreaterThan(512)

    truncateSync(dbPath, 512)
    const truncatedBytes = readFileSync(dbPath)
    expectQuickCheckFails(dbPath)

    const result = runGuardAt(dbPath, '0.8.0', T3)

    expect(result).toEqual({ restoredFromBackup: restoredRef(backup) })
    expect(readFileSync(dbPath).equals(backupBytes)).toBe(true)
    const corruptPath = join(backupsDir, `corrupt-${formatUtcCompact(T3)}.db`)
    expect(readFileSync(corruptPath).equals(truncatedBytes)).toBe(true)
    expect(projectNames(dbPath)).toEqual(SORTED_OLDER)
  })

  it('3. moves pre-existing -wal and -shm sidecars next to the quarantined corrupt DB', () => {
    const dbPath = join(makeDir(), 'studio.db')
    seedProjects(dbPath, OLDER_ROWS)
    const backup = makeBackup(dbPath, '0.7.12', T1)
    const backupsDir = backupsDirOf(dbPath)
    const garbage = writeGarbageHeader(dbPath, 0x42)
    const walBytes = Buffer.from('synthetic-non-empty-wal-frames')
    const shmBytes = Buffer.from('synthetic-shm-header-bytes')
    writeFileSync(`${dbPath}-wal`, walBytes)
    writeFileSync(`${dbPath}-shm`, shmBytes)

    const result = runGuardAt(dbPath, '0.7.12', T2)

    const corruptBase = join(backupsDir, `corrupt-${formatUtcCompact(T2)}.db`)
    expect(result.restoredFromBackup).toEqual(restoredRef(backup))
    expect(readFileSync(corruptBase).equals(garbage)).toBe(true)
    expect(readFileSync(`${corruptBase}-wal`).equals(walBytes)).toBe(true)
    expect(readFileSync(`${corruptBase}-shm`).equals(shmBytes)).toBe(true)
    expect(existsSync(`${dbPath}-wal`)).toBe(false)
    expect(existsSync(`${dbPath}-shm`)).toBe(false)
    expect(projectNames(dbPath)).toEqual(SORTED_OLDER)
  })

  it('4. detects a garbage-header DB (SQLITE_NOTADB) and restores from a valid backup', () => {
    const dbPath = join(makeDir(), 'studio.db')
    seedProjects(dbPath, OLDER_ROWS)
    const backup = makeBackup(dbPath, '0.7.12', T1)
    writeGarbageHeader(dbPath, 0x41)
    expect(expectQuickCheckFails(dbPath)).toBe(26)

    const result = runGuardAt(dbPath, '0.7.12', T2)

    expect(result.restoredFromBackup).toEqual(restoredRef(backup))
    expect(projectNames(dbPath)).toEqual(SORTED_OLDER)
  })

  it('5. detects an interior bad page (page 2 cell pointers) and restores from backup', () => {
    const dbPath = join(makeDir(), 'studio.db')
    seedProjects(dbPath, OLDER_ROWS)
    const backup = makeBackup(dbPath, '0.7.12', T1)
    corruptPageTwoCellPointers(dbPath)
    expectQuickCheckFails(dbPath)

    const result = runGuardAt(dbPath, '0.7.12', T2)

    expect(result.restoredFromBackup).toEqual(restoredRef(backup))
    expect(projectNames(dbPath)).toEqual(SORTED_OLDER)
    expect(listNames(backupsDirOf(dbPath))).toContain(`corrupt-${formatUtcCompact(T2)}.db`)
  })

  it('6. skips a newest backup whose bytes fail sha256 and restores the older valid backup', () => {
    const dbPath = join(makeDir(), 'studio.db')
    const { older, newer } = seedTwoBackups(dbPath)
    const backupsDir = backupsDirOf(dbPath)
    const newerPath = join(backupsDir, newer.file)
    const tampered = readFileSync(newerPath)
    const lastIndex = tampered.length - 1
    tampered[lastIndex] = (tampered[lastIndex] ?? 0) ^ 0xff
    writeFileSync(newerPath, tampered)
    expect(sha256File(newerPath)).not.toBe(newer.sha256)
    writeGarbageHeader(dbPath)

    const result = runGuardAt(dbPath, '0.8.0', T3)

    expect(result.restoredFromBackup).toEqual(restoredRef(older))
    expect(projectNames(dbPath)).toEqual(SORTED_OLDER)
  })

  it('7. skips a newest backup whose manifest sha256 matches but quick_check fails', () => {
    const dbPath = join(makeDir(), 'studio.db')
    const { older, newer } = seedTwoBackups(dbPath)
    const backupsDir = backupsDirOf(dbPath)
    const newerPath = join(backupsDir, newer.file)
    truncateSync(newerPath, 512)
    expectQuickCheckFails(newerPath)
    const forged: BackupRecord = { ...newer, sha256: sha256File(newerPath) }
    writeBackupRecord(backupsDir, forged)
    expect(readBackupRecord(backupRecordPath(backupsDir, newer.file))?.sha256).toBe(forged.sha256)
    expect(readLastBackupRecord(backupsDir)?.sha256).toBe(forged.sha256)
    writeGarbageHeader(dbPath)

    const result = runGuardAt(dbPath, '0.8.0', T3)

    expect(result.restoredFromBackup).toEqual(restoredRef(older))
    expect(projectNames(dbPath)).toEqual(SORTED_OLDER)
  })

  it('8. falls back to the older valid backup when the newest backup file is missing', () => {
    const dbPath = join(makeDir(), 'studio.db')
    const { older, newer } = seedTwoBackups(dbPath)
    const backupsDir = backupsDirOf(dbPath)
    rmSync(join(backupsDir, newer.file))
    expect(readLastBackupRecord(backupsDir)?.file).toBe(newer.file)
    expect(existsSync(backupRecordPath(backupsDir, newer.file))).toBe(true)
    writeGarbageHeader(dbPath)

    const result = runGuardAt(dbPath, '0.8.0', T3)

    expect(result.restoredFromBackup).toEqual(restoredRef(older))
    expect(projectNames(dbPath)).toEqual(SORTED_OLDER)
  })

  it('9. skips a backup with no manifest record as unverifiable', () => {
    const dbPath = join(makeDir(), 'studio.db')
    const { older, newer } = seedTwoBackups(dbPath)
    const backupsDir = backupsDirOf(dbPath)
    rmSync(backupRecordPath(backupsDir, newer.file))
    writeFileSync(join(backupsDir, LAST_BACKUP_FILE), `${JSON.stringify(older, null, 2)}\n`)
    expect(existsSync(join(backupsDir, newer.file))).toBe(true)
    expect(readLastBackupRecord(backupsDir)?.file).toBe(older.file)
    writeGarbageHeader(dbPath)

    const result = runGuardAt(dbPath, '0.7.12', T3)

    expect(result.restoredFromBackup).toEqual(restoredRef(older))
    expect(projectNames(dbPath)).toEqual(SORTED_OLDER)
  })

  it('10. throws db_corrupt and leaves the DB and sidecars untouched without a valid backup', () => {
    const expectCorruptThrow = (dbPath: string) => {
      let caught: unknown
      try {
        runGuardAt(dbPath, '0.8.0', T3)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(GuardianBootError)
      const err = caught as GuardianBootError
      expect(err.code).toBe('db_corrupt')
      expect(err.message).toBe(DB_CORRUPT_MESSAGE)
      expect(err.message).toContain('backups')
      expect(err.message).toContain('0.7.12')
    }

    const dirA = makeDir()
    const dbA = join(dirA, 'studio.db')
    seedProjects(dbA, OLDER_ROWS)
    writeGarbageHeader(dbA, 0x43)
    const walBytes = Buffer.from('pre-existing-wal-frames')
    const shmBytes = Buffer.from('pre-existing-shm-bytes')
    writeFileSync(`${dbA}-wal`, walBytes)
    writeFileSync(`${dbA}-shm`, shmBytes)
    const beforeA = { sha: sha256File(dbA), mtimeMs: statSync(dbA).mtimeMs }

    expectCorruptThrow(dbA)

    expect(sha256File(dbA)).toBe(beforeA.sha)
    expect(statSync(dbA).mtimeMs).toBe(beforeA.mtimeMs)
    expect(readFileSync(`${dbA}-wal`).equals(walBytes)).toBe(true)
    expect(readFileSync(`${dbA}-shm`).equals(shmBytes)).toBe(true)
    expect(existsSync(backupsDirOf(dbA))).toBe(false)
    expect(listNames(dirA).filter((name) => name.startsWith('corrupt-'))).toEqual([])

    const dbB = join(makeDir(), 'studio.db')
    seedProjects(dbB, OLDER_ROWS)
    const invalid = makeBackup(dbB, '0.7.12', T1)
    const backupsB = backupsDirOf(dbB)
    writeFileSync(join(backupsB, invalid.file), Buffer.from('tampered-backup-bytes'))
    truncateSync(dbB, 512)
    const beforeB = { sha: sha256File(dbB), mtimeMs: statSync(dbB).mtimeMs }

    expectCorruptThrow(dbB)

    expect(sha256File(dbB)).toBe(beforeB.sha)
    expect(statSync(dbB).mtimeMs).toBe(beforeB.mtimeMs)
    expect(existsSync(`${dbB}-wal`)).toBe(false)
    expect(existsSync(`${dbB}-shm`)).toBe(false)
    expect(listNames(backupsB).filter((name) => name.startsWith('corrupt-'))).toEqual([])
  })

  it('11. returns {} for :memory:, a missing file, and a 0-byte file without creating backups/', () => {
    const dir = makeDir()
    const missingPath = join(dir, 'missing.db')
    const emptyPath = join(dir, 'empty.db')
    writeFileSync(emptyPath, '')

    expect(guardDatabaseBeforeOpen(':memory:')).toEqual({})
    expect(guardDatabaseBeforeOpen(missingPath)).toEqual({})
    expect(guardDatabaseBeforeOpen(emptyPath)).toEqual({})

    expect(existsSync(missingPath)).toBe(false)
    expect(existsSync(backupsDirOf(missingPath))).toBe(false)
    expect(listNames(dir)).toEqual(['empty.db'])
  })
})
