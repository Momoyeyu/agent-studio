import { type ChildProcess, spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { readLastBackupRecord, sha256File } from '../../src/kernel/db-backup.ts'
import {
  BACKUP_FAILED_MESSAGE,
  DB_CORRUPT_MESSAGE,
  guardDatabaseBeforeOpen,
} from '../../src/kernel/db-guardian.ts'
import { bootstrapKernel } from '../../src/kernel/index.ts'
import { KERNEL_LOCKED_MARKER, kernelLockPath } from '../../src/kernel/kernel-lock.ts'

const KERNEL_ENTRY = fileURLToPath(new URL('../../src/kernel/index.ts', import.meta.url))
const MASTER_TOKEN = 'guardian-boot-test-token'
const APP_VERSION = '0.8.0'
const CHANNEL = 'stable'
const BOOT_TIMEOUT_MS = 20_000
const SHUTDOWN_TIMEOUT_MS = 15_000
const BACKUP_FILE_RE = /^studio-.*\.db$/

const dirs: string[] = []

const makeDir = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

const listNames = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).sort() : [])

const seedProjects = (dbPath: string, names: string[]): void => {
  const db = new StudioDb(dbPath)
  try {
    for (const name of names) db.createProject({ name, root_dir: dirname(dbPath) })
  } finally {
    db.close()
  }
}

const stubInProcessEnv = (home: string): void => {
  vi.stubEnv('AGENT_STUDIO_HOME', home)
  vi.stubEnv('AGENT_STUDIO_SKILL_HOME', join(home, 'skills'))
  vi.stubEnv('AGENT_STUDIO_NO_RESTORE', '1')
  vi.stubEnv('AGENT_STUDIO_APP_VERSION', APP_VERSION)
  vi.stubEnv('AGENT_STUDIO_CHANNEL', CHANNEL)
}

// Creates a backup stamped one minute ago with real time restored before the kernel boots.
const createFreshBackup = (dbPath: string) => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(Date.now() - 60_000)
    vi.stubEnv('AGENT_STUDIO_APP_VERSION', APP_VERSION)
    vi.stubEnv('AGENT_STUDIO_CHANNEL', CHANNEL)
    expect(guardDatabaseBeforeOpen(dbPath)).toEqual({})
    const record = readLastBackupRecord(join(dirname(dbPath), 'backups'))
    expect(record).not.toBeNull()
    return record!
  } finally {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  }
}

const buildChildEnv = (home: string, dbPath: string): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.toUpperCase().startsWith('AGENT_STUDIO_')) env[key] = value
  }
  return {
    ...env,
    AGENT_STUDIO_HOME: home,
    AGENT_STUDIO_SKILL_HOME: join(home, 'skills'),
    AGENT_STUDIO_DB: dbPath,
    AGENT_STUDIO_MASTER_TOKEN: MASTER_TOKEN,
    AGENT_STUDIO_NO_RESTORE: '1',
    AGENT_STUDIO_APP_VERSION: APP_VERSION,
    AGENT_STUDIO_CHANNEL: CHANNEL,
  }
}

interface KernelChild {
  child: ChildProcess
  stdout: () => string
  stderr: () => string
  waitForExit: (timeoutMs: number) => Promise<number | null>
  waitForStdoutLine: (marker: string, timeoutMs: number) => Promise<string>
  stop: () => Promise<void>
}

const spawnKernel = (home: string, dbPath: string): KernelChild => {
  const child = spawn(
    process.execPath,
    ['--no-warnings', '--experimental-transform-types', KERNEL_ENTRY],
    { env: buildChildEnv(home, dbPath), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
  )
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8')
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8')
  })
  child.stdin?.on('error', () => undefined)
  const closed = new Promise<number | null>((resolveClose) => {
    child.once('close', (code) => resolveClose(code))
  })
  const isAlive = () => child.exitCode === null && child.signalCode === null
  const withTimeout = <T>(promise: Promise<T>, ms: number, label: string): Promise<T> =>
    new Promise<T>((resolveRace, rejectRace) => {
      const timer = setTimeout(
        () => rejectRace(new Error(`${label} timed out after ${ms}ms; stderr=${stderr}`)),
        ms
      )
      promise.then(
        (value) => {
          clearTimeout(timer)
          resolveRace(value)
        },
        (error: unknown) => {
          clearTimeout(timer)
          rejectRace(error instanceof Error ? error : new Error(String(error)))
        }
      )
    })

  const waitForStdoutLine = (marker: string, timeoutMs: number) => {
    const findLine = () => stdout.split('\n').find((line) => line.includes(marker))
    const linePromise = new Promise<string>((resolveLine, rejectLine) => {
      const existing = findLine()
      if (existing) {
        resolveLine(existing)
        return
      }
      const onData = () => {
        const line = findLine()
        if (!line) return
        child.stdout?.off('data', onData)
        resolveLine(line)
      }
      child.stdout?.on('data', onData)
      void closed.then((code) => {
        child.stdout?.off('data', onData)
        rejectLine(new Error(`kernel exited (${code}) before ${marker}; stderr=${stderr}`))
      })
    })
    return withTimeout(linePromise, timeoutMs, marker)
  }

  const stop = async () => {
    if (!isAlive()) {
      await closed
      return
    }
    child.stdin?.end()
    try {
      await withTimeout(closed, 3000, 'graceful stop')
    } catch {
      if (isAlive()) child.kill()
      await withTimeout(closed, 10_000, 'forced stop').catch(() => undefined)
    }
  }

  return {
    child,
    stdout: () => stdout,
    stderr: () => stderr,
    waitForExit: (timeoutMs) => withTimeout(closed, timeoutMs, 'kernel exit'),
    waitForStdoutLine,
    stop,
  }
}

