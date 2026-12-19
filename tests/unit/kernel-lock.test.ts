import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  acquireKernelLock,
  KERNEL_LOCKED_MARKER,
  kernelLockPath,
} from '../../src/kernel/kernel-lock.ts'
import {
  isSameProcessIdentity,
  normalizeExePath,
  type ProcessIdentity,
  parseLsofTxtPath,
  parsePsLstart,
  parseWindowsIdentity,
} from '../../src/kernel/process-identity.ts'

const identityMocks = vi.hoisted(() => ({
  currentProcessIdentity: vi.fn<() => ProcessIdentity>(),
  probeProcessIdentity:
    vi.fn<(pid: number, platform?: NodeJS.Platform) => ProcessIdentity | null>(),
}))

vi.mock('../../src/kernel/process-identity.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/kernel/process-identity.ts')>()
  return {
    ...actual,
    currentProcessIdentity: identityMocks.currentProcessIdentity,
    probeProcessIdentity: identityMocks.probeProcessIdentity,
  }
})

type ProcessIdentityModule = typeof import('../../src/kernel/process-identity.ts')

const OWNER_PID = 4242
const OWNER_START_MS = 1_760_000_000_000
const OWN_EXE = '/mock/bin/node'
const tempDirs: string[] = []

const makeSandbox = (): { dbPath: string; lockPath: string } => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-kernel-lock-'))
  tempDirs.push(dir)
  const dbPath = join(dir, 'studio.db')
  return { dbPath, lockPath: kernelLockPath(dbPath) }
}

const writeLock = (lockPath: string, record: Record<string, unknown>): string => {
  const raw = JSON.stringify(record)
  writeFileSync(lockPath, raw, 'utf8')
  return raw
}

const writeFullLock = (lockPath: string, overrides: Record<string, unknown> = {}): string =>
  writeLock(lockPath, {
    pid: OWNER_PID,
    nonce: 'owner-nonce',
    started_at: OWNER_START_MS + 500,
    process_start_time: OWNER_START_MS,
    exe_realpath: OWN_EXE,
    ...overrides,
  })

const readLockJson = (lockPath: string): Record<string, unknown> =>
  JSON.parse(readFileSync(lockPath, 'utf8')) as Record<string, unknown>

const stubKill = (liveness: (pid: number) => 'alive' | 'dead' | 'eperm') =>
  vi.spyOn(process, 'kill').mockImplementation((pid) => {
    const result = liveness(pid)
    if (result === 'alive') return true
    throw Object.assign(new Error(result), { code: result === 'eperm' ? 'EPERM' : 'ESRCH' })
  })

const expectReclaimed = (dbPath: string, lockPath: string): void => {
  const release = acquireKernelLock(dbPath)
  const record = readLockJson(lockPath)
  expect(record.pid).toBe(process.pid)
  expect(record.nonce).not.toBe('owner-nonce')
  expect(record.exe_realpath).toBe(OWN_EXE)
  release()
  expect(existsSync(lockPath)).toBe(false)
}

const importRealIdentity = (): Promise<ProcessIdentityModule> =>
  vi.importActual<ProcessIdentityModule>('../../src/kernel/process-identity.ts')

beforeEach(() => {
  identityMocks.currentProcessIdentity.mockImplementation(() => ({
    startedAtMs: Date.now() - 250,
    exeRealpath: OWN_EXE,
  }))
  identityMocks.probeProcessIdentity.mockReturnValue(null)
})

