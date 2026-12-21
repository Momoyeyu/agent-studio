import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import {
  BACKUP_INTERVAL_MS,
  type BackupRecord,
  formatUtcCompact,
  LAST_BACKUP_FILE,
  listBackupFiles,
  readLastBackupRecord,
  resolveBackupVersion,
  resolveSafeBackupFile,
  sha256File,
} from '../../src/kernel/db-backup.ts'
import {
  BACKUP_FAILED_MESSAGE,
  GuardianBootError,
  guardDatabaseBeforeOpen,
} from '../../src/kernel/db-guardian.ts'
import { resolveTaskStorageDir } from '../../src/kernel/paths.ts'

const fsHooks = vi.hoisted(() => ({ occupyDirOnRename: null as string | null }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const renameSync = (...args: Parameters<typeof actual.renameSync>): void => {
    if (fsHooks.occupyDirOnRename && String(args[1]) === fsHooks.occupyDirOnRename) {
      const dir = fsHooks.occupyDirOnRename
      fsHooks.occupyDirOnRename = null
      actual.mkdirSync(dir)
    }
    actual.renameSync(...args)
  }
  return { ...actual, renameSync }
})

const T0 = Date.UTC(2026, 11, 20, 3, 4, 5)
const HOUR_MS = 60 * 60 * 1000
const FIRST_BACKUP = 'studio-20261220T030405Z-unknown-to-0.8.0.db'
const tempDirs: string[] = []

afterEach(() => {
  fsHooks.occupyDirOnRename = null
  vi.useRealTimers()
  vi.unstubAllEnvs()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const makeDir = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'studio-guardian-')))
  tempDirs.push(dir)
  return dir
}

const setVersion = (version: string, channel: 'stable' | 'beta' = 'stable'): void => {
  vi.stubEnv('AGENT_STUDIO_APP_VERSION', version)
  vi.stubEnv('AGENT_STUDIO_CHANNEL', channel)
}

const backupName = (offsetMs: number, from: string, to: string): string =>
  `studio-${formatUtcCompact(T0 + offsetMs)}-${from}-to-${to}.db`

