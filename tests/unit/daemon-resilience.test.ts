import { type ChildProcess, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  acquireKernelLock,
  KERNEL_LOCKED_MARKER,
  kernelLockPath,
} from '../../src/kernel/kernel-lock.ts'
import {
  DaemonBusyError,
  daemonRegistrationPath,
  discoverRunningDaemon,
  isPidAlive,
  readDaemonRegistration,
} from '../../src/main/daemon-discovery.ts'
import { KernelClient } from '../../src/main/kernel-client.ts'
import { KERNEL_PROTOCOL_VERSION, type KernelDaemonRegistration } from '../../src/shared/daemon.ts'

vi.mock('electron', () => ({
  app: { getVersion: () => '0.6.3-test' },
}))

const kernelEntry = resolve(import.meta.dirname, '../../src/kernel/index.ts')
const tempDirs: string[] = []
const children: ChildProcess[] = []
const servers: Server[] = []
const clients: KernelClient[] = []

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

const waitFor = async (predicate: () => boolean, timeoutMs = 8000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(40)
  }
  throw new Error('Timed out waiting for condition')
}

const waitForExit = (child: ChildProcess): Promise<number | null> =>
  child.exitCode !== null
    ? Promise.resolve(child.exitCode)
    : new Promise((r) => child.once('exit', (code) => r(code)))

const makeSandbox = () => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-resilience-'))
  tempDirs.push(dir)
  const home = join(dir, 'home')
  mkdirSync(home, { recursive: true })
  return { dir, home, dbPath: join(home, 'studio.db') }
}

const spawnSleeper = () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  })
  children.push(child)
  return child
}

const writeRegistration = (dbPath: string, pid: number, port: number, token: string) => {
  const reg: KernelDaemonRegistration = {
    pid,
    url: `http://127.0.0.1:${port}`,
    token,
    protocol_version: KERNEL_PROTOCOL_VERSION,
    app_version: '0.6.3-test',
    db_path: resolve(dbPath),
    started_at: Date.now(),
    heartbeat_at: Date.now(),
  }
  writeFileSync(daemonRegistrationPath(dbPath), JSON.stringify(reg), { mode: 0o600 })
  return reg
}