const parseJsonLines = (stdout: string): Array<Record<string, unknown>> =>
  stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as Record<string, unknown>)

const expectBootError = (kernel: KernelChild, code: number | null, expectedCode: string) => {
  expect(code).toBe(1)
  const lines = parseJsonLines(kernel.stdout())
  expect(lines.some((line) => line.type === 'studio-kernel-ready')).toBe(false)
  const errorLine = lines.find((line) => line.type === 'studio-kernel-error')
  expect(errorLine?.code).toBe(expectedCode)
  const message = errorLine?.message
  expect(typeof message).toBe('string')
  expect(kernel.stderr()).toContain(String(message))
  return String(message)
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('kernel boot wire contract for the database guardian', () => {
  it('1. corrupt DB with no backups exits 1 with a redacted db_corrupt error', async () => {
    const home = makeDir('studio-boot-corrupt-')
    const dbPath = join(home, 'studio.db')
    seedProjects(dbPath, ['alpha', 'beta'])
    writeFileSync(dbPath, Buffer.alloc(8192, 0x41))
    const beforeSha = sha256File(dbPath)

    const kernel = spawnKernel(home, dbPath)
    try {
      const code = await kernel.waitForExit(BOOT_TIMEOUT_MS)
      const message = expectBootError(kernel, code, 'db_corrupt')
      expect(message).toBe(DB_CORRUPT_MESSAGE)
      expect(message).not.toContain(MASTER_TOKEN)
      expect(message).not.toContain(home)
      expect(message).not.toContain('AGENT_STUDIO_')
    } finally {
      await kernel.stop()
    }

    expect(sha256File(dbPath)).toBe(beforeSha)
    expect(existsSync(join(home, 'backups'))).toBe(false)
    expect(listNames(home).filter((name) => name.startsWith('corrupt-'))).toEqual([])
    expect(existsSync(kernelLockPath(dbPath))).toBe(false)
  }, 30_000)

  it('2. valid DB with a non-empty last-backup.json directory exits 1 with backup_failed', async () => {
    const home = makeDir('studio-boot-backup-fail-')
    const dbPath = join(home, 'studio.db')
    const backupsDir = join(home, 'backups')
    seedProjects(dbPath, ['alpha', 'beta'])
    mkdirSync(join(backupsDir, 'last-backup.json', 'occupied'), { recursive: true })
    const beforeSha = sha256File(dbPath)

    const kernel = spawnKernel(home, dbPath)
    try {
      const code = await kernel.waitForExit(BOOT_TIMEOUT_MS)
      expect(expectBootError(kernel, code, 'backup_failed')).toBe(BACKUP_FAILED_MESSAGE)
    } finally {
      await kernel.stop()
    }

    expect(sha256File(dbPath)).toBe(beforeSha)
    const backupNames = listNames(backupsDir)
    expect(backupNames.some((name) => name.startsWith('.tmp-'))).toBe(false)
    expect(backupNames.some((name) => BACKUP_FILE_RE.test(name))).toBe(false)
    expect(existsSync(kernelLockPath(dbPath))).toBe(false)
  }, 30_000)

  it('3. restores a corrupt DB with sidecars from a fresh backup and reports it on ready', async () => {
    const home = makeDir('studio-boot-restore-')
    const dbPath = join(home, 'studio.db')
    const backupsDir = join(home, 'backups')
    seedProjects(dbPath, ['alpha', 'beta', 'gamma'])
    const record = createFreshBackup(dbPath)
    const beforeBackups = listNames(backupsDir)
    writeFileSync(dbPath, Buffer.alloc(8192, 0x44))
    writeFileSync(`${dbPath}-wal`, Buffer.from('synthetic-wal-frames'))
    writeFileSync(`${dbPath}-shm`, Buffer.from('synthetic-shm-bytes'))

    const kernel = spawnKernel(home, dbPath)
    try {
      const readyLine = await kernel.waitForStdoutLine('studio-kernel-ready', BOOT_TIMEOUT_MS)
      const ready = JSON.parse(readyLine) as {
        type?: unknown
        restored_from_backup?: { backup_file?: unknown; created_at?: unknown }
      }
      expect(ready.type).toBe('studio-kernel-ready')
      const restored = ready.restored_from_backup
      expect(restored).toEqual({ backup_file: record.file, created_at: record.created_at })
      expect(String(restored?.backup_file)).toMatch(BACKUP_FILE_RE)
      expect(String(restored?.backup_file)).not.toMatch(/[/\\]/)
      expect(typeof restored?.created_at).toBe('number')

      const corruptNames = listNames(backupsDir).filter((name) => name.startsWith('corrupt-'))
      expect(corruptNames).toHaveLength(3)
      expect(corruptNames.some((name) => /^corrupt-.+\.db$/.test(name))).toBe(true)
      expect(corruptNames.some((name) => /^corrupt-.+\.db-wal$/.test(name))).toBe(true)
      expect(corruptNames.some((name) => /^corrupt-.+\.db-shm$/.test(name))).toBe(true)

      kernel.child.stdin?.end()
      expect(await kernel.waitForExit(SHUTDOWN_TIMEOUT_MS)).toBe(0)
    } finally {
      await kernel.stop()
    }

    expect(existsSync(kernelLockPath(dbPath))).toBe(false)
    const afterBackups = listNames(backupsDir).filter((name) => !name.startsWith('corrupt-'))
    expect(afterBackups).toEqual(beforeBackups)
  }, 40_000)

  it('4. in-process bootstrapKernel skips backup for a healthy DB with a fresh manifest', async () => {
    const home = makeDir('studio-boot-inproc-')
    const dbPath = join(home, 'studio.db')
    const backupsDir = join(home, 'backups')
    seedProjects(dbPath, ['alpha', 'beta'])
    createFreshBackup(dbPath)
    stubInProcessEnv(home)
    const before = listNames(backupsDir)

    const kernel = await bootstrapKernel({
      dbPath,
      masterToken: MASTER_TOKEN,
      autoRestore: false,
    })
    try {
      expect(kernel.restoredFromBackup).toBeUndefined()
      expect(listNames(backupsDir)).toEqual(before)
      expect(before.some((name) => name.startsWith('corrupt-'))).toBe(false)
    } finally {
      await kernel.shutdown()
    }

    expect(existsSync(kernelLockPath(dbPath))).toBe(false)
  }, 30_000)

  it('5. in-process bootstrapKernel takes kernel.lock before running the guardian', async () => {
    const home = makeDir('studio-boot-lock-')
    const dbPath = join(home, 'studio.db')
    const backupsDir = join(home, 'backups')
    stubInProcessEnv(home)
    seedProjects(dbPath, ['alpha', 'beta'])

    const first = await bootstrapKernel({
      dbPath,
      masterToken: MASTER_TOKEN,
      autoRestore: false,
    })
    let second: Awaited<ReturnType<typeof bootstrapKernel>> | undefined
    try {
      expect(existsSync(kernelLockPath(dbPath))).toBe(true)
      const before = listNames(backupsDir)
      expect(before.some((name) => BACKUP_FILE_RE.test(name))).toBe(true)

      // A new app version would force a fresh G1 backup if the guardian ran before the lock.
      vi.stubEnv('AGENT_STUDIO_APP_VERSION', '0.9.0')
      const attempt = bootstrapKernel({
        dbPath,
        masterToken: MASTER_TOKEN,
        autoRestore: false,
      })
      second = await attempt.catch(() => undefined)
      await expect(attempt).rejects.toThrow(KERNEL_LOCKED_MARKER)

      expect(second).toBeUndefined()
      expect(listNames(backupsDir)).toEqual(before)
      expect(readLastBackupRecord(backupsDir)?.app_version).toBe(APP_VERSION)
    } finally {
      await second?.shutdown()
      await first.shutdown()
    }

    expect(existsSync(kernelLockPath(dbPath))).toBe(false)
  }, 30_000)
})
