import { describe, expect, it } from 'vitest'
import { probeComposerDraft } from '../../src/kernel/composer-draft-probe.ts'
import type { NativeCatalog } from '../../src/shared/types.ts'
import {
  bootKernel,
  createSandbox,
  createTeam,
  desktopSend,
  eventsOf,
  installNativeE2eHooks,
  type Kernel,
  linesOf,
  livePid,
  nativePresets,
  rpc,
  type Sandbox,
  type Team,
  waitFor,
  waitIdle,
} from './native-e2e-helpers.ts'

installNativeE2eHooks()

const TEST_TIMEOUT_MS = 90_000
const LIVE_LIST = 'live command list'

const catalogOf = (kernel: Kernel, team: Team, target: string, body = {}) =>
  rpc<NativeCatalog>(kernel, 'node.nativeCommands', { task_id: team.task.id, target, ...body })

const observedNames = (catalog: NativeCatalog) =>
  catalog.commands.filter((command) => command.origin === 'observed').map((c) => c.name)

const inputsSince = (sandbox: Sandbox, nodeId: string, count: number) =>
  eventsOf(sandbox, nodeId, 'input')
    .slice(count)
    .map((event) => event.data)

/** One guarded observation: exactly `/`, one Esc and one Backspace, and a clean composer. */
const observe = async (kernel: Kernel, sandbox: Sandbox, team: Team, nodeId: string) => {
  await waitIdle(kernel, nodeId)
  const inputs = eventsOf(sandbox, nodeId, 'input').length
  const lines = linesOf(sandbox, nodeId).length
  const catalog = await catalogOf(kernel, team, nodeId, { observe: true })
  expect(inputsSince(sandbox, nodeId, inputs)).toEqual(['/', '\u001b', '\u007f'])
  expect(eventsOf(sandbox, nodeId, 'palette_close').at(-1)).toMatchObject({
    via: 'esc',
    draft: '/',
  })
  expect(eventsOf(sandbox, nodeId, 'backspace').at(-1)).toMatchObject({ draft: '' })
  expect(linesOf(sandbox, nodeId)).toHaveLength(lines)
  // A second Esc would rewind (Claude) or backtrack (Codex); it never comes.
  expect(eventsOf(sandbox, nodeId, 'idle_esc')).toEqual([])
  expect(eventsOf(sandbox, nodeId, 'double_esc')).toEqual([])
  const live = kernel.pty.liveNodes.get(nodeId)
  expect(live && probeComposerDraft(live.headless).hasDraft).toBe(false)
  return catalog
}

