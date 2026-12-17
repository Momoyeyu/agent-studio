import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  cleanupLegacyKernelDaemon,
  isPidAlive,
  legacyDaemonRegistrationPath,
  readLegacyDaemonRegistration,
} from '../../src/main/legacy-kernel-cleanup.ts'

const tempDirs: string[] = []
const children: ChildProcess[] = []

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const makeSandbox = (): { dir: string; dbPath: string; regPath: string } => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-legacy-cleanup-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'home'), { recursive: true })
  const dbPath = join(dir, 'home', 'studio.db')
  return { dir, dbPath, regPath: legacyDaemonRegistrationPath(dbPath) }
}

const writeRegistration = (regPath: string, fields: Record<string, unknown>): void => {
  writeFileSync(regPath, JSON.stringify(fields), 'utf8')
}

const readPort = (child: ChildProcess): Promise<number> =>
  new Promise((resolvePort, rejectPort) => {
    let buf = ''
    const timer = setTimeout(() => rejectPort(new Error('stub server did not print port')), 5000)
    child.stdout?.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      const idx = buf.indexOf('\n')
      if (idx === -1) return
      clearTimeout(timer)
      resolvePort(Number(buf.slice(0, idx).trim()))
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      rejectPort(new Error(`stub exited early (${code}): ${buf}`))
    })
  })

const STUB_SERVER_SCRIPT = [
  "const http = require('node:http')",
  'const mode = process.argv[1]',
  'const token = process.argv[2]',
  'const s = http.createServer((req, res) => {',
  '  res.setHeader("content-type", "application/json")',
  '  if (mode === "graceful" && req.url === "/rpc/shutdown" && req.headers.authorization === "Bearer " + token) {',
  '    res.end(JSON.stringify({ ok: true, data: { ok: true } }))',
  '    setTimeout(() => process.exit(0), 20)',
  '    return',
  '  }',
  '  res.statusCode = 404',
  '  res.end("{}")',
  '})',
  "s.listen(0, '127.0.0.1', () => process.stdout.write(String(s.address().port) + '\\n'))",
].join('\n')

const spawnStubDaemon = async (
  mode: 'graceful' | 'stubborn',
  token: string
): Promise<{ child: ChildProcess; url: string }> => {
  const child = spawn(process.execPath, ['-e', STUB_SERVER_SCRIPT, mode, token, '--daemon'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  children.push(child)
  const port = await readPort(child)
  return { child, url: `http://127.0.0.1:${port}` }
}

describe('legacy kernel daemon registration parsing', () => {
  it('rejects missing, malformed, non-loopback or incomplete registrations', () => {
    const { regPath } = makeSandbox()
    expect(readLegacyDaemonRegistration(regPath)).toBeNull()

    writeFileSync(regPath, '{broken', 'utf8')
    expect(readLegacyDaemonRegistration(regPath)).toBeNull()

    writeRegistration(regPath, {
      pid: -1,
      url: 'http://127.0.0.1:12345',
      token: 'tok',
      db_path: '/tmp/a.db',
    })
    expect(readLegacyDaemonRegistration(regPath)).toBeNull()

    writeRegistration(regPath, {
      pid: 1234,
      url: 'http://10.0.0.2:12345',
      token: 'tok',
      db_path: '/tmp/a.db',
    })
    expect(readLegacyDaemonRegistration(regPath)).toBeNull()

    writeRegistration(regPath, {
      pid: 1234,
      url: 'http://127.0.0.1:12345',
      token: '',
      db_path: '/tmp/a.db',
    })
    expect(readLegacyDaemonRegistration(regPath)).toBeNull()

    const valid = { pid: 1234, url: 'http://127.0.0.1:12345', token: 'tok', db_path: '/tmp/a.db' }
    writeRegistration(regPath, valid)
    expect(readLegacyDaemonRegistration(regPath)).toEqual(valid)
  })
})

describe('cleanupLegacyKernelDaemon', () => {
  it('never touches another DBs registration or signals its live process', async () => {
    const { dir, dbPath, regPath } = makeSandbox()
    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    })
    children.push(sleeper)
    writeRegistration(regPath, {
      pid: sleeper.pid,
      url: 'http://127.0.0.1:1',
      token: 'tok',
      db_path: resolve(join(dir, 'other-project', 'studio.db')),
    })

    await cleanupLegacyKernelDaemon(dbPath)

    expect(existsSync(regPath)).toBe(true)
    expect(isPidAlive(sleeper.pid ?? 0)).toBe(true)
  })

  it('removes stale registration files whose recorded pid is already dead', async () => {
    const { dbPath, regPath } = makeSandbox()
    const exited = await new Promise<number>((resolvePid) => {
      const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
      child.once('exit', () => resolvePid(child.pid ?? 0))
    })
    expect(isPidAlive(exited)).toBe(false)
    writeRegistration(regPath, {
      pid: exited,
      url: 'http://127.0.0.1:59999',
      token: 'tok',
      db_path: resolve(dbPath),
    })

    await cleanupLegacyKernelDaemon(dbPath)

    expect(existsSync(regPath)).toBe(false)
  })

  it('gracefully stops a resident legacy daemon via shutdown RPC and deletes its registration', async () => {
    const { dbPath, regPath } = makeSandbox()
    const { child, url } = await spawnStubDaemon('graceful', 'legacy-token')
    writeRegistration(regPath, {
      pid: child.pid,
      url,
      token: 'legacy-token',
      db_path: resolve(dbPath),
    })

    await cleanupLegacyKernelDaemon(dbPath, { rpcTimeoutMs: 3000, exitTimeoutMs: 5000 })

    expect(isPidAlive(child.pid ?? 0)).toBe(false)
    expect(existsSync(regPath)).toBe(false)
  })

  it('escalates to SIGTERM for unresponsive kernel daemons instead of hanging', async () => {
    const { dbPath, regPath } = makeSandbox()
    const { child, url } = await spawnStubDaemon('stubborn', 'legacy-token')
    writeRegistration(regPath, {
      pid: child.pid,
      url,
      token: 'wrong-token-on-stub',
      db_path: resolve(dbPath),
    })
    const exitPromise = new Promise<NodeJS.Signals | null>((r) =>
      child.once('exit', (_c, s) => r(s))
    )

    await cleanupLegacyKernelDaemon(dbPath, { rpcTimeoutMs: 500, exitTimeoutMs: 300 })

    expect(await exitPromise).toBe('SIGTERM')
    expect(isPidAlive(child.pid ?? 0)).toBe(false)
    expect(existsSync(regPath)).toBe(false)
  })
})
