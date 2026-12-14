import { type ChildProcess, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { bootstrapKernel } from '../../src/kernel/index.ts'
import {
  daemonRegistrationPath,
  discoverRunningDaemon,
  isPidAlive,
  readDaemonRegistration,
} from '../../src/main/daemon-discovery.ts'
import { KERNEL_PROTOCOL_VERSION, type KernelDaemonRegistration } from '../../src/shared/daemon.ts'

const kernelEntry = resolve(import.meta.dirname, '../../src/kernel/index.ts')
const tempDirs: string[] = []
const children: ChildProcess[] = []

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

const waitFor = async (predicate: () => boolean | Promise<boolean>, timeoutMs = 8000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(40)
  }
  throw new Error('Timed out waiting for condition')
}

const makeSandbox = () => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-daemon-test-'))
  tempDirs.push(dir)
  return {
    home: join(dir, 'home'),
    dbPath: join(dir, 'home', 'studio.db'),
  }
}

const spawnKernelDaemon = (home: string, dbPath: string, token: string) => {
  const child = spawn(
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
  children.push(child)
  return child
}

const waitForExit = (child: ChildProcess): Promise<number | null> =>
  child.exitCode !== null
    ? Promise.resolve(child.exitCode)
    : new Promise((r) => child.once('exit', (code) => r(code)))

const rpc = async (url: string, method: string, token?: string) => {
  const res = await fetch(`${url}/rpc/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: '{}',
  })
  return { status: res.status, body: (await res.json()) as { ok: boolean; data?: unknown } }
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await waitForExit(child).catch(() => undefined)
    }
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('daemon discovery & resident kernel lifecycle', () => {
  it('returns null for missing or corrupt registration and removes corrupt files', async () => {
    const { dbPath } = makeSandbox()
    const filePath = daemonRegistrationPath(dbPath)
    expect(await discoverRunningDaemon(dbPath)).toBeNull()

    mkdirSync(join(dbPath, '..'), { recursive: true })
    writeFileSync(filePath, '{not-json')
    expect(readDaemonRegistration(filePath)).toBeNull()
    expect(await discoverRunningDaemon(dbPath)).toBeNull()
    expect(existsSync(filePath)).toBe(false)
  })

  it('cleans up registrations whose process has exited and ignores other databases', async () => {
    const { dbPath } = makeSandbox()
    const exited = spawn(process.execPath, ['-e', 'process.exit(0)'])
    children.push(exited)
    await waitForExit(exited)
    const deadPid = exited.pid!
    expect(isPidAlive(deadPid)).toBe(false)

    const filePath = daemonRegistrationPath(dbPath)
    mkdirSync(join(dbPath, '..'), { recursive: true })
    const reg: KernelDaemonRegistration = {
      pid: deadPid,
      url: 'http://127.0.0.1:1',
      token: 'dead-token',
      protocol_version: KERNEL_PROTOCOL_VERSION,
      app_version: '0.6.3',
      db_path: resolve(dbPath),
      started_at: Date.now(),
      heartbeat_at: Date.now(),
    }
    writeFileSync(filePath, JSON.stringify(reg))
    expect(await discoverRunningDaemon(dbPath)).toBeNull()
    expect(existsSync(filePath)).toBe(false)

    writeFileSync(
      filePath,
      JSON.stringify({ ...reg, pid: process.pid, db_path: '/other/studio.db' })
    )
    expect(await discoverRunningDaemon(dbPath)).toBeNull()
    expect(existsSync(filePath)).toBe(true)
  })

  it('does not write a registration file for non-daemon bootstrapKernel', async () => {
    const { home, dbPath } = makeSandbox()
    const prevHome = process.env.AGENT_STUDIO_HOME
    process.env.AGENT_STUDIO_HOME = home
    const kernel = await bootstrapKernel({ dbPath, autoRestore: false })
    try {
      expect(existsSync(daemonRegistrationPath(dbPath))).toBe(false)
      const snapshot = kernel.service.snapshot()
      expect(snapshot.daemon?.running).toBe(true)
      expect(snapshot.daemon?.protocol_version).toBe(KERNEL_PROTOCOL_VERSION)
      const health = await fetch(`${kernel.server.url}/healthz`).then((r) => r.json())
      expect(health.ok).toBe(true)
      expect(health.attached).toBe(false)
    } finally {
      await kernel.shutdown()
      if (prevHome === undefined) delete process.env.AGENT_STUDIO_HOME
      else process.env.AGENT_STUDIO_HOME = prevHome
    }
  })

  it('registers, survives stdin EOF after detach, and self-exits on unattached stopAllAgents', async () => {
    const { home, dbPath } = makeSandbox()
    const token = randomBytes(24).toString('hex')
    const child = spawnKernelDaemon(home, dbPath, token)
    let readyStdout = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      readyStdout += chunk.toString('utf8')
    })
    const filePath = daemonRegistrationPath(dbPath)
    await waitFor(() => existsSync(filePath) && readyStdout.includes('studio-kernel-ready'))

    expect(readyStdout).not.toContain(token)
    if (process.platform !== 'win32') {
      expect(statSync(filePath).mode & 0o777).toBe(0o600)
    }
    const reg = readDaemonRegistration(filePath)!
    expect(reg.pid).toBe(child.pid)
    expect(reg.token).toBe(token)
    expect(await discoverRunningDaemon(dbPath)).toMatchObject({ pid: child.pid, url: reg.url })

    expect((await rpc(reg.url, 'daemon.status')).status).toBe(401)
    const attached = await rpc(reg.url, 'daemon.attach', token)
    expect(attached.status).toBe(200)
    expect((attached.body.data as { attached: boolean }).attached).toBe(true)

    const detached = await rpc(reg.url, 'daemon.detach', token)
    expect(detached.body.data).toEqual({ ok: true })
    child.stdin?.end()
    await sleep(250)
    expect(child.exitCode).toBeNull()
    expect(isPidAlive(child.pid!)).toBe(true)
    const health = await fetch(`${reg.url}/healthz`).then((r) => r.json())
    expect(health.attached).toBe(false)
    expect(existsSync(join(home, 'kernel-daemon.log'))).toBe(true)

    const stopped = await rpc(reg.url, 'daemon.stopAllAgents', token)
    expect(stopped.body.data).toEqual({ stopped: 0 })
    const code = await waitForExit(child)
    expect(code).toBe(0)
    expect(existsSync(filePath)).toBe(false)
  }, 20000)

  it('gracefully stops an old-protocol daemon via RPC before falling back to cold start', async () => {
    const { dbPath } = makeSandbox()
    const token = randomBytes(16).toString('hex')
    const stub = spawn(
      process.execPath,
      [
        '-e',
        `const http=require('node:http');const s=http.createServer((req,res)=>{res.setHeader('content-type','application/json');if(req.url==='/healthz'){res.end(JSON.stringify({ok:true,pid:process.pid,protocol_version:0,app_version:'0.6.2',attached:false}));return}if(req.url==='/rpc/shutdown'&&req.headers.authorization==='Bearer '+process.env.STUB_TOKEN){res.end(JSON.stringify({ok:true,data:{ok:true}}));setTimeout(()=>process.exit(0),20);return}res.statusCode=401;res.end('{}')});s.listen(0,'127.0.0.1',()=>console.log(s.address().port))`,
      ],
      { env: { ...process.env, STUB_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'] }
    )
    children.push(stub)
    const port = await new Promise<string>((r) => {
      stub.stdout!.once('data', (chunk: Buffer) => r(chunk.toString('utf8').trim()))
    })
    const filePath = daemonRegistrationPath(dbPath)
    mkdirSync(join(dbPath, '..'), { recursive: true })
    writeFileSync(
      filePath,
      JSON.stringify({
        pid: stub.pid,
        url: `http://127.0.0.1:${port}`,
        token,
        protocol_version: 0,
        app_version: '0.6.2',
        db_path: resolve(dbPath),
        started_at: Date.now(),
        heartbeat_at: Date.now(),
      })
    )

    expect(await discoverRunningDaemon(dbPath)).toBeNull()
    expect(await waitForExit(stub)).toBe(0)
    expect(existsSync(filePath)).toBe(false)
  }, 15000)
})