// The wrapper is a POSIX shell script; Windows covers the same paths through tests/unit.
describe.skipIf(process.platform === 'win32')('native palette observation on real PTYs', () => {
  it(
    'observes a Kimi palette without submitting anything, for that process only',
    async () => {
      const sandbox = createSandbox()
      const kernel = await bootKernel(
        sandbox,
        nativePresets(sandbox, [
          { id: 'nat-kimi-trust', brand: 'kimi', env: { FAKE_NATIVE_TRUST_DIALOG: '1' } },
        ])
      )
      const team = await createTeam(kernel, sandbox)
      const kimi = (await team.recruit({ name: 'kimi', preset_id: 'nat-kimi' })).id
      await waitIdle(kernel, kimi, 'kimi')

      expect(await team.command(kimi, '/fixture-hello world')).toMatchObject({
        status: 'blocked',
        reason: 'unverified_command',
      })
      const unobserved = await catalogOf(kernel, team, kimi)
      expect(observedNames(unobserved)).toEqual([])
      expect(unobserved.unavailable.map((item) => item.what)).toContain(LIVE_LIST)

      const observed = await observe(kernel, sandbox, team, kimi)
      expect(observedNames(observed)).toEqual(['/fixture-hello'])
      expect(observed.commands).toContainEqual({
        name: '/fixture-hello',
        argument_hint: '<word>',
        description: 'Say hello (custom command)',
        origin: 'observed',
        persistence: null,
      })
      expect(observed.commands.find((command) => command.name === '/swarm')).toMatchObject({
        origin: 'capability',
      })
      expect(observed.unavailable.map((item) => item.what)).not.toContain(LIVE_LIST)
      expect(eventsOf(sandbox, kimi, 'palette_open')).toHaveLength(1)

      await waitIdle(kernel, kimi, 'kimi after observing')
      const hello = await team.command(kimi, '/fixture-hello world')
      expect(hello).toMatchObject({ status: 'sent' })
      expect(hello.evidence).toContain('Hello, world!')
      expect(linesOf(sandbox, kimi)).toEqual(['/fixture-hello world'])

      // Never typed into a busy CLI or a dialog.
      await waitIdle(kernel, kimi, 'kimi before the turn')
      await desktopSend(kernel, team, kimi, 'BUSY 3000')
      await waitFor(
        () =>
          eventsOf(sandbox, kimi, 'busy_start').length === 1 &&
          kernel.db.getNode(kimi)?.status === 'running',
        'busy kimi'
      )
      const inputs = eventsOf(sandbox, kimi, 'input').length
      expect((await catalogOf(kernel, team, kimi, { observe: true })).unavailable).toContainEqual({
        what: LIVE_LIST,
        reason: 'The CLI is busy; observe it once it is idle.',
      })
      expect(inputsSince(sandbox, kimi, inputs)).toEqual([])
      await waitFor(() => eventsOf(sandbox, kimi, 'busy_end').length === 1, 'turn end')
      expect(eventsOf(sandbox, kimi, 'busy_input')).toEqual([])

      const trust = (await team.recruit({ name: 'trust', preset_id: 'nat-kimi-trust' })).id
      await waitFor(() => kernel.service.getInteraction(trust)?.kind === 'trust', 'trust dialog')
      expect((await catalogOf(kernel, team, trust, { observe: true })).unavailable).toContainEqual({
        what: LIVE_LIST,
        reason: 'A dialog or picker is open; it was not answered.',
      })
      expect(eventsOf(sandbox, trust, 'input')).toEqual([])

      // Observed entries belong to the process that showed them.
      const pid = livePid(kernel, kimi)
      await waitIdle(kernel, kimi, 'kimi before restart')
      await rpc(kernel, 'node.restart', { task_id: team.task.id, target: kimi })
      await waitFor(() => livePid(kernel, kimi) !== pid, 'replaced process')
      await waitIdle(kernel, kimi, 'restarted kimi')
      const restarted = await catalogOf(kernel, team, kimi)
      expect(observedNames(restarted)).toEqual([])
      expect(restarted.unavailable.map((item) => item.what)).toContain(LIVE_LIST)
      expect(await team.command(kimi, '/fixture-hello again')).toMatchObject({
        status: 'blocked',
        reason: 'unverified_command',
      })
      expect(linesOf(sandbox, kimi)).toEqual(['/fixture-hello world', 'BUSY 3000'])
    },
    TEST_TIMEOUT_MS
  )

  it(
    'reads the Claude and Codex palettes with their own hints and descriptions',
    async () => {
      const sandbox = createSandbox()
      const kernel = await bootKernel(sandbox)
      const team = await createTeam(kernel, sandbox)
      const codex = (await team.recruit({ name: 'codex', preset_id: 'nat-codex' })).id

      const claude = await observe(kernel, sandbox, team, team.rootId)
      expect(observedNames(claude)).toEqual(['/fixture-hello'])
      expect(claude.commands.find((c) => c.name === '/fixture-hello')).toMatchObject({
        argument_hint: '<word>',
        description: 'Say hello (project)',
      })
      const codexCatalog = await observe(kernel, sandbox, team, codex)
      expect(observedNames(codexCatalog)).toEqual(['/fixture-hello'])
      expect(codexCatalog.commands.find((c) => c.name === '/status')).toMatchObject({
        origin: 'capability',
      })
      expect(linesOf(sandbox, team.rootId)).toEqual([])
      expect(linesOf(sandbox, codex)).toEqual([])
    },
    TEST_TIMEOUT_MS
  )
})
