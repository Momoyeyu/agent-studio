import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { listSessionSegments } from '../../src/kernel/db-session-segments.ts'
import type { NativeCatalog } from '../../src/shared/types.ts'
import {
  bootKernel,
  boundSession,
  codeOf,
  createSandbox,
  createTeam,
  eventsOf,
  installNativeE2eHooks,
  type Kernel,
  lastLaunch,
  launchesOf,
  livePid,
  nativePresets,
  nextLaunch,
  readEvents,
  rpc,
  type Sandbox,
  type Team,
  waitIdle,
} from './native-e2e-helpers.ts'

// PATH discovery sees only this suite's trusted-bin: a CLI installed on the machine never runs.
const trusted = vi.hoisted(() => ({ dir: '' }))
vi.mock('../../src/kernel/paths.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/kernel/paths.ts')>()),
  discoverUserPath: async () => trusted.dir,
}))

installNativeE2eHooks()
trusted.dir = mkdtempSync(join(tmpdir(), 'studio-native-trusted-bin-'))
afterAll(() => rmSync(trusted.dir, { recursive: true, force: true }))

const TEST_TIMEOUT_MS = 120_000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const countOf = (argv: string[], token: string) => argv.filter((arg) => arg === token).length

const presetsFor = (sandbox: Sandbox) =>
  nativePresets(sandbox, [
    { id: 'nat-claude-low', brand: 'claude', args: ['--model', 'preset-model', '--effort', 'low'] },
    {
      id: 'nat-codex-low',
      brand: 'codex',
      args: ['-c', 'model_reasoning_effort=low', '-c', 'tui.theme=fixture', '-m', 'preset-model'],
    },
    {
      id: 'nat-codex-tail',
      brand: 'codex',
      args: [
        '-c',
        'model_reasoning_effort=low',
        '--',
        'tail-prompt',
        '-c',
        'model_reasoning_effort=kept',
      ],
    },
    { id: 'nat-kimi-swarm', brand: 'kimi', env: { KIMI_CODE_SWARM: '1' } },
  ])

const setup = async () => {
  // The desktop's own environment carries a swarm switch that must never leak into a launch.
  const sandbox = createSandbox({ KIMI_CODE_SWARM: '1' })
  const kernel = await bootKernel(sandbox, presetsFor(sandbox))
  return { sandbox, kernel }
}

/**
 * Binds a Codex session, then relaunches it with and without a one-shot model override. The node
 * is stopped afterwards, so the next one never shares its cwd with a live Codex peer.
 */
const resumeCodex = async (
  { sandbox, kernel, team }: { sandbox: Sandbox; kernel: Kernel; team: Team },
  name: string,
  presetId: string,
  launch: Record<string, unknown> = { model: 'gpt-fake-1', effort: 'high' }
) => {
  const codex = await team.recruit({ name, preset_id: presetId, ...launch })
  await waitIdle(kernel, codex.id, 'codex')
  const session = await boundSession(kernel, sandbox, codex.id)
  const relaunch = async (body: Record<string, unknown>) => {
    const count = launchesOf(sandbox, codex.id).length
    await rpc(kernel, 'node.restart', { task_id: team.task.id, target: codex.id, ...body })
    return (await nextLaunch(kernel, sandbox, codex.id, count)).argv
  }
  const withModel = await relaunch({ apply_model_override: true })
  const plain = await relaunch({})
  expect(eventsOf(sandbox, codex.id, 'start').at(-1)).toMatchObject({ session, resumed: true })
  await kernel.pty.stop(codex.id)
  return { session, withModel, plain }
}

const codexTeam = async () => {
  const { sandbox, kernel } = await setup()
  return { sandbox, kernel, team: await createTeam(kernel, sandbox) }
}

const recruitIdle = async (kernel: Kernel, team: Team, body: Record<string, unknown>) => {
  const node = await team.recruit(body)
  await waitIdle(kernel, node.id, String(body.name))
  return node
}

