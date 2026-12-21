import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { IPty } from '@lydell/node-pty'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { CliAvailability } from '../../src/kernel/cli-availability.ts'
import {
  CLI_INSTALL_INVALID_ACTION_CODE,
  CLI_INSTALL_UNSUPPORTED_CODE,
} from '../../src/kernel/cli-installer.ts'
import { bootstrapKernel } from '../../src/kernel/index.ts'
import * as kernelPaths from '../../src/kernel/paths.ts'
import { PtyProcessSupervisor } from '../../src/kernel/pty-process.ts'
import type {
  AgentNode,
  CliInstallJob,
  CommandPreset,
  StudioEvent,
  Task,
} from '../../src/shared/types.ts'

const dirs: string[] = []
const kernels: Array<Awaited<ReturnType<typeof bootstrapKernel>>> = []
const sockets: WebSocket[] = []

const makeDir = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

const writeFakeCli = (dir: string, base: string) => {
  const file = join(dir, process.platform === 'win32' ? `${base}.cmd` : base)
  writeFileSync(file, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n')
  if (process.platform !== 'win32') chmodSync(file, 0o755)
  return file
}

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly kill = vi.fn(() => true)
  constructor(readonly pid: number) {
    super()
  }
  close(code: number) {
    this.stdout.end()
    this.stderr.end()
    this.emit('close', code, null)
  }
}

const stubPtySpawn = () =>
  vi.spyOn(PtyProcessSupervisor.prototype, 'spawn').mockImplementation(async () => {
    let exitCb: ((event: { exitCode: number }) => void) | null = null
    return {
      pid: process.pid,
      cols: 100,
      rows: 30,
      resize: vi.fn(),
      write: vi.fn(),
      kill: vi.fn(() => exitCb?.({ exitCode: 0 })),
      onData: vi.fn(() => ({ dispose: () => {} })),
      onExit: vi.fn((cb: (event: { exitCode: number }) => void) => {
        exitCb = cb
        return { dispose: () => {} }
      }),
    } as unknown as IPty
  })

const openWs = async (url: string, token: string) => {
  const events: StudioEvent[] = []
  const ws = new WebSocket(`${url.replace(/^http/, 'ws')}/ws?token=${encodeURIComponent(token)}`)
  sockets.push(ws)
  ws.on('message', (raw) => events.push(JSON.parse(String(raw)) as StudioEvent))
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  })
  return events
}

const startKernel = async (useDefaultAvailability = false) => {
  const home = makeDir('studio-oneclick-home-')
  const initialBin = makeDir('studio-oneclick-bin1-')
  const refreshedBin = makeDir('studio-oneclick-bin2-')
  const projectRoot = makeDir('studio-oneclick-proj-')
  vi.stubEnv('AGENT_STUDIO_HOME', home)
  vi.stubEnv('AGENT_STUDIO_SKILL_HOME', join(home, 'skills'))
  // Models `discoverUserPath`: a forced discovery refreshes the cached login PATH for later reads.
  let currentPath = initialBin
  const getUserPath = vi.fn(async (opts?: { force?: boolean }) => {
    if (opts?.force) currentPath = refreshedBin
    return currentPath
  })
  if (useDefaultAvailability) {
    vi.spyOn(kernelPaths, 'discoverUserPath').mockImplementation(getUserPath)
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
    vi.stubEnv('PATH', initialBin)
    vi.stubEnv('PATHEXT', '.COM;.EXE;.BAT;.CMD')
  }
  const cliAvailability = useDefaultAvailability
    ? undefined
    : new CliAvailability({
        getUserPath,
        env: () => ({ PATH: '', PATHEXT: '.COM;.EXE;.BAT;.CMD' }),
      })
  const children: FakeChild[] = []
  const killPosixGroup = vi.fn()
  const spawn = vi.fn(() => {
    const child = new FakeChild(7000 + children.length)
    children.push(child)
    return child as unknown as ChildProcess
  })
  const kernel = await bootstrapKernel({
    dbPath: join(home, 'studio.db'),
    masterToken: 'oneclick-master-token',
    autoRestore: false,
    cliAvailability,
    cliInstallerDeps: {
      spawn,
      killGraceMs: 50,
      killPosixGroup,
      killWindowsTree: vi.fn(async () => undefined),
    },
  })
  kernels.push(kernel)
  const installer = kernel.service.cliInstaller
  if (!installer) throw new Error('Kernel fixture did not inject the CLI installer')
  const rpcRaw = async (method: string, body: Record<string, unknown> = {}, token?: string) => {
    const res = await fetch(`${kernel.server.url}/rpc/${method}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token ?? kernel.masterToken}`,
      },
      body: JSON.stringify(body),
    })
    return { status: res.status, body: (await res.json()) as Record<string, unknown> }
  }
  const createNodeToken = async () => {
    stubPtySpawn()
    kernel.service.upsertPreset({
      id: 'ok-cli',
      display_name: 'OK CLI',
      command: process.execPath,
      args: [],
    })
    const project = kernel.service.createProject({ name: 'p', root_dir: projectRoot })
    const { root } = await kernel.service.createTask({
      project_id: project.id,
      name: 't',
      preset_id: 'ok-cli',
    })
    return kernel.db.getNodeAuthToken(root.id) ?? ''
  }
  return {
    kernel,
    installer,
    projectRoot,
    refreshedBin,
    getUserPath,
    children,
    spawn,
    killPosixGroup,
    rpcRaw,
    createNodeToken,
  }
}

afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.close()
  for (const kernel of kernels.splice(0)) await kernel.shutdown()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

it('sends input rejection notices to the desktop only', async () => {
  const { kernel, createNodeToken } = await startKernel()
  const nodeToken = await createNodeToken()
  const desktop = await openWs(kernel.server.url, kernel.masterToken)
  const agent = await openWs(kernel.server.url, nodeToken)
  const node = kernel.db.getNodeByAuthToken(nodeToken)!
  const notice = { type: 'input_rejected', node_id: node.id, message: '未发送本次输入' } as const
  kernel.server.broadcast(notice)
  kernel.server.broadcast({ type: 'presets', presets: [] })
  await vi.waitFor(() => {
    expect(desktop).toContainEqual(notice)
    expect(agent.some((event) => event.type === 'presets')).toBe(true)
  })
  expect(agent.some((event) => event.type === 'input_rejected')).toBe(false)
})

describe('preset.install & preset.installStatus over real kernel RPC/WS', () => {
  it('runs install in background, broadcasts cli_install (master only), refreshes presets, and syncs runtime', async () => {
    const { kernel, refreshedBin, getUserPath, children, rpcRaw, createNodeToken } =
      await startKernel()
    const nodeToken = await createNodeToken()
    const masterEvents = await openWs(kernel.server.url, kernel.masterToken)
    const nodeEvents = await openWs(kernel.server.url, nodeToken)

    const res = await rpcRaw('preset.install', { id: 'claude' })
    expect(res.status).toBe(200)
    const job = res.body.data as CliInstallJob
    expect(job).toMatchObject({
      preset_id: 'claude',
      action: 'install',
      status: 'running',
      command:
        process.platform === 'win32'
          ? 'irm https://claude.ai/install.ps1 | iex'
          : 'curl -fsSL https://claude.ai/install.sh | bash',
    })

    // Idempotent while running.
    const dup = await rpcRaw('preset.install', { id: 'claude', action: 'update' })
    expect((dup.body.data as CliInstallJob).started_at).toBe(job.started_at)
    expect((dup.body.data as CliInstallJob).action).toBe('install')
    expect(children).toHaveLength(1)

    const statusRunning = (await rpcRaw('preset.installStatus')).body.data as CliInstallJob[]
    expect(statusRunning).toMatchObject([{ preset_id: 'claude', status: 'running' }])

    // Simulate the installer writing the binary into a dir only visible after forced PATH refresh.
    const shim = join(kernel.binDir, process.platform === 'win32' ? 'studio.cmd' : 'studio')
    rmSync(shim, { force: true })
    expect(existsSync(shim)).toBe(false)
    writeFakeCli(refreshedBin, 'claude')
    children[0]?.stdout.write('Installing Claude Code...\n')
    children[0]?.close(0)

    await vi.waitFor(() => {
      const installEvents = masterEvents.filter((e) => e.type === 'cli_install')
      expect(installEvents.map((e) => e.job.status)).toEqual(['running', 'succeeded'])
    })
    expect(getUserPath).toHaveBeenCalledWith({ force: true })
    expect(existsSync(shim)).toBe(true)
    await vi.waitFor(() => {
      const presetsEvents = masterEvents.filter((e) => e.type === 'presets')
      const last = presetsEvents.at(-1)
      expect(last?.presets.find((p) => p.id === 'claude')?.installed).toBe(true)
    })
    // Non-master WS clients still get `presets`, but never `cli_install`.
    expect(nodeEvents.some((e) => e.type === 'presets')).toBe(true)
    expect(nodeEvents.some((e) => e.type === 'cli_install')).toBe(false)

    const statusDone = (await rpcRaw('preset.installStatus')).body.data as CliInstallJob[]
    expect(statusDone).toMatchObject([
      { preset_id: 'claude', status: 'succeeded', output: 'Installing Claude Code...' },
    ])

    // Default action flips to `update` now that `claude` is installed.
    const upd = await rpcRaw('preset.install', { id: 'claude' })
    expect(upd.body.data).toMatchObject({ action: 'update', command: 'claude update' })
    children[1]?.close(0)
    await vi.waitFor(() =>
      expect(masterEvents.filter((e) => e.type === 'cli_install').map((e) => e.job.status)).toEqual(
        ['running', 'succeeded', 'running', 'succeeded']
      )
    )
  })

  it('fails with a clear error when the script exits 0 but the CLI is still not on PATH', async () => {
    const { kernel, children, rpcRaw } = await startKernel()
    const masterEvents = await openWs(kernel.server.url, kernel.masterToken)
    await rpcRaw('preset.install', { id: 'codex' })
    children[0]?.close(0)
    await vi.waitFor(() => {
      const last = masterEvents.filter((e) => e.type === 'cli_install').at(-1)
      expect(last?.job.status).toBe('failed')
      expect(last?.job.error).toMatch(/"codex".*not detected on PATH/i)
    })
    const list = (await rpcRaw('preset.list')).body.data as CommandPreset[]
    expect(list.find((p) => p.id === 'codex')?.installed).toBe(false)
    const status = (await rpcRaw('preset.installStatus')).body.data as CliInstallJob[]
    expect(status).toMatchObject([{ preset_id: 'codex', status: 'failed' }])
  })

  it('rejects non-built-in ids and invalid actions with HTTP 400 (never 401)', async () => {
    const { kernel, spawn, rpcRaw } = await startKernel()
    kernel.service.upsertPreset({
      id: 'team-claude',
      base_preset_id: 'claude',
      display_name: 'Team Claude',
      command: process.execPath,
      args: [],
    })
    for (const id of ['team-claude', 'unknown-cli', 'toString', '']) {
      const res = await rpcRaw('preset.install', { id })
      expect(res.status, id).toBe(400)
      expect(res.body).toMatchObject({ ok: false, code: CLI_INSTALL_UNSUPPORTED_CODE })
    }
    // Even an action string containing auth keywords stays 400 because a structured code is set.
    const badAction = await rpcRaw('preset.install', {
      id: 'claude',
      action: 'grant-permissions-token',
    })
    expect(badAction.status).toBe(400)
    expect(badAction.body).toMatchObject({ ok: false, code: CLI_INSTALL_INVALID_ACTION_CODE })
    expect(spawn).not.toHaveBeenCalled()
  })

  it('rejects PTY agent (node) tokens on both routes with 401', async () => {
    const { rpcRaw, createNodeToken, spawn } = await startKernel()
    const nodeToken = await createNodeToken()
    expect(nodeToken).not.toBe('')
    const install = await rpcRaw('preset.install', { id: 'claude' }, nodeToken)
    expect(install.status).toBe(401)
    const status = await rpcRaw('preset.installStatus', {}, nodeToken)
    expect(status.status).toBe(401)
    expect(spawn).not.toHaveBeenCalled()
  })

  it('kills the installer process group on kernel shutdown', async () => {
    const { kernel, installer, children, killPosixGroup, rpcRaw } = await startKernel()
    await rpcRaw('preset.install', { id: 'kimi' })
    expect(children).toHaveLength(1)
    const pid = children[0]?.pid
    await kernel.shutdown()
    kernels.splice(kernels.indexOf(kernel), 1)
    if (process.platform !== 'win32') expect(killPosixGroup).toHaveBeenCalledWith(pid, 'SIGTERM')
    expect(children[0]?.stdout.destroyed).toBe(true)
    expect(installer.list()[0]).toMatchObject({
      preset_id: 'kimi',
      status: 'failed',
    })
  })

  it('lists presets with updated installed flags after install', async () => {
    const { kernel, refreshedBin, children, rpcRaw } = await startKernel()
    const masterEvents = await openWs(kernel.server.url, kernel.masterToken)
    await rpcRaw('preset.install', { id: 'qwen' })
    await vi.waitFor(() => expect(children).toHaveLength(1))
    writeFakeCli(refreshedBin, 'qwen')
    children[0]?.close(0)
    await vi.waitFor(() => {
      const last = masterEvents.filter((e) => e.type === 'presets').at(-1)
      expect(last?.presets.find((p) => p.id === 'qwen')?.installed).toBe(true)
    })
    const list = (await rpcRaw('preset.list', { refresh: true })).body.data as CommandPreset[]
    expect(list.find((p) => p.id === 'qwen')?.installed).toBe(true)
  })

  it('uses the refreshed default PATH for ordinary lists, creation, and restart after install', async () => {
    const { kernel, installer, projectRoot, refreshedBin, children, rpcRaw } =
      await startKernel(true)
    const spawnPty = stubPtySpawn()
    const project = kernel.service.createProject({ name: 'p', root_dir: projectRoot })
    const initial = (await rpcRaw('preset.list')).body.data as CommandPreset[]
    expect(initial.find((p) => p.id === 'opencode')?.installed).toBe(false)
    await rpcRaw('preset.install', { id: 'opencode', action: 'install' })
    await vi.waitFor(() => expect(children).toHaveLength(1))
    const executable = writeFakeCli(refreshedBin, 'opencode')
    children[0]?.close(0)
    await vi.waitFor(() => expect(installer.list()[0]?.status).toBe('succeeded'))
    expect(kernel.service.snapshot().presets.find((p) => p.id === 'opencode')?.installed).toBe(true)

    const plain = (await rpcRaw('preset.list')).body.data as CommandPreset[]
    expect(plain.find((p) => p.id === 'opencode')?.installed).toBe(true)
    const created = await rpcRaw('task.create', { project_id: project.id, preset_id: 'opencode' })
    expect(created.status).toBe(200)
    const { task, root } = created.body.data as { task: Task; root: AgentNode }
    const restarted = await rpcRaw('node.restart', { task_id: task.id, target: root.id })
    expect(restarted.status).toBe(200)
    expect(spawnPty).toHaveBeenCalledTimes(2)
    for (const [input] of spawnPty.mock.calls) {
      expect(input.env.PATH?.split(delimiter)).toContain(refreshedBin)
    }
    expect(kernel.pty.isLive(root.id)).toBe(true)

    // A later unsuccessful preflight must still preserve the healthy predecessor.
    rmSync(executable)
    const stop = vi.spyOn(kernel.pty, 'stop')
    const missing = await rpcRaw('node.restart', { task_id: task.id, target: root.id })
    expect(missing.status).toBe(400)
    expect(missing.body).toMatchObject({ code: 'cli_not_installed' })
    expect(stop).not.toHaveBeenCalled()
    expect(kernel.pty.isLive(root.id)).toBe(true)
  })
})