afterEach(() => {
  vi.restoreAllMocks()
  identityMocks.currentProcessIdentity.mockReset()
  identityMocks.probeProcessIdentity.mockReset()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('acquireKernelLock', () => {
  it('writes all five fields on a fresh lock without probing', () => {
    const { dbPath, lockPath } = makeSandbox()
    const before = Date.now()
    const release = acquireKernelLock(dbPath)
    const record = readLockJson(lockPath)

    expect(record).toEqual({
      pid: process.pid,
      nonce: expect.any(String),
      started_at: expect.any(Number),
      process_start_time: expect.any(Number),
      exe_realpath: OWN_EXE,
    })
    expect(String(record.nonce).length).toBeGreaterThan(0)
    expect(Math.abs(Number(record.started_at) - before)).toBeLessThanOrEqual(2000)
    expect(Math.abs(Number(record.process_start_time) - before)).toBeLessThanOrEqual(2000)
    expect(identityMocks.probeProcessIdentity).not.toHaveBeenCalled()
    release()
    expect(existsSync(lockPath)).toBe(false)
  })

  it('throws studio-kernel-locked and leaves the lock untouched when live identity matches', () => {
    const { dbPath, lockPath } = makeSandbox()
    const originalRaw = writeFullLock(lockPath)
    stubKill(() => 'alive')
    identityMocks.probeProcessIdentity.mockReturnValue({
      startedAtMs: OWNER_START_MS,
      exeRealpath: OWN_EXE,
    })

    expect(() => acquireKernelLock(dbPath)).toThrow(KERNEL_LOCKED_MARKER)
    expect(identityMocks.probeProcessIdentity).toHaveBeenCalledWith(OWNER_PID)
    expect(readFileSync(lockPath, 'utf8')).toBe(originalRaw)
  })

  it('treats +1500ms start-time drift as locked and +2500ms as PID reuse', () => {
    const within = makeSandbox()
    const withinRaw = writeFullLock(within.lockPath)
    stubKill(() => 'alive')
    identityMocks.probeProcessIdentity.mockReturnValue({
      startedAtMs: OWNER_START_MS + 1500,
      exeRealpath: OWN_EXE,
    })
    expect(() => acquireKernelLock(within.dbPath)).toThrow(KERNEL_LOCKED_MARKER)
    expect(readFileSync(within.lockPath, 'utf8')).toBe(withinRaw)

    const reused = makeSandbox()
    writeFullLock(reused.lockPath)
    identityMocks.probeProcessIdentity.mockReturnValue({
      startedAtMs: OWNER_START_MS + 2500,
      exeRealpath: OWN_EXE,
    })
    expectReclaimed(reused.dbPath, reused.lockPath)
  })

  it('reclaims a live-PID lock as PID reuse when the executable path mismatches', () => {
    const { dbPath, lockPath } = makeSandbox()
    writeFullLock(lockPath)
    stubKill(() => 'alive')
    identityMocks.probeProcessIdentity.mockReturnValue({
      startedAtMs: OWNER_START_MS,
      exeRealpath: '/other/bin/python',
    })
    expectReclaimed(dbPath, lockPath)
  })

  it('fails closed when the probe returns null and the PID stays alive', () => {
    const { dbPath, lockPath } = makeSandbox()
    const originalRaw = writeFullLock(lockPath)
    const killSpy = stubKill(() => 'alive')
    identityMocks.probeProcessIdentity.mockReturnValue(null)

    expect(() => acquireKernelLock(dbPath)).toThrow(KERNEL_LOCKED_MARKER)
    expect(killSpy).toHaveBeenCalledTimes(2)
    expect(readFileSync(lockPath, 'utf8')).toBe(originalRaw)
  })

  it('fails closed when the probe throws and the PID stays alive', () => {
    const { dbPath, lockPath } = makeSandbox()
    const originalRaw = writeFullLock(lockPath)
    stubKill(() => 'alive')
    identityMocks.probeProcessIdentity.mockImplementation(() => {
      throw new Error('probe failed')
    })

    expect(() => acquireKernelLock(dbPath)).toThrow(KERNEL_LOCKED_MARKER)
    expect(readFileSync(lockPath, 'utf8')).toBe(originalRaw)
  })

  it('reclaims the lock when the probe returns null but the PID died before the re-check', () => {
    const { dbPath, lockPath } = makeSandbox()
    writeFullLock(lockPath)
    let checks = 0
    stubKill(() => {
      checks += 1
      return checks === 1 ? 'alive' : 'dead'
    })
    identityMocks.probeProcessIdentity.mockReturnValue(null)

    expectReclaimed(dbPath, lockPath)
    expect(checks).toBe(2)
  })

  it('reclaims a new-format lock for a dead PID without probing', () => {
    const { dbPath, lockPath } = makeSandbox()
    writeFullLock(lockPath)
    stubKill(() => 'dead')

    expectReclaimed(dbPath, lockPath)
    expect(identityMocks.probeProcessIdentity).not.toHaveBeenCalled()
  })

  it('treats a legacy lock with an EPERM live PID as locked without probing', () => {
    const { dbPath, lockPath } = makeSandbox()
    const originalRaw = writeLock(lockPath, {
      pid: OWNER_PID,
      nonce: 'legacy-nonce',
      started_at: OWNER_START_MS,
    })
    stubKill(() => 'eperm')

    expect(() => acquireKernelLock(dbPath)).toThrow(KERNEL_LOCKED_MARKER)
    expect(identityMocks.probeProcessIdentity).not.toHaveBeenCalled()
    expect(readFileSync(lockPath, 'utf8')).toBe(originalRaw)
  })

  it('treats partial new-format locks with a live PID as locked without probing', () => {
    const partials: Record<string, unknown>[] = [
      { process_start_time: OWNER_START_MS },
      { exe_realpath: OWN_EXE },
      { process_start_time: OWNER_START_MS, exe_realpath: '' },
      { process_start_time: 'invalid', exe_realpath: OWN_EXE },
    ]
    stubKill(() => 'alive')
    for (const partial of partials) {
      const { dbPath, lockPath } = makeSandbox()
      const originalRaw = writeLock(lockPath, {
        pid: OWNER_PID,
        nonce: 'partial-nonce',
        started_at: OWNER_START_MS,
        ...partial,
      })
      expect(() => acquireKernelLock(dbPath)).toThrow(KERNEL_LOCKED_MARKER)
      expect(readFileSync(lockPath, 'utf8')).toBe(originalRaw)
    }
    expect(identityMocks.probeProcessIdentity).not.toHaveBeenCalled()
  })

  it('reclaims a legacy lock when its PID is dead without probing', () => {
    const { dbPath, lockPath } = makeSandbox()
    writeLock(lockPath, { pid: OWNER_PID, nonce: 'legacy-nonce', started_at: OWNER_START_MS })
    stubKill(() => 'dead')

    expectReclaimed(dbPath, lockPath)
    expect(identityMocks.probeProcessIdentity).not.toHaveBeenCalled()
  })

  it('leaves a fresh unparseable lock untouched and throws locked', () => {
    const { dbPath, lockPath } = makeSandbox()
    writeFileSync(lockPath, '{broken json', 'utf8')

    expect(() => acquireKernelLock(dbPath)).toThrow(KERNEL_LOCKED_MARKER)
    expect(readFileSync(lockPath, 'utf8')).toBe('{broken json')
  })

  it('reclaims an unparseable lock aged beyond 2 seconds', () => {
    const { dbPath, lockPath } = makeSandbox()
    writeFileSync(lockPath, '{broken json', 'utf8')
    const aged = new Date(Date.now() - 5000)
    utimesSync(lockPath, aged, aged)

    expectReclaimed(dbPath, lockPath)
  })

  it('releases only its own nonce, ignores double release, and no-ops for :memory:', () => {
    const first = makeSandbox()
    const releaseFirst = acquireKernelLock(first.dbPath)
    writeLock(first.lockPath, { pid: OWNER_PID, nonce: 'foreign-nonce', started_at: Date.now() })
    releaseFirst()
    expect(readLockJson(first.lockPath).nonce).toBe('foreign-nonce')

    const second = makeSandbox()
    const releaseSecond = acquireKernelLock(second.dbPath)
    releaseSecond()
    expect(existsSync(second.lockPath)).toBe(false)
    writeLock(second.lockPath, { pid: OWNER_PID, nonce: 'later-nonce', started_at: Date.now() })
    releaseSecond()
    expect(readLockJson(second.lockPath).nonce).toBe('later-nonce')

    identityMocks.currentProcessIdentity.mockClear()
    const releaseMemory = acquireKernelLock(':memory:')
    expect(() => releaseMemory()).not.toThrow()
    expect(identityMocks.currentProcessIdentity).not.toHaveBeenCalled()
  })
})

describe('process identity helpers and parsers', () => {
  it('normalizes Windows paths and compares identities case-insensitively on win32', () => {
    expect(normalizeExePath(' \\\\?\\C:\\Program Files\\Nodejs\\node.exe ', 'win32')).toBe(
      'c:\\program files\\nodejs\\node.exe'
    )
    expect(normalizeExePath('\\\\?\\UNC\\Server\\Share\\Node.exe', 'win32')).toBe(
      '\\\\server\\share\\node.exe'
    )
    expect(normalizeExePath('//?/C:/Node/Node.exe', 'win32')).toBe('c:\\node\\node.exe')
    expect(normalizeExePath('/usr/local/bin/Node', 'darwin')).toBe('/usr/local/bin/Node')

    const expected = { startedAtMs: 10_000, exeRealpath: 'C:\\Node\\node.exe' }
    const verbatimExe = '\\\\?\\c:\\node\\NODE.EXE'
    expect(
      isSameProcessIdentity(expected, { startedAtMs: 11_500, exeRealpath: verbatimExe }, 'win32')
    ).toBe(true)
    expect(
      isSameProcessIdentity(expected, { startedAtMs: 12_001, exeRealpath: verbatimExe }, 'win32')
    ).toBe(false)
    expect(
      isSameProcessIdentity(
        { startedAtMs: 10_000, exeRealpath: '\\\\server\\share\\node.exe' },
        { startedAtMs: 10_000, exeRealpath: '\\\\?\\UNC\\SERVER\\share\\NODE.EXE' },
        'win32'
      )
    ).toBe(true)
    expect(
      isSameProcessIdentity(
        { startedAtMs: 10_000, exeRealpath: '/opt/Node' },
        { startedAtMs: 10_000, exeRealpath: '/opt/node' },
        'darwin'
      )
    ).toBe(false)
  })

  it('parses ps lstart output in UTC and rejects invalid dates or formats', () => {
    expect(parsePsLstart('Sat Dec 19 18:41:01 2026\n')).toBe(1_797_705_661_000)
    expect(parsePsLstart('  Mon Nov  9 03:21:22 2026    \n')).toBe(1_794_194_482_000)
    for (const bad of ['Sat Foo 19 18:41:01 2026', 'Sat Feb 31 18:41:01 2026', '2026-12-19', '']) {
      expect(parsePsLstart(bad)).toBeNull()
    }
  })

  it('parses the first lsof txt name entry and ignores later dylibs', () => {
    const raw =
      'p1234\nftxt\nn/opt/homebrew/bin/node\nftxt\nn/usr/lib/dyld\nftxt\nn/usr/lib/libSystem.B.dylib\n'
    expect(parseLsofTxtPath(raw)).toBe('/opt/homebrew/bin/node')
    expect(parseLsofTxtPath('p1234\nftxt\nn\nftxt\nn/usr/lib/dyld\n')).toBeNull()
    expect(parseLsofTxtPath('p1234\nftxt\n')).toBeNull()
    expect(parseLsofTxtPath('')).toBeNull()
  })

  it('parses Windows <ms>|<path> identity lines and fails closed on garbage', () => {
    expect(parseWindowsIdentity('1760000000123|C:\\Program Files\\nodejs\\node.exe\r\n')).toEqual({
      startedAtMs: 1_760_000_000_123,
      exePath: 'C:\\Program Files\\nodejs\\node.exe',
    })
    const emptyPath = { startedAtMs: 1_760_000_000_123, exePath: null }
    expect(parseWindowsIdentity('\r\n1760000000123|\r\n')).toEqual(emptyPath)
    for (const bad of ['not-a-number|C:\\node.exe', '1760000000123|C:\\bad|path', 'garbage', '']) {
      expect(parseWindowsIdentity(bad)).toBeNull()
    }
  })

  it('rejects invalid PIDs and unsupported platforms without spawning', async () => {
    const real = await importRealIdentity()
    for (const badPid of [0, -1, 1.5, 0x1_0000_0000]) {
      expect(real.probeProcessIdentity(badPid)).toBeNull()
    }
    expect(real.probeProcessIdentity(process.pid, 'freebsd')).toBeNull()
  })

  it.skipIf(process.platform === 'win32')(
    'probes the live current process identity within tolerance on POSIX',
    async () => {
      const real = await importRealIdentity()
      const probed = real.probeProcessIdentity(process.pid)
      expect(probed).not.toBeNull()
      if (!probed) throw new Error('expected live probeProcessIdentity to succeed')

      expect(
        Math.abs(probed.startedAtMs - real.currentProcessIdentity().startedAtMs)
      ).toBeLessThanOrEqual(2000)
      expect(real.normalizeExePath(probed.exeRealpath)).toBe(
        real.normalizeExePath(realpathSync(process.execPath))
      )
    }
  )
})