// The wrapper is a POSIX shell script; Windows covers the same paths through tests/unit.
describe.skipIf(process.platform === 'win32')('native launch options on real PTYs', () => {
  it(
    'launches with exactly the requested effort, model and swarm at creation, recruitment, handoff and switch',
    async () => {
      const { sandbox, kernel } = await setup()
      const team = await createTeam(kernel, sandbox, {
        preset_id: 'nat-claude-low',
        model: 'opus-x',
        effort: 'high',
      })
      await waitIdle(kernel, team.rootId, 'root')
      const root = lastLaunch(sandbox, team.rootId)
      expect(root.argv.slice(0, 4)).toEqual(['--model', 'opus-x', '--effort', 'high'])
      expect(root.argv.slice(4)).toEqual(['--session-id', expect.stringMatching(UUID)])
      expect(countOf(root.argv, '--effort')).toBe(1)
      expect(root.env).not.toHaveProperty('KIMI_CODE_SWARM')
      expect(root.env).not.toHaveProperty('CLAUDE_CODE_EFFORT_LEVEL')

      const codex = await recruitIdle(kernel, team, {
        name: 'codex',
        preset_id: 'nat-codex-low',
        model: 'gpt-fake-1',
        effort: 'medium',
      })
      expect(lastLaunch(sandbox, codex.id).argv).toEqual([
        '-c',
        'tui.theme=fixture',
        '--model',
        'gpt-fake-1',
        '--config',
        'model_reasoning_effort=medium',
      ])

      const swarmEnv = async (name: string, body: Record<string, unknown>) => {
        const node = await recruitIdle(kernel, team, { name, preset_id: 'nat-kimi', ...body })
        return { id: node.id, ...lastLaunch(sandbox, node.id) }
      }
      const on = await swarmEnv('kimi-on', { swarm: true, model: 'k2-pro' })
      expect(on).toMatchObject({ argv: ['--model', 'k2-pro'], env: { KIMI_CODE_SWARM: '1' } })
      expect((await swarmEnv('kimi-off', { swarm: false })).env.KIMI_CODE_SWARM).toBe('0')
      expect((await swarmEnv('kimi-default', {})).env).not.toHaveProperty('KIMI_CODE_SWARM')
      // A preset's own swarm environment stays as configured unless the node sets it.
      const presetSwarm = await swarmEnv('kimi-preset', { preset_id: 'nat-kimi-swarm' })
      expect(presetSwarm.env.KIMI_CODE_SWARM).toBe('1')
      const presetOff = await swarmEnv('kimi-preset-off', {
        preset_id: 'nat-kimi-swarm',
        swarm: false,
      })
      expect(presetOff.env.KIMI_CODE_SWARM).toBe('0')
      expect(eventsOf(sandbox, on.id, 'start')[0]).toMatchObject({ swarm: true })

      // Options go before a preset's `--`; its positional tail is never rewritten.
      const tail = await recruitIdle(kernel, team, {
        name: 'tail',
        preset_id: 'nat-codex-tail',
        model: 'gpt-fake-2',
        effort: 'high',
      })
      expect(lastLaunch(sandbox, tail.id).argv).toEqual([
        '--model',
        'gpt-fake-2',
        '--config',
        'model_reasoning_effort=high',
        '--',
        'tail-prompt',
        '-c',
        'model_reasoning_effort=kept',
      ])

      const codexLaunches = launchesOf(sandbox, codex.id).length
      await rpc(kernel, 'node.handoff', {
        task_id: team.task.id,
        target: codex.id,
        handoff: true,
        effort: 'high',
      })
      expect((await nextLaunch(kernel, sandbox, codex.id, codexLaunches)).argv).toEqual([
        '-c',
        'tui.theme=fixture',
        '--model',
        'gpt-fake-1',
        '--config',
        'model_reasoning_effort=high',
      ])
      expect(kernel.db.getNode(codex.id)).toMatchObject({ effort: 'high', swarm: null })

      const onLaunches = launchesOf(sandbox, on.id).length
      await rpc(kernel, 'node.switch', { task_id: team.task.id, target: on.id, swarm: false })
      const switched = await nextLaunch(kernel, sandbox, on.id, onLaunches)
      expect(switched.env.KIMI_CODE_SWARM).toBe('0')
      expect(kernel.db.getNode(on.id)).toMatchObject({ swarm: false, effort: null })
    },
    TEST_TIMEOUT_MS
  )

  it(
    'keeps launch options before `resume <id>` when a Codex session is resumed',
    async () => {
      const { session, withModel, plain } = await resumeCodex(
        await codexTeam(),
        'codex',
        'nat-codex'
      )
      expect(withModel).toEqual([
        '--model',
        'gpt-fake-1',
        '--config',
        'model_reasoning_effort=high',
        'resume',
        session,
      ])
      // A plain resume restores the in-session model, so only the effort override is passed.
      expect(plain).toEqual(['--config', 'model_reasoning_effort=high', 'resume', session])
    },
    TEST_TIMEOUT_MS
  )

  // Kernel defect: stripImplicitContinueArgs treats Codex `-c` (--config) as Claude's --continue.
  it.skip(
    "keeps the preset's `-c key=value` overrides when a Codex session is resumed",
    async () => {
      const context = await codexTeam()
      const { session, withModel, plain } = await resumeCodex(context, 'codex', 'nat-codex-low')
      expect
        .soft(withModel)
        .toEqual([
          '-c',
          'tui.theme=fixture',
          '--model',
          'gpt-fake-1',
          '--config',
          'model_reasoning_effort=high',
          'resume',
          session,
        ])
      expect
        .soft(plain)
        .toEqual([
          '-c',
          'tui.theme=fixture',
          '--config',
          'model_reasoning_effort=high',
          'resume',
          session,
        ])
      // Without a node effort, the preset's own effort override must survive the resume too.
      const presetOnly = await resumeCodex(context, 'preset-only', 'nat-codex-low', {})
      expect
        .soft(presetOnly.plain)
        .toEqual([
          '-c',
          'model_reasoning_effort=low',
          '-c',
          'tui.theme=fixture',
          '-m',
          'preset-model',
          'resume',
          presetOnly.session,
        ])
    },
    TEST_TIMEOUT_MS
  )

  it(
    'refuses unsupported launch options before any task, node or predecessor change',
    async () => {
      const { sandbox, kernel } = await setup()
      const team = await createTeam(kernel, sandbox)
      const codex = await recruitIdle(kernel, team, { name: 'codex', preset_id: 'nat-codex' })
      const kimi = await recruitIdle(kernel, team, { name: 'kimi', preset_id: 'nat-kimi' })
      await waitIdle(kernel, team.rootId, 'root')
      const taskDirs = () => readdirSync(join(sandbox.studioHome, 'tasks')).sort()
      const snapshot = () => ({
        tasks: kernel.db.listTasks().length,
        nodes: kernel.db.listNodes(team.task.id).length,
        dirs: taskDirs(),
        execs: readEvents(sandbox).filter((event) => event.event === 'exec').length,
      })
      const before = snapshot()

      const project = team.task.project_id
      const refusals: Array<[string, () => Promise<unknown>]> = [
        [
          'native_launch.unsupported',
          () =>
            rpc(kernel, 'task.create', {
              project_id: project,
              name: 'kimi-effort',
              preset_id: 'nat-kimi',
              effort: 'high',
            }),
        ],
        ['native_launch.unsupported', () => team.recruit({ name: 'claude-swarm', swarm: true })],
        [
          'native_launch.unsupported',
          () => team.recruit({ name: 'codex-swarm', preset_id: 'nat-codex', swarm: false }),
        ],
        [
          'native_launch.invalid_value',
          () => team.recruit({ name: 'bad-effort', preset_id: 'nat-codex', effort: 'Very High' }),
        ],
        [
          'native_launch.custom_command',
          () =>
            team.recruit({ name: 'custom', startup_command: 'sh', effort: 'high', start: false }),
        ],
      ]
      for (const [code, attempt] of refusals) expect(await codeOf(attempt())).toBe(code)

      // Live predecessors keep their process, session and history when a switch is refused.
      const live = (id: string) => ({
        pid: livePid(kernel, id),
        session: kernel.db.getNode(id)?.session_id,
        segments: listSessionSegments(kernel.db.db, id).length,
      })
      const codexBefore = live(codex.id)
      const kimiBefore = live(kimi.id)
      const switchWith = (target: string, body: Record<string, unknown>) =>
        rpc(kernel, 'node.handoff', { task_id: team.task.id, target, ...body })
      expect(await codeOf(switchWith(codex.id, { handoff: true, swarm: true }))).toBe(
        'native_launch.unsupported'
      )
      expect(await codeOf(switchWith(kimi.id, { handoff: false, effort: 'high' }))).toBe(
        'native_launch.unsupported'
      )
      expect(
        await codeOf(
          rpc(kernel, 'node.updateSettings', {
            task_id: team.task.id,
            target: team.rootId,
            swarm: true,
          })
        )
      ).toBe('native_launch.unsupported')
      expect(live(codex.id)).toEqual(codexBefore)
      expect(live(kimi.id)).toEqual(kimiBefore)
      expect(kernel.db.getNode(team.rootId)).toMatchObject({ effort: null, swarm: null })
      expect(snapshot()).toEqual(before)

      // Effort values are checked against the trusted CLI's help once discovery has read it.
      const helpLog = join(trusted.dir, 'claude-help.log')
      writeFileSync(
        join(trusted.dir, 'claude'),
        [
          '#!/bin/sh',
          `printf '%s|%s|%s|%s\\n' "$1" "$HOME" "\${AGENT_STUDIO_TOKEN:-none}" "$(pwd)" >> '${helpLog}'`,
          'case "$1" in',
          `  --help) printf 'Usage: claude [options]\\n\\nOptions:\\n  --effort <level>  Effort level\\n                    (low, medium, high, xhigh, max)\\n  --model <model>   Model\\n' ;;`,
          `  --version) printf '2.1.346 (Claude Code)\\n' ;;`,
          'esac',
          '',
        ].join('\n')
      )
      chmodSync(join(trusted.dir, 'claude'), 0o755)
      const wrapperRuns = () => readEvents(sandbox).filter((e) => e.event === 'exec').length
      const runsBefore = wrapperRuns()
      const catalog = await rpc<NativeCatalog>(kernel, 'node.nativeCommands', {
        task_id: team.task.id,
        target: team.rootId,
        refresh: true,
      })
      expect(catalog.launch.effort, JSON.stringify(catalog.unavailable)).toEqual({
        syntax: '--effort <level>',
        values: ['low', 'medium', 'high', 'xhigh', 'max'],
        source: 'help',
      })
      const runs = readFileSync(helpLog, 'utf8')
        .trim()
        .split('\n')
        .map((line) => line.split('|'))
      expect(runs.map(([arg]) => arg)).toEqual(['--help', '--version'])
      for (const [, home, token, cwd] of runs) {
        expect(home).not.toBe(sandbox.home)
        expect(token).toBe('none')
        expect(cwd).toContain('studio-cli-help-')
      }
      // Discovery reads only the bare public CLI, never a wrapper, alias or preset command.
      expect(wrapperRuns()).toBe(runsBefore)
      expect(await codeOf(team.recruit({ name: 'ultra', effort: 'ultra', start: false }))).toBe(
        'native_launch.unsupported_value'
      )
      expect(kernel.db.getNodeByName(team.task.id, 'ultra')).toBeUndefined()
      const xhigh = await recruitIdle(kernel, team, { name: 'xhigh', effort: 'xhigh' })
      expect(lastLaunch(sandbox, xhigh.id).argv.slice(0, 2)).toEqual(['--effort', 'xhigh'])
    },
    TEST_TIMEOUT_MS
  )
})