const withDb = <T>(filePath: string, fn: (db: DatabaseSync) => T, readOnly = true): T => {
  const db = new DatabaseSync(filePath, { readOnly })
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

const withWriter = <T>(p: string, fn: (db: DatabaseSync) => T): T => withDb(p, fn, false)

const seedStudioDb = (dbPath: string, cwd: string): void => {
  const db = new StudioDb(dbPath)
  const dir = `'${cwd.replaceAll("'", "''")}'`
  try {
    db.db
      .prepare(
        'INSERT INTO projects (id, name, root_dir, directories, emoji, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, ?)'
      )
      .run('p1', 'proj', cwd, JSON.stringify([cwd]), T0, T0)
    db.db
      .prepare(
        'INSERT INTO tasks (id, project_id, storage_dir, name, root_node_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run('t-1', 'p1', resolveTaskStorageDir({ id: 't-1' }), 'task-1', 'n-root', T0, T0)
    db.db.exec(`
      INSERT INTO nodes (id, task_id, parent_id, name, role, preset_id, cwd, auth_token,
        created_at, updated_at) VALUES
        ('n-root', 't-1', NULL, 'boss', 'leader', 'claude', ${dir}, 'tok-r', ${T0}, ${T0}),
        ('n-child', 't-1', 'n-root', 'worker', 'worker', 'codex', ${dir}, 'tok-c', ${T0}, ${T0});
      INSERT INTO messages (id, task_id, from_node_id, to_node_id, kind, body, created_at)
        VALUES ('m1', 't-1', 'n-root', 'n-child', 'send', 'hi worker', ${T0});
      INSERT INTO reports (id, task_id, node_id, node_name, body, created_at)
        VALUES ('r1', 't-1', 'n-child', 'worker', 'report body', ${T0});
    `)
  } finally {
    db.close()
  }
}

const LEGACY_SCHEMA = `
  CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL);
  CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL);
  CREATE TABLE nodes (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, name TEXT NOT NULL);
  INSERT INTO projects VALUES ('p1', 'legacy');
  INSERT INTO tasks VALUES ('t1', 'p1', 'legacy-task');
  INSERT INTO nodes VALUES ('n1', 't1', 'root'), ('n2', 't1', 'worker');
`

const seedLegacyDb = (dbPath: string): void => withWriter(dbPath, (raw) => raw.exec(LEGACY_SCHEMA))

const setupDb = (seed: (dbPath: string, dir: string) => void = seedStudioDb, version = '0.8.0') => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(T0)
  setVersion(version)
  const dir = makeDir()
  const dbPath = join(dir, 'studio.db')
  seed(dbPath, dir)
  return { dir, dbPath, backupsDir: join(dir, 'backups') }
}

const runVersionedBackups = (dbPath: string, count: number): string[] => {
  const names: string[] = []
  for (let i = 0; i < count; i += 1) {
    vi.setSystemTime(T0 + i * 1000)
    setVersion(`0.8.${i}`)
    guardDatabaseBeforeOpen(dbPath)
    names.push(backupName(i * 1000, i === 0 ? 'unknown' : `0.8.${i - 1}`, `0.8.${i}`))
  }
  return names
}

const blockLastBackupWithDir = (backupsDir: string): void => {
  const lastPath = join(backupsDir, LAST_BACKUP_FILE)
  rmSync(lastPath, { force: true })
  mkdirSync(lastPath, { recursive: true })
  writeFileSync(join(lastPath, 'blocker.txt'), 'x')
}

const tempEntries = (dir: string): string[] =>
  readdirSync(dir).filter((name) => name.startsWith('.tmp-') || name.endsWith('.tmp'))

const walSidecars = (p: string) => [existsSync(`${p}-wal`), existsSync(`${p}-shm`)]

const snapshotFile = (p: string) => ({ sha256: sha256File(p), mtimeMs: statSync(p).mtimeMs })

const expectBackupFailed = (dbPath: string): void => {
  const before = snapshotFile(dbPath)
  let caught: unknown
  try {
    guardDatabaseBeforeOpen(dbPath)
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(GuardianBootError)
  const err = caught as GuardianBootError
  expect([err.code, err.message]).toEqual(['backup_failed', BACKUP_FAILED_MESSAGE])
  expect(err.message).toContain('backups')
  expect(snapshotFile(dbPath)).toEqual(before)
}

describe('G1 pre-write online backup', () => {
  it('creates the first backup with exact manifests, counts, sha256, and seeded rows', () => {
    const { dbPath, backupsDir } = setupDb()
    expect(guardDatabaseBeforeOpen(dbPath)).toEqual({})
    const backupPath = join(backupsDir, FIRST_BACKUP)
    expect(listBackupFiles(backupsDir)).toEqual([FIRST_BACKUP])
    const lastRaw = readFileSync(join(backupsDir, LAST_BACKUP_FILE), 'utf8')
    expect(readFileSync(join(backupsDir, `${FIRST_BACKUP}.json`), 'utf8')).toBe(lastRaw)
    const record = JSON.parse(lastRaw) as BackupRecord
    expect(Object.keys(record).sort()).toEqual(
      ['app_version', 'channel', 'counts', 'created_at', 'file', 'schema_version', 'sha256'].sort()
    )
    expect(Object.keys(record.counts).sort()).toEqual(['messages', 'nodes', 'reports', 'tasks'])
    expect(record).toMatchObject({ app_version: '0.8.0', channel: 'stable', created_at: T0 })
    expect([record.file, basename(record.file)]).toEqual([FIRST_BACKUP, FIRST_BACKUP])
    expect(record.sha256).toBe(sha256File(backupPath))
    expect(record.counts).toEqual({ tasks: 1, nodes: 2, messages: 1, reports: 1 })
    expect(record.schema_version).toMatch(/^ddl:[0-9a-f]{12}$/)
    expect(readLastBackupRecord(backupsDir)).toEqual(record)
    withDb(backupPath, (db) => {
      const all = (sql: string) => db.prepare(sql).all()
      expect(all('PRAGMA quick_check')).toEqual([{ quick_check: 'ok' }])
      expect(all('SELECT name FROM projects')).toEqual([{ name: 'proj' }])
      expect(all('SELECT id, name FROM tasks')).toEqual([{ id: 't-1', name: 'task-1' }])
      expect(all('SELECT id FROM nodes ORDER BY id')).toEqual([{ id: 'n-child' }, { id: 'n-root' }])
      expect(all('SELECT body FROM messages')).toEqual([{ body: 'hi worker' }])
      expect(all('SELECT body FROM reports')).toEqual([{ body: 'report body' }])
    })
  })

  it('backs up on version upgrade and names the file <from>-to-<to>', () => {
    const { dbPath, backupsDir } = setupDb(seedStudioDb, '0.7.12')
    guardDatabaseBeforeOpen(dbPath)
    const first = backupName(0, 'unknown', '0.7.12')
    expect(listBackupFiles(backupsDir)).toEqual([first])
    vi.setSystemTime(T0 + HOUR_MS)
    setVersion('0.8.0')
    expect(guardDatabaseBeforeOpen(dbPath)).toEqual({})
    const upgraded = backupName(HOUR_MS, '0.7.12', '0.8.0')
    const last = readLastBackupRecord(backupsDir)
    expect(listBackupFiles(backupsDir)).toEqual([upgraded, first])
    expect(last).toMatchObject({ app_version: '0.8.0', channel: 'stable', file: upgraded })
    expect(last?.created_at).toBe(T0 + HOUR_MS)
  })

  it('backs up on channel change within 24h even when the version is unchanged', () => {
    const { dbPath, backupsDir } = setupDb()
    guardDatabaseBeforeOpen(dbPath)
    vi.setSystemTime(T0 + HOUR_MS)
    setVersion('0.8.0', 'beta')
    guardDatabaseBeforeOpen(dbPath)
    const betaBackup = backupName(HOUR_MS, '0.8.0', '0.8.0')
    expect(listBackupFiles(backupsDir)).toEqual([betaBackup, FIRST_BACKUP])
    expect(readLastBackupRecord(backupsDir)).toMatchObject({ channel: 'beta', file: betaBackup })
  })

  it('backs up on schema DDL change within 24h with a new schema_version', () => {
    const { dbPath, backupsDir } = setupDb()
    guardDatabaseBeforeOpen(dbPath)
    const before = readLastBackupRecord(backupsDir)
    vi.setSystemTime(T0 + HOUR_MS)
    withWriter(dbPath, (raw) => raw.exec('CREATE INDEX idx_extra_test ON nodes(name)'))
    guardDatabaseBeforeOpen(dbPath)
    const after = readLastBackupRecord(backupsDir)
    expect(after?.file).toBe(backupName(HOUR_MS, '0.8.0', '0.8.0'))
    expect(after?.schema_version).toMatch(/^ddl:[0-9a-f]{12}$/)
    expect(after?.schema_version).not.toBe(before?.schema_version)
  })

  it('backs up when last-backup.json is missing, malformed, or dangling', () => {
    for (const initial of [null, '{ not json']) {
      const { dbPath, backupsDir } = setupDb()
      mkdirSync(backupsDir, { recursive: true })
      if (initial !== null) writeFileSync(join(backupsDir, LAST_BACKUP_FILE), initial)
      guardDatabaseBeforeOpen(dbPath)
      expect(listBackupFiles(backupsDir)).toEqual([FIRST_BACKUP])
      expect(readLastBackupRecord(backupsDir)?.file).toBe(FIRST_BACKUP)
    }
    const { dbPath, backupsDir } = setupDb()
    guardDatabaseBeforeOpen(dbPath)
    rmSync(join(backupsDir, FIRST_BACKUP))
    vi.setSystemTime(T0 + HOUR_MS)
    guardDatabaseBeforeOpen(dbPath)
    const replacement = backupName(HOUR_MS, '0.8.0', '0.8.0')
    expect(listBackupFiles(backupsDir)).toEqual([replacement])
    expect(readLastBackupRecord(backupsDir)?.file).toBe(replacement)
    expect(existsSync(join(backupsDir, replacement))).toBe(true)
  })

  it('skips backups under 24h old and backs up at exactly 24h', () => {
    const { dbPath, backupsDir } = setupDb()
    guardDatabaseBeforeOpen(dbPath)
    const lastPath = join(backupsDir, LAST_BACKUP_FILE)
    const initialBytes = readFileSync(lastPath, 'utf8')
    for (const elapsed of [HOUR_MS, BACKUP_INTERVAL_MS - 1]) {
      vi.setSystemTime(T0 + elapsed)
      expect(guardDatabaseBeforeOpen(dbPath)).toEqual({})
      expect(listBackupFiles(backupsDir)).toEqual([FIRST_BACKUP])
      expect(readFileSync(lastPath, 'utf8')).toBe(initialBytes)
    }
    vi.setSystemTime(T0 + BACKUP_INTERVAL_MS)
    guardDatabaseBeforeOpen(dbPath)
    const daily = backupName(BACKUP_INTERVAL_MS, '0.8.0', '0.8.0')
    expect(daily).toBe('studio-20261221T030405Z-0.8.0-to-0.8.0.db')
    expect(listBackupFiles(backupsDir)).toEqual([daily, FIRST_BACKUP])
    expect(readLastBackupRecord(backupsDir)?.created_at).toBe(T0 + BACKUP_INTERVAL_MS)
  })

  it('skips :memory:, missing paths, and 0-byte database files without creating backups/', () => {
    const dir = makeDir()
    const emptyDb = join(dir, 'studio.db')
    writeFileSync(emptyDb, '')
    expect(guardDatabaseBeforeOpen(':memory:')).toEqual({})
    expect(guardDatabaseBeforeOpen(join(dir, 'missing.db'))).toEqual({})
    expect(guardDatabaseBeforeOpen(emptyDb)).toEqual({})
    expect(existsSync(join(dir, 'backups'))).toBe(false)
  })

  it('falls back to package.json version and stable channel when env vars are unset', () => {
    vi.unstubAllEnvs()
    vi.stubEnv('AGENT_STUDIO_APP_VERSION', '')
    vi.stubEnv('AGENT_STUDIO_CHANNEL', '')
    const pkgUrl = new URL('../../package.json', import.meta.url)
    const pkg = JSON.parse(readFileSync(pkgUrl, 'utf8')) as { version: string }
    expect(pkg.version.length).toBeGreaterThan(0)
    expect(resolveBackupVersion({})).toEqual({ appVersion: pkg.version, channel: 'stable' })
    expect(resolveBackupVersion()).toEqual({ appVersion: pkg.version, channel: 'stable' })
  })

  it('captures rows that live only in -wal while a writer connection stays open', () => {
    const { dir, dbPath, backupsDir } = setupDb()
    withWriter(dbPath, (writer) => {
      writer.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;')
      const insert =
        'INSERT INTO projects (id, name, root_dir, directories, created_at, updated_at)'
      writer
        .prepare(`${insert} VALUES (?, ?, ?, ?, 1, 1)`)
        .run('p-wal', 'wal-only-project', dir, JSON.stringify([dir]))
      expect(statSync(`${dbPath}-wal`).size).toBeGreaterThan(0)
      expect(guardDatabaseBeforeOpen(dbPath)).toEqual({})
      withDb(join(backupsDir, FIRST_BACKUP), (backup) => {
        const walRow = backup.prepare("SELECT name FROM projects WHERE id = 'p-wal'").all()
        expect(backup.prepare('PRAGMA quick_check').all()).toEqual([{ quick_check: 'ok' }])
        expect(walRow).toEqual([{ name: 'wal-only-project' }])
      })
    })
  })

  it('rotates to the newest 5 studio-*.db backups and leaves unrelated files untouched', () => {
    const { dbPath, backupsDir } = setupDb()
    const corrupt = join(backupsDir, 'corrupt-20260101T000000Z.db')
    mkdirSync(backupsDir, { recursive: true })
    writeFileSync(corrupt, 'corrupt-scene')
    writeFileSync(join(backupsDir, 'notes.db'), 'notes')
    const kept = runVersionedBackups(dbPath, 7).slice(-5).reverse()
    expect(listBackupFiles(backupsDir)).toEqual(kept)
    const sidecars = readdirSync(backupsDir).filter((name) => name.endsWith('.db.json'))
    expect(sidecars.sort()).toEqual(kept.map((name) => `${name}.json`).sort())
    expect(readLastBackupRecord(backupsDir)?.file).toBe(kept[0])
    expect(readFileSync(corrupt, 'utf8')).toBe('corrupt-scene')
    expect(readFileSync(join(backupsDir, 'notes.db'), 'utf8')).toBe('notes')
  })

  it('keeps symlinked backups and their targets during rotation and rejects unsafe paths', () => {
    const { dbPath, backupsDir } = setupDb()
    const outsideFile = join(makeDir(), 'outside.db')
    writeFileSync(outsideFile, 'precious')
    mkdirSync(backupsDir, { recursive: true })
    const linkName = 'studio-20250101T000000Z-a-to-b.db'
    symlinkSync(outsideFile, join(backupsDir, linkName), 'file')
    const created = runVersionedBackups(dbPath, 6)
    expect(listBackupFiles(backupsDir)).toEqual(created.slice(-5).reverse())
    expect(existsSync(join(backupsDir, created[0]!))).toBe(false)
    expect(lstatSync(join(backupsDir, linkName)).isSymbolicLink()).toBe(true)
    expect(readFileSync(outsideFile, 'utf8')).toBe('precious')
    mkdirSync(join(backupsDir, 'dir.db'))
    for (const bad of ['../x.db', 'sub/x.db', 'sub\\x.db', linkName, 'dir.db']) {
      expect(resolveSafeBackupFile(backupsDir, bad)).toBeNull()
    }
    expect(resolveSafeBackupFile(backupsDir, created[5]!)).toBe(join(backupsDir, created[5]!))
  })

  it('fails closed when backups/ is a regular file', () => {
    const { dir, dbPath } = setupDb()
    writeFileSync(join(dir, 'backups'), 'x')
    expectBackupFailed(dbPath)
    expect(readFileSync(join(dir, 'backups'), 'utf8')).toBe('x')
    expect(tempEntries(dir)).toEqual([])
  })

  it('cleans up the new backup and sidecar when last-backup.json is a non-empty directory', () => {
    const { dbPath, backupsDir } = setupDb()
    blockLastBackupWithDir(backupsDir)
    expectBackupFailed(dbPath)
    expect(existsSync(join(backupsDir, FIRST_BACKUP))).toBe(false)
    expect(existsSync(join(backupsDir, `${FIRST_BACKUP}.json`))).toBe(false)
    expect(readdirSync(backupsDir)).toEqual([LAST_BACKUP_FILE])
    expect(tempEntries(backupsDir)).toEqual([])
  })

  it('fails closed and removes temp files when the final backup path is a directory', () => {
    const { dbPath, backupsDir } = setupDb()
    mkdirSync(backupsDir, { recursive: true })
    const finalPath = join(backupsDir, FIRST_BACKUP)
    // nextBackupFileName skips pre-existing paths, so occupy the deterministic target at rename.
    fsHooks.occupyDirOnRename = finalPath
    expectBackupFailed(dbPath)
    expect(fsHooks.occupyDirOnRename).toBeNull()
    expect(statSync(finalPath).isDirectory()).toBe(true)
    expect(tempEntries(backupsDir)).toEqual([])
  })

  it('backs up legacy schemas with zero counts and never opens them for writing on failure', () => {
    const { dbPath, backupsDir } = setupDb(seedLegacyDb)
    expect(guardDatabaseBeforeOpen(dbPath)).toEqual({})
    const legacy = readLastBackupRecord(backupsDir)
    expect(legacy?.counts).toEqual({ tasks: 1, nodes: 2, messages: 0, reports: 0 })
    expect(walSidecars(dbPath)).toEqual([false, false])
    blockLastBackupWithDir(backupsDir)
    vi.setSystemTime(T0 + 1000)
    expectBackupFailed(dbPath)
    expect(listBackupFiles(backupsDir)).toEqual([FIRST_BACKUP])
    expect(tempEntries(backupsDir)).toEqual([])
    expect(walSidecars(dbPath)).toEqual([false, false])
    withDb(dbPath, (db) => {
      const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
      expect(rows.map((row) => String(row.name)).sort()).toEqual(['nodes', 'projects', 'tasks'])
    })
  })
})
