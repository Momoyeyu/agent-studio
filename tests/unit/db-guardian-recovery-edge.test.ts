import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { sha256File } from '../../src/kernel/db-backup.ts'
import {
  DB_RESTORE_FAILED_MESSAGE,
  DB_UNVERIFIABLE_MESSAGE,
  GuardianBootError,
  guardDatabaseBeforeOpen,
} from '../../src/kernel/db-guardian.ts'

const fsHooks = vi.hoisted(() => ({
  onRename: null as ((from: string, to: string) => void) | null,
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    renameSync: (from: Parameters<typeof actual.renameSync>[0], to: string) => {
      fsHooks.onRename?.(String(from), String(to))
      actual.renameSync(from, to)
    },
  }
})

const T1 = Date.UTC(2026, 0, 10, 8, 0, 0)
const T2 = T1 + 60 * 1000
const eperm = () => Object.assign(new Error('injected EPERM'), { code: 'EPERM' })

describe('guardDatabaseBeforeOpen restore interruption and unverifiable database', () => {
  let root = ''
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'studio-guardian-edge-')))
    vi.useFakeTimers({ toFake: ['Date'] })
    fsHooks.onRename = null
  })
  afterEach(() => {
    fsHooks.onRename = null
    vi.useRealTimers()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })

  const seedWithBackup = () => {
    const dbPath = join(root, 'studio.db')
    const db = new StudioDb(dbPath)
    db.createProject({ name: 'keep-me', root_dir: root })
    db.close()
    vi.stubEnv('AGENT_STUDIO_APP_VERSION', '0.7.12')
    vi.setSystemTime(T1)
    expect(guardDatabaseBeforeOpen(dbPath)).toEqual({})
    const garbage = Buffer.alloc(8192, 0x45)
    const wal = Buffer.from('edge-wal-frames')
    const shm = Buffer.from('edge-shm-bytes')
    writeFileSync(dbPath, garbage)
    writeFileSync(`${dbPath}-wal`, wal)
    writeFileSync(`${dbPath}-shm`, shm)
    vi.setSystemTime(T2)
    return { dbPath, garbage, wal, shm }
  }

  const expectSceneRestored = (scene: ReturnType<typeof seedWithBackup>, thrown: unknown): void => {
    expect(thrown).toBeInstanceOf(GuardianBootError)
    expect((thrown as GuardianBootError).code).toBe('db_corrupt')
    expect((thrown as GuardianBootError).message).toBe(DB_RESTORE_FAILED_MESSAGE)
    expect(readFileSync(scene.dbPath).equals(scene.garbage)).toBe(true)
    expect(readFileSync(`${scene.dbPath}-wal`).equals(scene.wal)).toBe(true)
    expect(readFileSync(`${scene.dbPath}-shm`).equals(scene.shm)).toBe(true)
    expect(readdirSync(root).some((name) => name.startsWith('.studio-restore-'))).toBe(false)
    const quarantined = readdirSync(join(root, 'backups')).filter((n) => n.startsWith('corrupt-'))
    expect(quarantined).toEqual([])
  }

  const captureError = (run: () => unknown): unknown => {
    try {
      run()
      return null
    } catch (error) {
      return error
    }
  }

  it('rolls the corrupt trio back when moving -wal fails persistently', () => {
    const scene = seedWithBackup()
    let hits = 0
    fsHooks.onRename = (from, to) => {
      if (from === `${scene.dbPath}-wal` && to.includes('corrupt-')) {
        hits += 1
        throw eperm()
      }
    }
    expectSceneRestored(
      scene,
      captureError(() => guardDatabaseBeforeOpen(scene.dbPath))
    )
    expect(hits).toBeGreaterThan(1)
  })

  it('rolls the corrupt trio back when installing the staged copy fails persistently', () => {
    const scene = seedWithBackup()
    fsHooks.onRename = (from, to) => {
      if (from.includes('.studio-restore-') && to === scene.dbPath) throw eperm()
    }
    expectSceneRestored(
      scene,
      captureError(() => guardDatabaseBeforeOpen(scene.dbPath))
    )
  })

  it('retries a transient EPERM on the staged rename and completes the restore', () => {
    const scene = seedWithBackup()
    let failed = false
    fsHooks.onRename = (from, to) => {
      if (!failed && from.includes('.studio-restore-') && to === scene.dbPath) {
        failed = true
        throw eperm()
      }
    }
    const result = guardDatabaseBeforeOpen(scene.dbPath)
    expect(failed).toBe(true)
    expect(result.restoredFromBackup?.backup_file).toMatch(/^studio-.*\.db$/)
    const reopened = new StudioDb(scene.dbPath)
    try {
      expect(reopened.listProjects().map((p) => p.name)).toEqual(['keep-me'])
    } finally {
      reopened.close()
    }
  })

  it('fails closed with a temp-dir hint and leaves everything untouched when unverifiable', () => {
    const dbPath = join(root, 'studio.db')
    const db = new StudioDb(dbPath)
    db.createProject({ name: 'healthy', root_dir: root })
    db.close()
    const before = sha256File(dbPath)
    const notADir = join(root, 'not-a-dir')
    writeFileSync(notADir, 'x')
    vi.stubEnv('TMPDIR', notADir)
    vi.stubEnv('TEMP', notADir)
    vi.stubEnv('TMP', notADir)

    const thrown = captureError(() => guardDatabaseBeforeOpen(dbPath))
    expect(thrown).toBeInstanceOf(GuardianBootError)
    expect((thrown as GuardianBootError).code).toBe('db_corrupt')
    expect((thrown as GuardianBootError).message).toBe(DB_UNVERIFIABLE_MESSAGE)
    expect(sha256File(dbPath)).toBe(before)
    expect(existsSync(join(dirname(dbPath), 'backups'))).toBe(false)
  })
})
