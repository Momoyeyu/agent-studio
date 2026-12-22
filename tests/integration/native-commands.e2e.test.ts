import { describe, expect, it } from 'vitest'
import type { NativeCommandResult } from '../../src/shared/types.ts'
import {
  bootKernel,
  createSandbox,
  createTeam,
  eventsOf,
  expectNeverDuring,
  installNativeE2eHooks,
  type Kernel,
  linesOf,
  nativePresets,
  rpc,
  runStudio,
  type Sandbox,
  type Team,
  waitFor,
  waitIdle,
} from './native-e2e-helpers.ts'

installNativeE2eHooks()

const TEST_TIMEOUT_MS = 90_000

const inputCount = (sandbox: Sandbox, nodeId: string) => eventsOf(sandbox, nodeId, 'input').length
const auditBodies = (kernel: Kernel, nodeId: string) =>
  (
    kernel.db.db
      .prepare(
        "SELECT body FROM messages WHERE to_node_id = ? AND body LIKE '[native-command]%' ORDER BY rowid"
      )
      .all(nodeId) as Array<{ body: string }>
  ).map((row) => row.body)

/** Waits for the target to settle, then issues one desktop command. */
const commandIdle = async (
  kernel: Kernel,
  team: Team,
  nodeId: string,
  line: string,
  extra: Record<string, unknown> = {}
): Promise<NativeCommandResult> => {
  await waitIdle(kernel, nodeId)
  return team.command(nodeId, line, extra)
}

/** A refused command must leave the child's input stream untouched. */
const expectBlockedWithoutInput = async (
  team: Team,
  sandbox: Sandbox,
  nodeId: string,
  line: string,
  reason: string,
  extra: Record<string, unknown> = {}
) => {
  const inputs = inputCount(sandbox, nodeId)
  const lines = linesOf(sandbox, nodeId).length
  const result = await team.command(nodeId, line, extra)
  expect(result).toMatchObject({ status: 'blocked', reason })
  await expectNeverDuring(() => inputCount(sandbox, nodeId) > inputs, 400, 'input')
  expect(linesOf(sandbox, nodeId)).toHaveLength(lines)
  return result
}

const setup = async () => {
  const sandbox = createSandbox()
  const kernel = await bootKernel(
    sandbox,
    nativePresets(sandbox, [
      { id: 'nat-claude-session', brand: 'claude', env: { FAKE_NATIVE_SESSION_ONLY: '1' } },
    ])
  )
  const team = await createTeam(kernel, sandbox)
  return { sandbox, kernel, team }
}

