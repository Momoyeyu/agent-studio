import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { LAST_BACKUP_FILE, listBackupFiles } from '../../src/kernel/db-backup.ts'
import { guardDatabaseBeforeOpen } from '../../src/kernel/db-guardian.ts'
import { chmodBestEffortSync } from '../../src/kernel/file-permissions.ts'
import { writeFileAtomicSync } from '../../src/kernel/paths.ts'

const isPosix = process.platform !== 'win32'
const tempDirs: string[] = []

const makeDir = (prefix = 'studio-perms-'): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

const modeOf = (path: string): number => statSync(path).mode & 0o777

const seedDb = (dbPath: string): void => {
  const db = new StudioDb(dbPath)
  try {
    db.db.prepare("INSERT INTO app_settings (key, value, updated_at) VALUES ('k', 'v', 0)").run()
  } finally {
    db.close()
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('chmodBestEffortSync failure policy', () => {
  it('stays silent on ENOENT, logs metadata on other errors, and never throws', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const enoent = Object.assign(new Error('missing'), { code: 'ENOENT' })
    const eperm = Object.assign(new Error('denied'), { code: 'EPERM' })

    expect(
      chmodBestEffortSync('/nonexistent/studio.db', 0o600, () => {
        throw enoent
      })
    ).toBeUndefined()
    expect(warn).not.toHaveBeenCalled()

    if (!isPosix) return
    expect(
      chmodBestEffortSync('/tmp/studio.db', 0o600, () => {
        throw eperm
      })
    ).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith('[file-permissions] chmod failed', {
      path: '/tmp/studio.db',
      code: 'EPERM',
    })
  })
})

describe.skipIf(!isPosix)('studio.db owner-only permissions (POSIX)', () => {
  it('creates a fresh DB and its WAL sidecars as 0600 without touching a caller-supplied dir', () => {
    const dir = makeDir()
    chmodSync(dir, 0o755)
    const dbPath = join(dir, 'studio.db')

    const db = new StudioDb(dbPath)
    try {
      db.db.prepare("INSERT INTO app_settings (key, value, updated_at) VALUES ('k', 'v', 0)").run()
      expect(modeOf(dbPath)).toBe(0o600)
      expect(existsSync(`${dbPath}-wal`)).toBe(true)
      expect(existsSync(`${dbPath}-shm`)).toBe(true)
      expect(modeOf(`${dbPath}-wal`)).toBe(0o600)
      expect(modeOf(`${dbPath}-shm`)).toBe(0o600)
    } finally {
      db.close()
    }
    // Not the Studio home root: an arbitrary caller-supplied directory must keep its mode.
    expect(modeOf(dir)).toBe(0o755)
  })

  it('creates missing DB parent dirs as 0700 and tightens an existing Studio home to 0700', () => {
    const root = makeDir()
    const nested = join(root, 'fresh-home')
    const nestedDb = new StudioDb(join(nested, 'studio.db'))
    nestedDb.close()
    expect(modeOf(nested)).toBe(0o700)

    const home = makeDir('studio-home-')
    chmodSync(home, 0o755)
    vi.stubEnv('AGENT_STUDIO_HOME', home)
    const homeDb = new StudioDb(join(home, 'studio.db'))
    homeDb.close()
    expect(modeOf(home)).toBe(0o700)
  })

  it('self-heals a pre-existing 0644 DB with 0644 -wal/-shm sidecars on open', () => {
    const dir = makeDir()
    const dbPath = join(dir, 'studio.db')
    seedDb(dbPath)

    // Hold a second WAL connection open so SQLite keeps -wal/-shm on disk like a live 0.10.1 run.
    const holder = new DatabaseSync(dbPath)
    let reopened: StudioDb | null = null
    try {
      holder.exec('PRAGMA journal_mode = WAL;')
      holder
        .prepare("INSERT INTO app_settings (key, value, updated_at) VALUES ('k2', 'v2', 0)")
        .run()
      for (const suffix of ['', '-wal', '-shm']) {
        expect(existsSync(`${dbPath}${suffix}`)).toBe(true)
        chmodSync(`${dbPath}${suffix}`, 0o644)
      }

      reopened = new StudioDb(dbPath)
      expect(modeOf(dbPath)).toBe(0o600)
      expect(modeOf(`${dbPath}-wal`)).toBe(0o600)
      expect(modeOf(`${dbPath}-shm`)).toBe(0o600)
    } finally {
      reopened?.close()
      holder.close()
    }
  })

  it('derives 0600 for -wal/-shm recreated after a clean close', () => {
    const dir = makeDir()
    const dbPath = join(dir, 'studio.db')
    seedDb(dbPath)
    expect(existsSync(`${dbPath}-wal`)).toBe(false)

    const db = new StudioDb(dbPath)
    try {
      db.db
        .prepare("INSERT INTO app_settings (key, value, updated_at) VALUES ('k3', 'v3', 0)")
        .run()
      expect(modeOf(`${dbPath}-wal`)).toBe(0o600)
      expect(modeOf(`${dbPath}-shm`)).toBe(0o600)
    } finally {
      db.close()
    }
  })

  it('creates backups/ as 0700 with 0600 backup .db and manifest JSON', () => {
    vi.stubEnv('AGENT_STUDIO_APP_VERSION', '0.10.1')
    vi.stubEnv('AGENT_STUDIO_CHANNEL', 'stable')
    const dir = makeDir()
    const dbPath = join(dir, 'studio.db')
    seedDb(dbPath)

    expect(guardDatabaseBeforeOpen(dbPath)).toEqual({})
    const backupsDir = join(dir, 'backups')
    expect(modeOf(backupsDir)).toBe(0o700)
    const backups = listBackupFiles(backupsDir)
    expect(backups).toHaveLength(1)
    const backupFile = backups[0] ?? ''
    expect(modeOf(join(backupsDir, backupFile))).toBe(0o600)
    expect(modeOf(join(backupsDir, `${backupFile}.json`))).toBe(0o600)
    expect(modeOf(join(backupsDir, LAST_BACKUP_FILE))).toBe(0o600)
  })

  it('self-heals a 0755 backups/ dir and 0644 snapshots even when no new backup is due', () => {
    vi.stubEnv('AGENT_STUDIO_APP_VERSION', '0.10.1')
    vi.stubEnv('AGENT_STUDIO_CHANNEL', 'stable')
    const dir = makeDir()
    const dbPath = join(dir, 'studio.db')
    seedDb(dbPath)
    guardDatabaseBeforeOpen(dbPath)

    const backupsDir = join(dir, 'backups')
    const backupFile = listBackupFiles(backupsDir)[0] ?? ''
    const legacySnapshot = join(backupsDir, 'pre-upgrade-20260101.db')
    const outsideTarget = join(dir, 'outside.db')
    writeFileSync(legacySnapshot, 'legacy')
    writeFileSync(outsideTarget, 'outside')
    symlinkSync(outsideTarget, join(backupsDir, 'linked.db'))
    chmodSync(backupsDir, 0o755)
    chmodSync(join(backupsDir, backupFile), 0o644)
    chmodSync(legacySnapshot, 0o644)
    chmodSync(outsideTarget, 0o644)

    // Second run within 24h on the same version: no new backup, but existing files still self-heal.
    guardDatabaseBeforeOpen(dbPath)
    expect(listBackupFiles(backupsDir)).toHaveLength(1)
    expect(modeOf(backupsDir)).toBe(0o700)
    expect(modeOf(join(backupsDir, backupFile))).toBe(0o600)
    expect(modeOf(legacySnapshot)).toBe(0o600)
    // Symlinks inside backups/ are never followed.
    expect(modeOf(outsideTarget)).toBe(0o644)
  })

  it('installs a restored DB and quarantined corrupt copy as 0600', () => {
    vi.stubEnv('AGENT_STUDIO_APP_VERSION', '0.10.1')
    vi.stubEnv('AGENT_STUDIO_CHANNEL', 'stable')
    const dir = makeDir()
    const dbPath = join(dir, 'studio.db')
    seedDb(dbPath)
    guardDatabaseBeforeOpen(dbPath)

    const backupsDir = join(dir, 'backups')
    const backupFile = listBackupFiles(backupsDir)[0] ?? ''
    // Simulate a pre-hardening 0644 backup and a corrupt live DB.
    chmodSync(join(backupsDir, backupFile), 0o644)
    writeFileSync(dbPath, Buffer.from('not a sqlite database at all, padded'.repeat(64)))
    chmodSync(dbPath, 0o644)

    const result = guardDatabaseBeforeOpen(dbPath)
    expect(result.restoredFromBackup?.backup_file).toBe(backupFile)
    expect(modeOf(dbPath)).toBe(0o600)
    const corrupt = readdirSync(backupsDir).filter((name) => name.startsWith('corrupt-'))
    expect(corrupt).toHaveLength(1)
    expect(modeOf(join(backupsDir, corrupt[0] ?? ''))).toBe(0o600)
  })

  it('writeFileAtomicSync keeps 0755 for executables and applies an explicit 0600 mode', () => {
    const dir = makeDir()
    const shim = join(dir, 'shim')
    const manifest = join(dir, 'manifest.json')
    writeFileAtomicSync(shim, '#!/bin/sh\n', true)
    writeFileAtomicSync(manifest, '{}\n', false, 0o600)
    expect(modeOf(shim)).toBe(0o755)
    expect(modeOf(manifest)).toBe(0o600)
  })
})
