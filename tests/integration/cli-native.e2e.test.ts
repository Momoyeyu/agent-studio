import { spawn } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { bootstrapKernel } from '../../src/kernel/index.ts'
import type { NativeCatalog, NativeCommandResult } from '../../src/shared/native-controls.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const fixturePath = resolve(import.meta.dirname, '../fixtures/fake-cli.mjs')
// Set STUDIO_E2E_CLI_ENTRY=out/main/cli/studio.js (after `pnpm build`) to exercise the built CLI.
const cliEntry =
  process.env.STUDIO_E2E_CLI_ENTRY?.trim() ||
  resolve(import.meta.dirname, '../../src/cli/studio.ts')
const tempDirs: string[] = []
const ENV_KEYS = ['HOME', 'AGENT_STUDIO_HOME', 'CLAUDE_CONFIG_DIR'] as const

const waitFor = async (predicate: () => boolean | Promise<boolean>, timeoutMs = 10000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('Timed out waiting for condition')
}

interface CliRun {
  code: number | null
  stdout: string
  stderr: string
}

describe('studio commands / studio command end-to-end (real kernel, SQLite, PTY and CLI)', () => {
  let kernel: Awaited<ReturnType<typeof bootstrapKernel>>
  let rootDir: string
  let argvLog: string
  const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}

  beforeEach(async () => {
    const home = mkdtempSync(join(tmpdir(), 'studio-native-home-'))
    rootDir = mkdtempSync(join(tmpdir(), 'studio-native-root-'))
    tempDirs.push(home, rootDir)
    for (const key of ENV_KEYS) saved[key] = process.env[key]
    process.env.HOME = home
    process.env.AGENT_STUDIO_HOME = home
    process.env.CLAUDE_CONFIG_DIR = join(home, 'claude')
    argvLog = join(home, 'launches.log')
    // The wrapper records each launch's argv and swarm env, then runs the shared fake CLI.
    const wrapper = join(home, 'fake-native')
    writeFileSync(
      wrapper,
      `#!/bin/sh\nprintf '%s\\n' "--- launch $AGENT_STUDIO_NAME" "$@" "KIMI_CODE_SWARM=\${KIMI_CODE_SWARM-unset}" >> '${argvLog}'\nexec '${process.execPath}' '${fixturePath}' "$@"\n`
    )
    chmodSync(wrapper, 0o755)
    kernel = await bootstrapKernel({ dbPath: ':memory:', masterToken: 'master-test-token' })
    for (const brand of ['claude', 'kimi']) {
      kernel.service.upsertPreset({
        id: `fake-${brand}`,
        base_preset_id: brand,
        display_name: `Fake ${brand}`,
        command: wrapper,
        args: [],
      })
    }
  })

  afterEach(async () => {
    await kernel.shutdown()
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  const runCli = (node: AgentNode, args: string[], input?: string): Promise<CliRun> =>
    new Promise((done) => {
      const child = spawn(process.execPath, [cliEntry, ...args], {
        env: {
          ...process.env,
          AGENT_STUDIO_URL: kernel.server.url,
          AGENT_STUDIO_TOKEN: kernel.db.getNodeAuthToken(node.id) ?? 'missing-token',
          AGENT_STUDIO_NODE_ID: node.id,
        },
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => {
        stdout += chunk
      })
      child.stderr.on('data', (chunk) => {
        stderr += chunk
      })
      child.on('close', (code) => done({ code, stdout, stderr }))
      child.stdin.end(input ?? '')
    })

  const history = (node: AgentNode) => kernel.pty.getHistory(node)
  const isIdle = (node: AgentNode) => () => kernel.db.getNode(node.id)?.status === 'idle'

  /** boss -> lead -> worker -> grand, boss -> peer, plus a node in another task. */
  const createForest = async () => {
    const project = kernel.service.createProject({ name: 'native-e2e', root_dir: rootDir })
    const { task, root: boss } = await kernel.service.createTask({
      project_id: project.id,
      name: 'native',
      root_name: 'boss',
      preset_id: 'fake-claude',
    })
    const recruit = (name: string, parent: AgentNode) =>
      kernel.service.recruit(
        { task_id: task.id, parent_id: parent.id, name, preset_id: 'fake-claude' },
        parent.id
      )
    const lead = await recruit('lead', boss)
    const peer = await recruit('peer', boss)
    const worker = await recruit('worker', lead)
    const grand = await recruit('grand', worker)
    const { root: stranger } = await kernel.service.createTask({
      project_id: project.id,
      name: 'other',
      root_name: 'stranger',
      preset_id: 'fake-claude',
    })
    for (const node of [lead, worker, grand]) await waitFor(isIdle(node), 15000)
    return { task, boss, lead, peer, worker, grand, stranger }
  }

  it('types one clean line into a descendant, keeps the send envelope, and withholds arguments from the audit', async () => {
    const { lead, worker } = await createForest()
    const line = '/model opus --reasoning=xhigh -m x'
    const sent = await runCli(lead, [
      'command',
      '--allow-persistent',
      '@worker',
      ...line.split(' '),
    ])
    expect(sent.stderr).not.toMatch(/Error/)
    expect(sent.code).toBe(0)
    expect(sent.stdout.split('\n')[0]).toBe('sent /model on @worker')
    await waitFor(() => history(worker).includes(`ECHO[worker] ${line}`))
    expect(history(worker)).not.toContain('<studio-message')

    await waitFor(isIdle(worker), 15000)
    const message = await runCli(lead, ['send', '@worker', 'plain team note'])
    expect(message.code).toBe(0)
    await waitFor(() => history(worker).includes('plain team note'))
    expect(history(worker)).toContain('<studio-message')

    const bodies = kernel.db.listMessages(worker.task_id, worker.id).map((m) => m.body)
    expect(bodies).toContain('[native-command] @lead -> @worker /model (4 arguments withheld)')
    expect(bodies.some((body) => body.includes('--reasoning=xhigh'))).toBe(false)
  }, 90000)

  it('allows descendants only, and limits discovery to yourself and descendants', async () => {
    const { lead, boss, peer, grand, stranger } = await createForest()
    const denied = [
      ['self', /Cannot send keys to yourself/],
      ['@peer', /Permission denied: agents can only send keys to their own descendant nodes/],
      ['@boss', /Permission denied: agents can only send keys to their own descendant nodes/],
      [stranger.id, /Error: /],
    ] as const
    for (const [target, message] of denied) {
      const run = await runCli(lead, ['command', target, '/model', 'opus'])
      expect(run.code, target).toBe(1)
      expect(run.stderr, target).toMatch(message)
    }
    const allowed = await runCli(lead, [
      'command',
      '--json',
      '--allow-persistent',
      '@grand',
      '/fast',
      'off',
    ])
    expect(allowed.code).toBe(0)
    expect((JSON.parse(allowed.stdout) as NativeCommandResult).node_id).toBe(grand.id)

    const own = await runCli(lead, ['commands', 'self', '--json'])
    expect(own.code).toBe(0)
    expect((JSON.parse(own.stdout) as NativeCatalog).node_id).toBe(lead.id)
    expect((await runCli(lead, ['commands', 'self', '--observe'])).code).toBe(1)
    expect((await runCli(lead, ['commands', '@peer'])).code).toBe(1)
    expect((await runCli(lead, ['commands', boss.id])).code).toBe(1)
    expect(peer.task_id).toBe(lead.task_id)
  }, 90000)

  it('prints structured JSON and maps blocked results and request errors to exit codes', async () => {
    const { lead, worker } = await createForest()
    const catalogRun = await runCli(lead, ['commands', '@worker', '--json'])
    expect(catalogRun.code).toBe(0)
    const catalog = JSON.parse(catalogRun.stdout) as NativeCatalog
    expect(Object.keys(catalog).sort()).toEqual([
      'brand',
      'commands',
      'launch',
      'launch_state',
      'models',
      'node_id',
      'observed_at',
      'unavailable',
      'unknown_command',
    ])
    expect(catalog).toMatchObject({
      node_id: worker.id,
      brand: 'claude',
      unknown_command: 'rejected',
    })
    expect(catalog.launch.effort?.syntax).toBe('--effort <level>')
    expect(catalog.commands.find((c) => c.name === '/model')?.persistence).toBeTruthy()

    const human = await runCli(lead, ['commands', '@worker'])
    expect(human.stdout).toContain(`Native controls of @worker (${worker.id}) · claude`)
    expect(human.stdout).toContain('Requires --allow-persistent.')

    const blocked = await runCli(lead, ['command', '--json', '@worker', '/model', 'opus'])
    expect(blocked.code).toBe(2)
    const result = JSON.parse(blocked.stdout) as NativeCommandResult
    expect(Object.keys(result).sort()).toEqual([
      'command',
      'evidence',
      'interaction',
      'node_id',
      'reason',
      'side_effects',
      'status',
    ])
    expect(result).toMatchObject({ status: 'blocked', reason: 'persistence_unacknowledged' })
    expect(result.side_effects.length).toBeGreaterThan(0)
    expect(history(worker)).not.toContain('ECHO[worker] /model')

    const twoLines = await runCli(lead, ['command', '@worker', '--stdin'], '/model a\n/model b\n')
    expect(twoLines.code).toBe(1)
    expect(twoLines.stderr).toMatch(/one line/)
    const misplaced = await runCli(lead, ['command', '@worker', '--reasoning=high', '/model'])
    expect(misplaced.code).toBe(1)
    expect(misplaced.stderr).toMatch(/Unknown option --reasoning/)
  }, 90000)

  it('carries --effort and --swarm through recruit and switch to the stored node and the child launch', async () => {
    const { lead } = await createForest()
    const launches = (name: string) =>
      readFileSync(argvLog, 'utf8')
        .split('--- launch ')
        .filter((block) => block.startsWith(`${name}\n`))

    const effort = await runCli(lead, [
      'recruit',
      '--name',
      'e1',
      '--preset',
      'fake-claude',
      '--effort',
      'max',
    ])
    expect(effort.code).toBe(0)
    expect(effort.stdout).toContain('effort=max')
    const e1 = kernel.db.listNodes(lead.task_id).find((n) => n.name === 'e1') as AgentNode
    expect(e1.effort).toBe('max')
    await waitFor(() => launches('e1').length > 0)
    expect(launches('e1')[0]).toContain('--effort\nmax\n')

    const noSwarm = await runCli(lead, [
      'recruit',
      '--name',
      's1',
      '--preset',
      'fake-claude',
      '--swarm',
    ])
    expect(noSwarm.code).toBe(1)
    expect(noSwarm.stderr).toMatch(/no swarm setting/)
    expect(kernel.db.listNodes(lead.task_id).some((n) => n.name === 's1')).toBe(false)

    const swarm = await runCli(lead, [
      'recruit',
      '--name',
      'k1',
      '--preset',
      'fake-kimi',
      '--swarm',
    ])
    expect(swarm.code).toBe(0)
    const k1 = kernel.db.listNodes(lead.task_id).find((n) => n.name === 'k1') as AgentNode
    expect(k1.swarm).toBe(true)
    await waitFor(() => launches('k1').length > 0)
    expect(launches('k1')[0]).toContain('KIMI_CODE_SWARM=1')

    const off = await runCli(lead, ['switch', '@k1', '--no-swarm', '--no-handoff'])
    expect(off.code).toBe(0)
    expect(kernel.db.getNode(k1.id)?.swarm).toBe(false)
    await waitFor(() => launches('k1').length > 1)
    expect(launches('k1').at(-1)).toContain('KIMI_CODE_SWARM=0')

    await waitFor(isIdle(e1), 15000)
    const higher = await runCli(lead, ['switch', '@e1', '--effort', 'high', '--note', 'Continue.'])
    expect(higher.code).toBe(0)
    expect(kernel.db.getNode(e1.id)?.effort).toBe('high')
    await waitFor(() => launches('e1').length > 1)
    expect(launches('e1').at(-1)).toContain('--effort\nhigh\n')
  }, 120000)
})