const startStubDaemonHttp = async (
  pid: number,
  mode: 'hang' | 'slow',
  token: string
): Promise<{ server: Server; port: number }> => {
  let healthRequests = 0
  const server = createServer((req, res) => {
    if (req.url === '/healthz') {
      healthRequests += 1
      if (mode === 'hang') return
      const answer = () => {
        res.setHeader('content-type', 'application/json')
        res.end(
          JSON.stringify({
            ok: true,
            pid,
            protocol_version: KERNEL_PROTOCOL_VERSION,
            app_version: '0.6.3-test',
            attached: false,
          })
        )
      }
      // Simulate a daemon still booting on the first probe (>1500ms), healthy thereafter.
      if (healthRequests === 1) setTimeout(answer, 2200)
      else answer()
      return
    }
    if (req.url?.startsWith('/rpc/') && req.headers.authorization === `Bearer ${token}`) {
      res.setHeader('content-type', 'application/json')
      const method = req.url.slice('/rpc/'.length)
      const data =
        method === 'daemon.detach'
          ? { ok: true }
          : {
              running: true,
              attached: true,
              pid,
              app_version: '0.6.3-test',
              protocol_version: KERNEL_PROTOCOL_VERSION,
              started_at: Date.now(),
              active_agents: 0,
            }
      res.end(JSON.stringify({ ok: true, data }))
      return
    }
    res.statusCode = 401
    res.end('{}')
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { server, port: (server.address() as AddressInfo).port }
}

const trapUnexpectedSpawn = (dir: string) => {
  const marker = join(dir, 'unexpected-spawn.marker')
  const entry = join(dir, 'trap-kernel-entry.mjs')
  writeFileSync(
    entry,
    `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(marker)}, 'spawned')\nprocess.exit(1)\n`
  )
  process.env.AGENT_STUDIO_KERNEL_ENTRY = entry
  return marker
}

afterEach(async () => {
  delete process.env.AGENT_STUDIO_KERNEL_ENTRY
  for (const client of clients.splice(0)) {
    await client.detach().catch(() => undefined)
  }
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    await new Promise<void>((r) => server.close(() => r()))
  }
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await waitForExit(child).catch(() => undefined)
    }
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('B1 main-process daemon resilience (no Electron GUI)', () => {
  it('S5a-main: hanging /healthz with a live registered PID never deletes registration and fails busy instead of returning null', async () => {
    const { dbPath } = makeSandbox()
    const sleeper = spawnSleeper()
    const { port } = await startStubDaemonHttp(sleeper.pid!, 'hang', 'unit-token')
    writeRegistration(dbPath, sleeper.pid!, port, 'unit-token')

    await expect(discoverRunningDaemon(dbPath)).rejects.toBeInstanceOf(DaemonBusyError)
    expect(existsSync(daemonRegistrationPath(dbPath))).toBe(true)
    expect(readDaemonRegistration(daemonRegistrationPath(dbPath))?.pid).toBe(sleeper.pid)
    expect(isPidAlive(sleeper.pid!)).toBe(true)
  }, 20000)

  it('S5a-main + B1-boot-no-deadlock: KernelClient.boot() attaches to a slow (>1500ms) resident daemon without spawning a second daemon', async () => {
    const { dir, dbPath } = makeSandbox()
    const spawnMarker = trapUnexpectedSpawn(dir)
    const sleeper = spawnSleeper()
    const token = randomBytes(16).toString('hex')
    const { port } = await startStubDaemonHttp(sleeper.pid!, 'slow', token)
    writeRegistration(dbPath, sleeper.pid!, port, token)

    const client = new KernelClient(dbPath, () => undefined)
    clients.push(client)
    await expect(client.start()).resolves.toBeUndefined()
    const status = await client.call<{ attached: boolean; pid: number }>('daemon.status')
    expect(status.attached).toBe(true)
    expect(status.pid).toBe(sleeper.pid)
    expect(existsSync(spawnMarker)).toBe(false)
    expect(existsSync(daemonRegistrationPath(dbPath))).toBe(true)
    expect(isPidAlive(sleeper.pid!)).toBe(true)
  }, 20000)

  it('B1-boot-no-deadlock: KernelClient.start() resolves daemon.attach against a real resident kernel daemon', async () => {
    const { home, dbPath } = makeSandbox()
    const token = randomBytes(24).toString('hex')
    const daemon = spawn(
      process.execPath,
      ['--experimental-transform-types', kernelEntry, '--daemon'],
      {
        env: {
          ...process.env,
          AGENT_STUDIO_HOME: home,
          AGENT_STUDIO_DB: dbPath,
          AGENT_STUDIO_MASTER_TOKEN: token,
          AGENT_STUDIO_NO_RESTORE: '1',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      }
    )
    children.push(daemon)
    await waitFor(() => existsSync(daemonRegistrationPath(dbPath)))

    const client = new KernelClient(dbPath, () => undefined)
    clients.push(client)
    await client.start()
    const status = await client.call<{ attached: boolean; pid: number }>('daemon.status')
    expect(status.attached).toBe(true)
    expect(status.pid).toBe(daemon.pid)
    await client.detach()

    const reg = readDaemonRegistration(daemonRegistrationPath(dbPath))!
    await fetch(`${reg.url}/rpc/daemon.stopAllAgents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: '{}',
    })
    expect(await waitForExit(daemon)).toBe(0)
  }, 20000)
})

describe('kernel.lock single-writer guard', () => {
  it('refuses a second live locker, reclaims dead-PID locks, and never removes a foreign owner on release', async () => {
    const { dbPath } = makeSandbox()
    const lockPath = kernelLockPath(dbPath)
    const releaseA = acquireKernelLock(dbPath)
    expect(existsSync(lockPath)).toBe(true)
    expect(() => acquireKernelLock(dbPath)).toThrow(KERNEL_LOCKED_MARKER)

    // Simulate another kernel having taken over the lock: releaseA must not delete its lock.
    const sleeper = spawnSleeper()
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: sleeper.pid, nonce: 'foreign-nonce', started_at: Date.now() })
    )
    releaseA()
    expect(JSON.parse(readFileSync(lockPath, 'utf8')).nonce).toBe('foreign-nonce')
    expect(() => acquireKernelLock(dbPath)).toThrow(KERNEL_LOCKED_MARKER)

    const exited = spawn(process.execPath, ['-e', 'process.exit(0)'])
    children.push(exited)
    await waitForExit(exited)
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: exited.pid, nonce: 'dead-nonce', started_at: Date.now() - 60_000 })
    )
    const releaseB = acquireKernelLock(dbPath)
    releaseB()
    expect(existsSync(lockPath)).toBe(false)
  })
})
