import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bootstrapKernel } from '../../src/kernel/index.ts'
import { isPidAlive, PtyProcessSupervisor } from '../../src/kernel/pty-process.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const fixturePath = resolve(import.meta.dirname, '../fixtures/fake-cli.mjs')
const SANDBOX_PREFIX = 'as-stoprace-e2e-'
const tempDirs: string[] = []

const waitFor = async (predicate: () => boolean | Promise<boolean>, timeoutMs = 8000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('Timed out waiting for condition')
}

const readPid = async (kernel: Awaited<ReturnType<typeof bootstrapKernel>>, node: AgentNode) => {
  const before = kernel.pty.peek(node, 40)
  kernel.pty.writeInput(node.id, 'PIDINFO\r')
  await waitFor(() => {
    const after = kernel.pty.peek(node, 40).slice(before.length)
    return /PIDINFO \d+/.test(after)
  })
  const appended = kernel.pty.peek(node, 40).slice(before.length)
  const match = /PIDINFO (\d+)/.exec(appended)
  if (!match) throw new Error('PIDINFO not found')
  return Number(match[1])
}

describe('PTY real-exit stop vs respawn overlap (BUG-V079-03)', () => {
  let kernel: Awaited<ReturnType<typeof bootstrapKernel>>
  let rootDir: string
  let prevHome: string | undefined

  beforeEach(async () => {
    const home = mkdtempSync(join(tmpdir(), SANDBOX_PREFIX))
    rootDir = mkdtempSync(join(tmpdir(), SANDBOX_PREFIX))
    tempDirs.push(home, rootDir)
    prevHome = process.env.HOME
    process.env.HOME = home
    process.env.AGENT_STUDIO_HOME = home
    kernel = await bootstrapKernel({ dbPath: ':memory:', masterToken: 'master-test-token' })
    kernel.service.upsertPreset({
      id: 'fake-cli-slow-hup',
      display_name: 'Fake CLI Slow SIGHUP',
      command: process.execPath,
      args: [fixturePath],
      env: { FAKE_CLI_SIGHUP_DELAY_MS: '800' },
    })
    kernel.service.upsertPreset({
      id: 'fake-cli-ignore-hup',
      display_name: 'Fake CLI Ignore SIGHUP',
      command: process.execPath,
      args: [fixturePath],
      env: { FAKE_CLI_IGNORE_SIGHUP: '1' },
    })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await kernel.shutdown()
    delete process.env.AGENT_STUDIO_HOME
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    const sandboxRoot = `${realpathSync(tmpdir())}/`
    for (const dir of tempDirs.splice(0)) {
      if (!existsSync(dir)) continue
      const real = realpathSync.native(dir)
      if (real.startsWith(`${sandboxRoot}${SANDBOX_PREFIX}`) && real.length > sandboxRoot.length) {
        rmSync(real, { recursive: true, force: true })
      }
    }
  })

  it('never spawns the replacement PTY before an 800ms-delayed SIGHUP process really exits', async () => {
    const project = kernel.service.createProject({ name: 'slow-hup', root_dir: rootDir })
    const { root } = await kernel.service.createTask({
      project_id: project.id,
      name: 'slow-hup-task',
      preset_id: 'fake-cli-slow-hup',
    })
    await waitFor(() => kernel.pty.peek(root, 20).includes('FAKE READY'))
    const firstPid = await readPid(kernel, root)

    const predecessorAliveAtSpawn: boolean[] = []
    const originalSpawn = PtyProcessSupervisor.prototype.spawn
    vi.spyOn(PtyProcessSupervisor.prototype, 'spawn').mockImplementation(async function (
      this: PtyProcessSupervisor,
      input
    ) {
      predecessorAliveAtSpawn.push(isPidAlive(firstPid))
      return originalSpawn.call(this, input)
    })

    const startedStopAt = Date.now()
    const stopping = kernel.pty.stop(root.id)
    const starting = kernel.pty.start(root.id)
    await waitFor(() => !isPidAlive(firstPid))
    const firstExitObservedAt = Date.now()
    await stopping
    await starting
    await waitFor(() => kernel.pty.peek(root, 30).includes('FAKE READY'))
    const secondPid = await readPid(kernel, root)

    expect(secondPid).not.toBe(firstPid)
    expect(isPidAlive(firstPid)).toBe(false)
    expect(isPidAlive(secondPid)).toBe(true)
    expect(firstExitObservedAt - startedStopAt).toBeGreaterThanOrEqual(750)
    // Polling can observe exit late on a busy machine. Check the real boundary directly.
    expect(predecessorAliveAtSpawn).toEqual([false])
  })

  it('waits for SIGKILL reclamation when the CLI ignores SIGHUP entirely', async () => {
    const project = kernel.service.createProject({ name: 'ignore-hup', root_dir: rootDir })
    const { root } = await kernel.service.createTask({
      project_id: project.id,
      name: 'ignore-hup-task',
      preset_id: 'fake-cli-ignore-hup',
    })
    await waitFor(() => kernel.pty.peek(root, 20).includes('FAKE READY'))
    const firstPid = await readPid(kernel, root)

    const startedStopAt = Date.now()
    await kernel.pty.stop(root.id)
    const elapsed = Date.now() - startedStopAt
    expect(elapsed).toBeGreaterThanOrEqual(1400)
    expect(isPidAlive(firstPid)).toBe(false)
    expect(kernel.pty.isLive(root.id)).toBe(false)
  })

  const killGroupQuietly = (pid: number | undefined) => {
    if (!pid || !Number.isInteger(pid) || pid <= 1 || pid === process.pid) return
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      // Already gone.
    }
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Already gone.
    }
  }

  const expectRestartKillsStuckGroup = async (config: {
    presetId: string
    projectName: string
    script: string
    readyPattern: RegExp
  }) => {
    kernel.service.upsertPreset({
      id: config.presetId,
      display_name: config.presetId,
      command: '/bin/sh',
      args: ['-c', config.script],
    })
    const project = kernel.service.createProject({ name: config.projectName, root_dir: rootDir })
    const { task, root } = await kernel.service.createTask({
      project_id: project.id,
      name: `${config.projectName}-task`,
      preset_id: config.presetId,
    })
    let leaderPid: number | undefined
    let childPid: number | undefined
    try {
      await waitFor(() => config.readyPattern.test(kernel.pty.peek(root, 30)))
      const match = config.readyPattern.exec(kernel.pty.peek(root, 30))
      if (!match) throw new Error('ready pids not found')
      leaderPid = Number(match[1])
      childPid = Number(match[2])
      expect(isPidAlive(leaderPid)).toBe(true)
      expect(isPidAlive(childPid)).toBe(true)
      expect(() => process.kill(-(leaderPid ?? 0), 0)).not.toThrow()

      await kernel.service.restartNode(task.id, root.id)
      const nextLeaderPid = kernel.pty.liveNodes.get(root.id)?.proc.pid
      try {
        await waitFor(() => !isPidAlive(leaderPid ?? 0) && !isPidAlive(childPid ?? 0))
        await waitFor(() => {
          try {
            process.kill(-(leaderPid ?? 0), 0)
            return false
          } catch (error) {
            return (error as NodeJS.ErrnoException).code === 'ESRCH'
          }
        })
        expect(kernel.pty.isLive(root.id)).toBe(true)
        expect(nextLeaderPid).not.toBe(leaderPid)
      } finally {
        killGroupQuietly(nextLeaderPid)
      }
    } finally {
      killGroupQuietly(leaderPid)
      killGroupQuietly(childPid)
      killGroupQuietly(kernel.pty.liveNodes.get(root.id)?.proc.pid)
    }
  }

  it.skipIf(process.platform === 'win32')(
    'kills same-pgid descendants that ignore SIGHUP/SIGTERM on non-graceful restart',
    async () => {
      await expectRestartKillsStuckGroup({
        presetId: 'stuck-process-group',
        projectName: 'stuck-group',
        script:
          'trap "" HUP TERM; (trap "" HUP TERM; exec /bin/sleep 600) & echo "STUCK_READY $$ $!"; wait',
        readyPattern: /STUCK_READY (\d+) (\d+)/,
      })
    }
  )

  it.skipIf(process.platform === 'win32')(
    'sweeps same-pgid descendants after the leader exits during the SIGHUP grace window',
    async () => {
      await expectRestartKillsStuckGroup({
        presetId: 'hup-exit-process-group',
        projectName: 'hup-exit-group',
        script:
          'trap "exit 0" HUP; (trap "" HUP TERM; exec /bin/sleep 600) & echo "SWEEP_READY $$ $!"; wait',
        readyPattern: /SWEEP_READY (\d+) (\d+)/,
      })
    }
  )
})