// The wrapper is a POSIX shell script; Windows covers the same paths through tests/unit.
describe.skipIf(process.platform === 'win32')('native commands on real PTYs', () => {
  it(
    'types one clean line with a flag-like tail, while a team send keeps its envelope',
    async () => {
      const { sandbox, kernel, team } = await setup()
      const child = await team.recruit({ name: 'child', parent: team.rootId })
      await waitIdle(kernel, team.rootId, 'root')
      const line = '/model opus-x --flag-like=--x'
      const inputs = inputCount(sandbox, child.id)

      const result = await commandIdle(kernel, team, child.id, line, { allow_persistent: true })
      expect(result).toMatchObject({
        node_id: child.id,
        command: '/model',
        status: 'applied',
        reason: 'Set model to opus-x --flag-like=--x',
      })
      expect(linesOf(sandbox, child.id)).toEqual([line])
      const received = eventsOf(sandbox, child.id, 'input')
        .slice(inputs)
        .map((event) => event.data)
        .join('')
      expect(received).toBe(`\u001b[200~${line}\u001b[201~\r`)
      // The audit names the command only; the argument text never reaches team messages.
      expect(auditBodies(kernel, child.id)).toEqual([
        '[native-command] desktop -> @child /model (2 arguments withheld)',
      ])

      await waitIdle(kernel, child.id, 'child')
      await rpc(kernel, 'message.send', { targets: [child.id], body: line }, team.rootId)
      await waitFor(() => linesOf(sandbox, child.id).length === 2, 'enveloped team send')
      const enveloped = linesOf(sandbox, child.id)[1] ?? ''
      expect(enveloped).toMatch(/^<studio-message from="root" from_id="[^"]+" kind="send">\n/)
      expect(enveloped).toContain(`\n${line}\n</studio-message>\n[studio] From root`)
    },
    TEST_TIMEOUT_MS
  )

  it(
    'reports applied, rejected and sent only from new evidence, and gates saved defaults',
    async () => {
      const { sandbox, kernel, team } = await setup()
      const root = team.rootId
      await waitIdle(kernel, root, 'root')

      const unacknowledged = await expectBlockedWithoutInput(
        team,
        sandbox,
        root,
        '/effort max',
        'persistence_unacknowledged'
      )
      expect(unacknowledged.side_effects).toEqual([
        'May save the effort as the default for new Claude Code sessions.',
      ])

      const persistent = { allow_persistent: true }
      expect(await commandIdle(kernel, team, root, '/effort max', persistent)).toMatchObject({
        status: 'applied',
        reason: 'Set effort level to max (saved as your default for new sessions)',
        side_effects: [
          'May save the effort as the default for new Claude Code sessions.',
          'Saved as the default for new Claude Code sessions.',
        ],
      })
      expect(await commandIdle(kernel, team, root, '/model opus-x', persistent)).toMatchObject({
        status: 'applied',
        reason: 'Set model to opus-x',
      })
      // The same confirmation is already on screen: stale text is never evidence again.
      expect(await commandIdle(kernel, team, root, '/model opus-x', persistent)).toMatchObject({
        status: 'sent',
        reason: null,
        evidence: [],
      })
      const unknown = await commandIdle(kernel, team, root, '/frobnicate now')
      expect(unknown).toMatchObject({ status: 'rejected', reason: 'Unknown command: /frobnicate' })
      expect(unknown.evidence).toContain('Unknown command: /frobnicate')
      expect(await commandIdle(kernel, team, root, '/effort turbo', persistent)).toMatchObject({
        status: 'rejected',
        reason: 'Invalid effort level: turbo',
        side_effects: ['May save the effort as the default for new Claude Code sessions.'],
      })
      // A custom command (never in a fixed allowlist) reaches the CLI verbatim and is only sent.
      expect(await commandIdle(kernel, team, root, '/fixture-hello world')).toMatchObject({
        status: 'sent',
        evidence: ['LINE[root]="/fixture-hello world"', 'Hello, world!'],
      })

      const sessionOnly = await team.recruit({
        name: 'session-only',
        preset_id: 'nat-claude-session',
      })
      expect(
        await commandIdle(kernel, team, sessionOnly.id, '/effort high', persistent)
      ).toMatchObject({
        status: 'applied',
        reason: 'Set effort level to high is session-only (nothing saved)',
        side_effects: ['May save the effort as the default for new Claude Code sessions.'],
      })
      expect(linesOf(sandbox, root)).toEqual([
        '/effort max',
        '/model opus-x',
        '/model opus-x',
        '/frobnicate now',
        '/effort turbo',
        '/fixture-hello world',
      ])

      const codex = await team.recruit({ name: 'codex', preset_id: 'nat-codex' })
      const codexCases: Array<[string, string, string | null]> = [
        [
          '/frobnicate',
          'rejected',
          'Unrecognized command \'/frobnicate\'. Type "/" for a list of supported commands.',
        ],
        [
          '/model nope-model',
          'rejected',
          "Model 'nope-model' is unavailable. Use /model to see available models.",
        ],
        [
          '/model gpt-fake-2 --speed=fast --bogus=1',
          'rejected',
          "Unexpected argument '--bogus=1'. Use '--reasoning=<level>' or '--speed=<tier>'.",
        ],
        ['/model gpt-fake-2 --reasoning=high', 'sent', null],
      ]
      for (const [line, status, reason] of codexCases) {
        expect(await commandIdle(kernel, team, codex.id, line)).toMatchObject({ status, reason })
      }
      expect(linesOf(sandbox, codex.id)).toEqual(codexCases.map(([line]) => line))
    },
    TEST_TIMEOUT_MS
  )

  it(
    'never sends unverified or off-list commands to a CLI that prompts on unknown commands',
    async () => {
      const { sandbox, kernel, team } = await setup()
      const kimi = await team.recruit({ name: 'kimi', preset_id: 'nat-kimi' })
      await waitIdle(kernel, kimi.id, 'kimi')
      for (const line of ['/fixture-hello world', '/x-not-a-command', '/status-extra now']) {
        await expectBlockedWithoutInput(team, sandbox, kimi.id, line, 'unverified_command')
      }
      for (const line of ['/swarm banana', '/swarm on run this task', '/swarm']) {
        await expectBlockedWithoutInput(team, sandbox, kimi.id, line, 'unsupported')
      }
      expect(linesOf(sandbox, kimi.id)).toEqual([])
      expect(JSON.stringify(eventsOf(sandbox, kimi.id, 'output'))).not.toContain('MODEL_REPLY')

      const swarm = await commandIdle(kernel, team, kimi.id, '/swarm on')
      expect(swarm).toMatchObject({ status: 'sent', reason: null })
      expect(swarm.evidence).toContain('Swarm mode on')
      expect(await commandIdle(kernel, team, kimi.id, '/status')).toMatchObject({ status: 'sent' })
      expect(
        await commandIdle(kernel, team, kimi.id, '/model nope', { allow_persistent: true })
      ).toMatchObject({ status: 'rejected', reason: 'Unknown model alias: nope' })
      expect(linesOf(sandbox, kimi.id)).toEqual(['/swarm on', '/status', '/model nope'])
    },
    TEST_TIMEOUT_MS
  )

  it(
    'reports pickers as awaiting input and leaves them open for an explicit answer',
    async () => {
      const { sandbox, kernel, team } = await setup()
      const kimi = await team.recruit({ name: 'kimi', preset_id: 'nat-kimi' })
      await waitIdle(kernel, kimi.id, 'kimi')
      await expectBlockedWithoutInput(
        team,
        sandbox,
        kimi.id,
        '/model k2-pro',
        'persistence_unacknowledged'
      )

      const picker = await commandIdle(kernel, team, kimi.id, '/model k2-pro', {
        allow_persistent: true,
      })
      expect(picker).toMatchObject({ status: 'awaiting_input', reason: 'picker' })
      expect(picker.evidence).toEqual(
        expect.arrayContaining(['  Enter to save · Alt+S session only'])
      )
      expect(picker.side_effects[0]).toContain('Alt+S applies it to this session only')
      expect(eventsOf(sandbox, kimi.id, 'picker_open')).toHaveLength(1)
      // Nothing answers the picker on its own, and no other command is typed into it.
      await expectNeverDuring(
        () => eventsOf(sandbox, kimi.id, 'picker_answer').length > 0,
        1500,
        'picker answer'
      )
      await expectBlockedWithoutInput(team, sandbox, kimi.id, '/status', 'dialog_pending')

      await runStudio(kernel, team.rootId, ['respond', kimi.id, '--keys', 'alt+s'])
      await waitFor(
        () => eventsOf(sandbox, kimi.id, 'picker_answer').length === 1,
        'explicit picker answer'
      )
      expect(eventsOf(sandbox, kimi.id, 'picker_answer')[0]).toMatchObject({
        via: 'alt+s',
        choice: 'k2-pro',
      })
      expect(kernel.pty.getRenderedScreen(kimi.id, 40)).toContain(
        'Selected k2-pro · thinking high (session only)'
      )
      expect(await commandIdle(kernel, team, kimi.id, '/status')).toMatchObject({ status: 'sent' })

      // A bare Claude /model opens its picker the same way; an explicit answer completes it.
      const root = team.rootId
      const claude = await commandIdle(kernel, team, root, '/model', { allow_persistent: true })
      expect(claude).toMatchObject({ status: 'awaiting_input', reason: 'picker' })
      expect(claude.evidence).toContain(' Enter to confirm · Esc to exit')
      await expectBlockedWithoutInput(team, sandbox, root, '/fast', 'dialog_pending')
      await rpc(kernel, 'node.keys', {
        task_id: team.task.id,
        target: root,
        keys: ['down', 'enter'],
      })
      await waitFor(
        () => eventsOf(sandbox, root, 'picker_answer').length === 1,
        'claude picker answer'
      )
      expect(eventsOf(sandbox, root, 'picker_answer')[0]).toMatchObject({
        via: 'enter',
        choice: 'sonnet-x',
      })
      expect(linesOf(sandbox, kimi.id)).toEqual(['/model k2-pro', '/status'])
      expect(linesOf(sandbox, root)).toEqual(['/model'])
    },
    TEST_TIMEOUT_MS
  )
})
