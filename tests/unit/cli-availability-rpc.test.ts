import { execFile } from 'node:child_process'
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { IPty } from '@lydell/node-pty'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CliAvailability } from '../../src/kernel/cli-availability.ts'
import { bootstrapKernel } from '../../src/kernel/index.ts'
import { PtyProcessSupervisor } from '../../src/kernel/pty-process.ts'
import { CLI_INSTALL_HINTS, CLI_NOT_INSTALLED_CODE } from '../../src/shared/cli-installation.ts'
import type { CommandPreset } from '../../src/shared/types.ts'

const execFileAsync = promisify(execFile)
const cliEntry = resolve(import.meta.dirname, '../../src/cli/studio.ts')

const dirs: string[] = []
const kernels: Array<Awaited<ReturnType<typeof bootstrapKernel>>> = []

const makeDir = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

const exeName = (base: string) => (process.platform === 'win32' ? `${base}.cmd` : base)

const writeFakeCli = (dir: string, base: string) => {
  const file = join(dir, exeName(base))
  writeFileSync(file, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n')
  if (process.platform !== 'win32') chmodSync(file, 0o755)
  return file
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

const startKernel = async () => {
  const home = makeDir('studio-cli-rpc-home-')
  const initialBin = makeDir('studio-cli-rpc-bin1-')
  const refreshedBin = makeDir('studio-cli-rpc-bin2-')
  const projectRoot = makeDir('studio-cli-rpc-proj-')
  vi.stubEnv('AGENT_STUDIO_HOME', home)
  vi.stubEnv('AGENT_STUDIO_SKILL_HOME', join(home, 'skills'))
  const getUserPath = vi.fn(async (opts?: { force?: boolean }) =>
    opts?.force ? refreshedBin : initialBin
  )
  const cliAvailability = new CliAvailability({
    getUserPath,
    env: () => ({ PATH: '', PATHEXT: '.COM;.EXE;.BAT;.CMD' }),
  })
  const kernel = await bootstrapKernel({
    dbPath: join(home, 'studio.db'),
    masterToken: 'cli-rpc-master-token',
    autoRestore: false,
    cliAvailability,
  })
  kernels.push(kernel)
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
  return { kernel, initialBin, refreshedBin, projectRoot, getUserPath, rpcRaw }
}

afterEach(async () => {
  for (const kernel of kernels.splice(0)) await kernel.shutdown()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('CLI install detection over real kernel RPC and studio CLI', () => {
  it('lists installed/install_hint, refreshes false -> true after installing, and decorates snapshots', async () => {
    const { kernel, refreshedBin, projectRoot, getUserPath, rpcRaw } = await startKernel()
    stubPtySpawn()
    kernel.service.upsertPreset({
      id: 'node-fake',
      display_name: 'Node Fake',
      command: process.execPath,
      args: [],
    })

    const first = await rpcRaw('preset.list')
    expect(first.status).toBe(200)
    const list1 = first.body.data as CommandPreset[]
    const claude1 = list1.find((p) => p.id === 'claude')
    expect(claude1).toMatchObject({ installed: false, install_hint: CLI_INSTALL_HINTS.claude })
    expect(list1.find((p) => p.id === 'node-fake')?.installed).toBe(true)

    // Installing into a directory only visible after forced login PATH re-discovery.
    writeFakeCli(refreshedBin, 'claude')
    const emitPresets = vi.spyOn(kernel.service.emit, 'presetsAvailability')
    const stale = (await rpcRaw('preset.list')).body.data as CommandPreset[]
    expect(stale.find((p) => p.id === 'claude')?.installed).toBe(false)

    const refreshed = await rpcRaw('preset.list', { refresh: true })
    expect(getUserPath).toHaveBeenLastCalledWith({ force: true })
    expect((refreshed.body.data as CommandPreset[]).find((p) => p.id === 'claude')?.installed).toBe(
      true
    )
    expect(emitPresets).toHaveBeenCalled()

    const snapshot = (await rpcRaw('snapshot')).body.data as { presets: CommandPreset[] }
    expect(snapshot.presets.find((p) => p.id === 'claude')).toMatchObject({
      installed: true,
      install_hint: CLI_INSTALL_HINTS.claude,
    })
    expect(snapshot.presets.find((p) => p.id === 'codex')).toMatchObject({
      installed: false,
      install_hint: CLI_INSTALL_HINTS.codex,
    })
    expect(projectRoot).toBeTruthy()
  })

  it('rejects createTask/recruit/startNode/restartNode for missing CLIs with cli_not_installed and no dirty rows', async () => {
    const { kernel, initialBin, projectRoot, rpcRaw } = await startKernel()
    stubPtySpawn()
    const project = kernel.service.createProject({ name: 'p', root_dir: projectRoot })
    kernel.service.upsertPreset({
      id: 'ok-cli',
      display_name: 'OK CLI',
      command: process.execPath,
      args: [],
    })
    kernel.service.upsertPreset({
      id: 'auth-words',
      base_preset_id: 'claude',
      display_name: 'Auth Words',
      command: 'missing-permissions-token-cli',
      args: [],
    })

    const badTask = await rpcRaw('task.create', { project_id: project.id, preset_id: 'claude' })
    expect(badTask.status).toBe(400)
    expect(badTask.body).toMatchObject({
      ok: false,
      code: CLI_NOT_INSTALLED_CODE,
      install_hint: CLI_INSTALL_HINTS.claude,
    })
    expect(kernel.db.listTasks(project.id)).toHaveLength(0)

    const { task, root } = await kernel.service.createTask({
      project_id: project.id,
      name: 't',
      preset_id: 'ok-cli',
    })
    const before = kernel.db.listNodes(task.id).length
    // Message/command mentions "permissions" and "token": must stay HTTP 400, never 401.
    const badRecruit = await rpcRaw('node.recruit', {
      task_id: task.id,
      parent_id: root.id,
      name: 'missing',
      preset_id: 'auth-words',
    })
    expect(badRecruit.status).toBe(400)
    expect(badRecruit.body).toMatchObject({
      ok: false,
      code: CLI_NOT_INSTALLED_CODE,
      install_hint: CLI_INSTALL_HINTS.claude,
    })
    expect(kernel.db.listNodes(task.id)).toHaveLength(before)

    // start:false creates a stopped node; startNode/restartNode then refuse with the same code.
    const stopped = await kernel.service.recruit(
      { task_id: task.id, parent_id: root.id, name: 'later', preset_id: 'claude', start: false },
      root.id
    )
    expect(stopped.status).toBe('stopped')
    const startRes = await rpcRaw('node.start', { task_id: task.id, target: stopped.id })
    expect(startRes.status).toBe(400)
    expect(startRes.body).toMatchObject({
      ok: false,
      code: CLI_NOT_INSTALLED_CODE,
      install_hint: CLI_INSTALL_HINTS.claude,
    })
    expect(kernel.db.getNode(stopped.id)?.status).toBe('stopped')
    expect(kernel.pty.isLive(stopped.id)).toBe(false)

    await expect(kernel.service.restartNode(task.id, stopped.id)).rejects.toMatchObject({
      code: CLI_NOT_INSTALLED_CODE,
    })
    expect(kernel.db.getNode(stopped.id)?.status).toBe('stopped')

    // Installed CLI still starts normally (zero regression), including right after install.
    const okRecruit = await rpcRaw('node.recruit', {
      task_id: task.id,
      parent_id: root.id,
      name: 'ok',
      preset_id: 'ok-cli',
    })
    expect(okRecruit.status).toBe(200)
    writeFakeCli(initialBin, 'missing-permissions-token-cli')
    const nowInstalled = await rpcRaw('node.recruit', {
      task_id: task.id,
      parent_id: root.id,
      name: 'now-ok',
      preset_id: 'auth-words',
    })
    expect(nowInstalled.status).toBe(200)

    // `recruit --no-start --brief` auto-starts via the brief: must fail up-front, no orphan node.
    const briefRecruit = await rpcRaw('node.recruit', {
      task_id: task.id,
      parent_id: root.id,
      name: 'briefed',
      preset_id: 'codex',
      start: false,
      brief: 'do X',
    })
    expect(briefRecruit.status).toBe(400)
    expect(briefRecruit.body).toMatchObject({ code: CLI_NOT_INSTALLED_CODE })
    expect(kernel.db.listNodes(task.id).some((n) => n.name === 'briefed')).toBe(false)

    // Relative `startup_command` is resolved against the recruit's own `--cwd`, not the parent's.
    const otherDir = realpathSync(makeDir('studio-cli-rpc-other-'))
    writeFakeCli(otherDir, 'local-agent')
    const relRecruit = await rpcRaw('node.recruit', {
      task_id: task.id,
      parent_id: root.id,
      name: 'rel',
      cwd: otherDir,
      startup_command: `./${exeName('local-agent')} --go`,
    })
    expect(relRecruit.status).toBe(200)
  })

  it('marks uninstalled CLIs in studio list-presets and prints the install hint on failed studio recruit', async () => {
    const { kernel, projectRoot } = await startKernel()
    stubPtySpawn()
    const project = kernel.service.createProject({ name: 'p', root_dir: projectRoot })
    kernel.service.upsertPreset({
      id: 'ok-cli',
      display_name: 'OK CLI',
      command: process.execPath,
      args: [],
    })
    const { task, root } = await kernel.service.createTask({
      project_id: project.id,
      name: 't',
      preset_id: 'ok-cli',
    })
    const token = kernel.db.getNodeAuthToken(root.id) ?? ''
    const runCli = async (args: string[]) => {
      try {
        const { stdout, stderr } = await execFileAsync(process.execPath, [cliEntry, ...args], {
          env: {
            ...process.env,
            AGENT_STUDIO_URL: kernel.server.url,
            AGENT_STUDIO_TOKEN: token,
            AGENT_STUDIO_NODE_ID: root.id,
          },
          timeout: 20_000,
        })
        return { code: 0, stdout, stderr }
      } catch (error) {
        const err = error as { code?: number; stdout?: string; stderr?: string }
        return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' }
      }
    }

    const text = await runCli(['list-presets'])
    expect(text.code).toBe(0)
    expect(text.stdout).toMatch(/claude\s+claude \[not installed\]/)
    expect(text.stdout).toContain(CLI_INSTALL_HINTS.claude)
    expect(text.stdout).not.toMatch(/ok-cli\s+.*\[not installed\]/)

    const json = await runCli(['list-presets', '--json'])
    const parsed = JSON.parse(json.stdout) as CommandPreset[]
    expect(parsed.find((p) => p.id === 'claude')).toMatchObject({
      installed: false,
      install_hint: CLI_INSTALL_HINTS.claude,
    })
    expect(parsed.find((p) => p.id === 'ok-cli')?.installed).toBe(true)

    const failed = await runCli(['recruit', '--name', 'nope', '--preset', 'claude'])
    expect(failed.code).not.toBe(0)
    expect(failed.stderr).toContain('not installed')
    expect(failed.stderr).toContain(CLI_INSTALL_HINTS.claude)

    const stopped = await kernel.service.recruit(
      { task_id: task.id, parent_id: root.id, name: 'sleeping', preset_id: 'claude', start: false },
      root.id
    )
    const failedStart = await runCli(['start', stopped.id])
    expect(failedStart.code).not.toBe(0)
    expect(failedStart.stderr).toContain(CLI_INSTALL_HINTS.claude)
  }, 30_000)

  it('keeps presets broadcasts decorated when an alias is upserted during a forced refresh', async () => {
    const home = makeDir('studio-cli-race-home-')
    const bin = makeDir('studio-cli-race-bin-')
    writeFakeCli(bin, 'kimi')
    vi.stubEnv('AGENT_STUDIO_HOME', home)
    vi.stubEnv('AGENT_STUDIO_SKILL_HOME', join(home, 'skills'))
    let releaseForced = () => {}
    let forcedGate = new Promise<void>((r) => {
      releaseForced = r
    })
    const cliAvailability = new CliAvailability({
      getUserPath: async (opts) => {
        if (opts?.force) await forcedGate
        return bin
      },
      env: () => ({ PATH: '', PATHEXT: '.COM;.EXE;.BAT;.CMD' }),
    })
    const kernel = await bootstrapKernel({
      dbPath: join(home, 'studio.db'),
      masterToken: 'cli-race-master-token',
      autoRestore: false,
      cliAvailability,
    })
    kernels.push(kernel)
    await kernel.service.listPresetsWithAvailability()

    const broadcasts: CommandPreset[][] = []
    vi.spyOn(kernel.service.emit, 'presetsAvailability').mockImplementation(() => {
      broadcasts.push(cliAvailability.decoratePresets(kernel.db.listPresets()))
    })
    const refreshing = kernel.service.listPresetsWithAvailability({ refresh: true })
    await new Promise((r) => setTimeout(r, 10))
    kernel.service.upsertPreset({
      id: 'team-kimi',
      base_preset_id: 'kimi',
      display_name: 'Team Kimi',
      command: process.execPath,
      args: [],
    })
    releaseForced()
    const refreshed = await refreshing
    expect(refreshed.find((p) => p.id === 'team-kimi')).toMatchObject({
      installed: true,
      install_hint: CLI_INSTALL_HINTS.kimi,
    })
    await vi.waitFor(() => {
      const last = broadcasts.at(-1)
      expect(last?.find((p) => p.id === 'team-kimi')?.installed).toBe(true)
      expect(last?.every((p) => typeof p.installed === 'boolean')).toBe(true)
    })

    // Editing an existing alias's command during a forced refresh also converges to the new state.
    kernel.service.upsertPreset({
      id: 'editable',
      base_preset_id: 'kimi',
      display_name: 'Editable',
      command: 'missing-wrapper',
      args: [],
    })
    await vi.waitFor(() =>
      expect(
        cliAvailability.decoratePresets(kernel.db.listPresets()).find((p) => p.id === 'editable')
          ?.installed
      ).toBe(false)
    )
    forcedGate = new Promise<void>((r) => {
      releaseForced = r
    })
    const refreshing2 = kernel.service.listPresetsWithAvailability({ refresh: true })
    await new Promise((r) => setTimeout(r, 10))
    kernel.service.upsertPreset({
      id: 'editable',
      base_preset_id: 'kimi',
      display_name: 'Editable',
      command: process.execPath,
      args: [],
    })
    releaseForced()
    await refreshing2
    await vi.waitFor(() => {
      const last = broadcasts.at(-1)
      expect(last?.find((p) => p.id === 'editable')?.installed).toBe(true)
    })
  }, 30_000)

  it('rejects restartNode and setNodeSession before stopping a live node whose CLI was uninstalled', async () => {
    const { kernel, initialBin, projectRoot } = await startKernel()
    stubPtySpawn()
    const exe = writeFakeCli(initialBin, 'ephemeral-cli')
    kernel.service.upsertPreset({
      id: 'ephemeral',
      base_preset_id: 'claude',
      display_name: 'Ephemeral',
      command: exe,
      args: [],
    })
    const project = kernel.service.createProject({ name: 'p', root_dir: projectRoot })
    const { task, root } = await kernel.service.createTask({
      project_id: project.id,
      name: 't',
      preset_id: 'ephemeral',
    })
    expect(kernel.pty.isLive(root.id)).toBe(true)

    // Simulate uninstalling the CLI while the node is running.
    rmSync(exe)
    const stopSpy = vi.spyOn(kernel.pty, 'stop')
    await expect(kernel.service.restartNode(task.id, root.id)).rejects.toMatchObject({
      code: CLI_NOT_INSTALLED_CODE,
      install_hint: CLI_INSTALL_HINTS.claude,
    })
    await expect(
      kernel.service.setNodeSession(task.id, root.id, '11111111-1111-4111-8111-111111111111', true)
    ).rejects.toMatchObject({ code: CLI_NOT_INSTALLED_CODE })
    expect(stopSpy).not.toHaveBeenCalled()
    expect(kernel.pty.isLive(root.id)).toBe(true)
  })
})
