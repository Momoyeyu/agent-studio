import { describe, expect, it } from 'vitest'
import { type CallerContext, dispatchRpc } from '../../src/kernel/control-rpc.ts'
import type { NativeCommandResult } from '../../src/shared/types.ts'
import {
  bootKernel,
  createSandbox,
  createTeam,
  desktopSend,
  eventsOf,
  expectNeverDuring,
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
const DESKTOP: CallerContext = { isMaster: true, node: null }

const inputsOf = (sandbox: Sandbox, nodeId: string) =>
  eventsOf(sandbox, nodeId, 'input').map((event) => event.data ?? '')

const expectRefused = async (
  sandbox: Sandbox,
  team: Team,
  nodeId: string,
  line: string,
  reason: string
) => {
  const inputs = inputsOf(sandbox, nodeId).length
  const lines = linesOf(sandbox, nodeId).length
  expect(await team.command(nodeId, line)).toMatchObject({ status: 'blocked', reason })
  await expectNeverDuring(() => inputsOf(sandbox, nodeId).length > inputs, 400, 'input')
  expect(linesOf(sandbox, nodeId)).toHaveLength(lines)
}

/**
 * In-process dispatch: the command passes its guards synchronously and the writer runs it on a
 * later tick, so `between` lands exactly between the dispatch and the paste.
 */
const raceCommand = (
  kernel: Kernel,
  team: Team,
  nodeId: string,
  line: string,
  between: () => void,
  ctx: CallerContext = DESKTOP
): Promise<NativeCommandResult> => {
  const pending = dispatchRpc(
    'node.nativeCommand',
    { task_id: team.task.id, target: nodeId, line },
    ctx,
    { service: kernel.service, broadcast: () => {} }
  ) as Promise<NativeCommandResult>
  between()
  return pending
}

const setup = async () => {
  const sandbox = createSandbox()
  const kernel = await bootKernel(
    sandbox,
    nativePresets(sandbox, [
      { id: 'nat-kimi-trust', brand: 'kimi', env: { FAKE_NATIVE_TRUST_DIALOG: '1' } },
    ])
  )
  const team = await createTeam(kernel, sandbox)
  const worker = await team.recruit({ name: 'worker', parent: team.rootId })
  await waitIdle(kernel, worker.id, 'worker')
  return { sandbox, kernel, team, worker }
}

// The wrapper is a POSIX shell script; Windows covers the same paths through tests/unit.
describe.skipIf(process.platform === 'win32')('native command guards on real PTYs', () => {
  it(
    'refuses busy, draft, dialog, queued, stopped and custom targets without typing',
    async () => {
      const { sandbox, kernel, team, worker } = await setup()

      await desktopSend(kernel, team, worker.id, 'BUSY 3000')
      await waitFor(
        () =>
          eventsOf(sandbox, worker.id, 'busy_start').length === 1 &&
          kernel.db.getNode(worker.id)?.status === 'running',
        'busy worker'
      )
      await expectRefused(sandbox, team, worker.id, '/fixture-hello busy', 'busy')
      await waitFor(() => eventsOf(sandbox, worker.id, 'busy_end').length === 1, 'turn end')
      expect(eventsOf(sandbox, worker.id, 'busy_input')).toEqual([])
      await waitIdle(kernel, worker.id, 'worker after turn')

      await rpc(kernel, 'chat.draftSync', { node_id: worker.id, has_draft: true })
      await expectRefused(sandbox, team, worker.id, '/fixture-hello chat', 'draft_pending')
      await rpc(kernel, 'chat.draftSync', { node_id: worker.id, has_draft: false })

      await rpc(kernel, 'terminal.input', { node_id: worker.id, data: 'half-typed' })
      await waitFor(() => inputsOf(sandbox, worker.id).includes('half-typed'), 'user typing')
      await expectRefused(sandbox, team, worker.id, '/fixture-hello typed', 'draft_pending')
      // The user's text stays where it was; nothing was merged into it.
      expect(kernel.pty.getRenderedScreen(worker.id, 40)).toContain('❯ half-typed')
      await rpc(kernel, 'terminal.input', { node_id: worker.id, data: '\u0015' })
      await waitIdle(kernel, worker.id, 'worker after clearing')

      const keys = rpc(kernel, 'node.keys', {
        task_id: team.task.id,
        target: worker.id,
        keys: ['right', 'right', 'right', 'right'],
        delay_ms: 500,
      })
      await waitFor(
        () => kernel.pty.liveNodes.get(worker.id)?.writer.hasQueuedWork === true,
        'queued keys'
      )
      const inputs = inputsOf(sandbox, worker.id).length
      expect(await team.command(worker.id, '/fixture-hello queued')).toMatchObject({
        status: 'blocked',
        reason: 'queued',
      })
      await keys
      expect(
        inputsOf(sandbox, worker.id)
          .slice(inputs)
          .every((data) => data === '\u001b[C')
      ).toBe(true)
      expect(linesOf(sandbox, worker.id)).toEqual(['BUSY 3000'])
      await waitIdle(kernel, worker.id, 'worker after the keys')
      expect(await team.command(worker.id, '/fixture-hello now')).toMatchObject({
        status: 'sent',
        evidence: ['LINE[worker]="/fixture-hello now"', 'Hello, now!'],
      })

      const trust = await team.recruit({ name: 'trust', preset_id: 'nat-kimi-trust' })
      await waitFor(
        () => kernel.service.getInteraction(trust.id)?.kind === 'trust',
        'trust dialog detected'
      )
      await expectRefused(sandbox, team, trust.id, '/swarm on', 'dialog_pending')
      // The preselected "Trust and continue" is never confirmed on anyone's behalf.
      expect(eventsOf(sandbox, trust.id, 'trust_key')).toEqual([])
      expect(eventsOf(sandbox, trust.id, 'input')).toEqual([])

      const stopped = await team.recruit({ name: 'stopped', start: false })
      expect(await team.command(stopped.id, '/fixture-hello')).toMatchObject({
        status: 'blocked',
        reason: 'not_running',
      })
      const shell = await team.recruit({ name: 'shell', startup_command: 'sh', start: false })
      expect(await team.command(shell.id, '/fixture-hello')).toMatchObject({
        status: 'blocked',
        reason: 'custom_command',
      })
      expect(eventsOf(sandbox, stopped.id)).toEqual([])
    },
    TEST_TIMEOUT_MS
  )

  it(
    'explains a race between dispatch and paste from the state it hit, and never types after it',
    async () => {
      const { sandbox, kernel, team, worker } = await setup()
      const grandchild = await team.recruit({ name: 'grandchild', parent: worker.id })
      await waitIdle(kernel, grandchild.id, 'grandchild')
      const workerNode = kernel.service.requireNode(worker.id)

      // The caller's scope changes before the paste: nothing guard-shaped explains it.
      const moved = await raceCommand(
        kernel,
        team,
        grandchild.id,
        '/fixture-hello moved',
        () => kernel.service.moveNode(team.task.id, grandchild.id, team.rootId),
        { isMaster: false, node: workerNode }
      )
      expect(moved).toMatchObject({ status: 'blocked', reason: 'stale' })

      // A user keystroke lands before the paste: the user's input wins and is reported.
      const typed = await raceCommand(kernel, team, worker.id, '/fixture-hello typed', () =>
        kernel.pty.writeInput(worker.id, 'u')
      )
      expect(typed).toMatchObject({ status: 'blocked', reason: 'draft_pending' })
      await waitFor(() => inputsOf(sandbox, worker.id).includes('u'), 'user key')
      expect(inputsOf(sandbox, worker.id).filter((data) => data.includes('\u001b[200~'))).toEqual(
        []
      )
      kernel.pty.writeInput(worker.id, '\u0015')
      await waitIdle(kernel, worker.id, 'worker after the user key')

      // The target restarts before the paste: neither process receives the command.
      const pidBefore = livePid(kernel, worker.id)
      let stopping: Promise<void> = Promise.resolve()
      const restarted = await raceCommand(kernel, team, worker.id, '/fixture-hello restart', () => {
        stopping = kernel.pty.stop(worker.id)
      })
      expect(restarted).toMatchObject({ status: 'blocked', reason: 'not_running' })
      await stopping
      await kernel.pty.start(worker.id)
      await waitIdle(kernel, worker.id, 'restarted worker')
      expect(livePid(kernel, worker.id)).not.toBe(pidBefore)

      // The process is replaced after the submit: its successor's screen is never evidence.
      const replacing = team.command(worker.id, '/fixture-hello replaced')
      await waitFor(
        () => linesOf(sandbox, worker.id).includes('/fixture-hello replaced'),
        'submitted line'
      )
      void kernel.pty.stop(worker.id)
      expect(await replacing).toMatchObject({
        status: 'sent',
        reason: 'process_replaced',
        evidence: [],
      })

      for (const id of [worker.id, grandchild.id]) {
        expect(linesOf(sandbox, id).filter((line) => /moved|typed|restart/.test(line))).toEqual([])
      }
      expect(linesOf(sandbox, worker.id)).toEqual(['/fixture-hello replaced'])
    },
    TEST_TIMEOUT_MS
  )

  it(
    'reports a deferred team send as queued and never types ahead of it',
    async () => {
      const { sandbox, kernel, team, worker } = await setup()
      kernel.pty.writeInput(worker.id, 'draft')
      await waitFor(() => inputsOf(sandbox, worker.id).includes('draft'), 'user draft')
      // A team (agent-to-agent) send to a node whose user is typing waits in the node's deferred
      // queue; direct human Chat sends fail fast instead of queueing behind the draft.
      const sent = await rpc<Array<{ delivery: string; reason?: string }>>(
        kernel,
        'message.send',
        { task_id: team.task.id, targets: [worker.id], body: 'deferred hello' },
        team.rootId
      )
      expect(sent[0]).toMatchObject({ delivery: 'queued', reason: 'user_typing' })
      expect(kernel.pty.liveNodes.get(worker.id)?.deferredPrompts).toHaveLength(1)
      await expectRefused(sandbox, team, worker.id, '/fixture-hello typing', 'draft_pending')

      // Clearing the draft releases the send shortly after; until then it is queued first.
      kernel.pty.writeInput(worker.id, '\u0015')
      const queued = await raceCommand(kernel, team, worker.id, '/fixture-hello queued', () => {})
      expect(queued).toMatchObject({ status: 'blocked', reason: 'queued' })
      await waitFor(() => linesOf(sandbox, worker.id).length > 0, 'deferred send delivered')
      await waitIdle(kernel, worker.id, 'worker after the deferred send')
      const delivered = linesOf(sandbox, worker.id)
      expect(delivered).toHaveLength(1)
      expect(delivered[0]).toContain('<studio-message')
      expect(delivered[0]).toContain('deferred hello')
      expect(inputsOf(sandbox, worker.id).join('')).not.toContain('/fixture-hello')
    },
    TEST_TIMEOUT_MS
  )
})
