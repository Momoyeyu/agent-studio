import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { HandoffNodeResult, HandoffReturnResult } from '../../src/shared/types.ts'
import {
  bootKernel,
  boundSession,
  createSandbox,
  createTeam,
  eventsOf,
  expectNeverDuring,
  installNativeE2eHooks,
  type Kernel,
  launchesOf,
  linesOf,
  nextLaunch,
  rpc,
  runStudio,
  type Sandbox,
  shutdownKernel,
  waitFor,
  waitIdle,
} from './native-e2e-helpers.ts'

installNativeE2eHooks()

const TEST_TIMEOUT_MS = 120_000

/** Every file under the roots with its content hash, size and mtime (a rewrite counts too). */
const snapshotFiles = (roots: string[]): Map<string, string> => {
  const files = new Map<string, string>()
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else {
        const stat = statSync(path)
        const hash = createHash('sha256').update(readFileSync(path)).digest('hex')
        files.set(path, `${hash}:${stat.size}:${stat.mtimeMs}`)
      }
    }
  }
  for (const root of roots) walk(root)
  return files
}

const changedPaths = (before: Map<string, string>, after: Map<string, string>) =>
  [...new Set([...before.keys(), ...after.keys()])]
    .filter((path) => before.get(path) !== after.get(path))
    .sort()

/** Starts the next launch of a node through an RPC and returns its argv and env. */
const relaunch = async (
  kernel: Kernel,
  sandbox: Sandbox,
  nodeId: string,
  start: () => Promise<unknown>
) => {
  const count = launchesOf(sandbox, nodeId).length
  await start()
  return nextLaunch(kernel, sandbox, nodeId, count)
}

// The wrapper is a POSIX shell script; Windows covers the same paths through tests/unit.
describe.skipIf(process.platform === 'win32')(
  'native launch options over time on real PTYs',
  () => {
    it(
      'keeps effort and swarm across a kernel restart and restores them with a one-step return',
      async () => {
        const sandbox = createSandbox()
        let kernel = await bootKernel(sandbox)
        const team = await createTeam(kernel, sandbox, { model: 'opus-x', effort: 'high' })
        const root = team.rootId
        const kimi = (await team.recruit({ name: 'kimi', preset_id: 'nat-kimi', swarm: true })).id
        await waitIdle(kernel, kimi, 'kimi')
        const sessionA = await boundSession(kernel, sandbox, root)
        await waitIdle(kernel, root, 'root')

        await shutdownKernel(kernel)
        kernel = await bootKernel(sandbox)
        expect(kernel.pty.isLive(root)).toBe(false)
        expect(kernel.db.getNode(root)).toMatchObject({ effort: 'high', swarm: null })
        expect(kernel.db.getNode(kimi)).toMatchObject({ effort: null, swarm: true })
        const start = (target: string) => () =>
          rpc(kernel, 'node.start', { task_id: team.task.id, target })
        // The explicit model and effort both apply to every launch, fresh or resumed.
        expect((await relaunch(kernel, sandbox, root, start(root))).argv).toEqual([
          '--model',
          'opus-x',
          '--effort',
          'high',
          '--resume',
          sessionA,
        ])
        expect((await relaunch(kernel, sandbox, kimi, start(kimi))).env.KIMI_CODE_SWARM).toBe('1')

        // A handoff to another CLI starts from that CLI's options...
        let handoff: HandoffNodeResult | undefined
        const successor = await relaunch(kernel, sandbox, root, async () => {
          handoff = await rpc<HandoffNodeResult>(kernel, 'node.handoff', {
            task_id: team.task.id,
            target: root,
            handoff: true,
            preset_id: 'nat-kimi',
            swarm: true,
          })
        })
        expect(successor).toMatchObject({ argv: [], env: { KIMI_CODE_SWARM: '1' } })
        expect(kernel.db.getNode(root)).toMatchObject({
          preset_id: 'nat-kimi',
          effort: null,
          swarm: true,
        })
        await waitFor(() => linesOf(sandbox, root).length > 0, 'handoff prompt delivery')
        await waitIdle(kernel, root, 'successor')

        // ...and the one-step return brings the predecessor's session and options back.
        let returned: HandoffReturnResult | undefined
        const predecessor = await relaunch(kernel, sandbox, root, async () => {
          returned = await rpc<HandoffReturnResult>(kernel, 'node.returnHandoff', {
            task_id: team.task.id,
            target: root,
            segment_id: handoff?.handoff_state?.segment_id,
          })
        })
        expect(returned?.node).toMatchObject({
          preset_id: 'nat-claude',
          model: 'opus-x',
          effort: 'high',
          swarm: null,
          session_id: sessionA,
        })
        expect(predecessor.argv).toEqual([
          '--model',
          'opus-x',
          '--effort',
          'high',
          '--resume',
          sessionA,
        ])
        expect(predecessor.env).not.toHaveProperty('KIMI_CODE_SWARM')
        expect(eventsOf(sandbox, root, 'start').at(-1)).toMatchObject({
          session: sessionA,
          resumed: true,
        })
      },
      TEST_TIMEOUT_MS
    )

    it(
      'creates no preset aliases and writes nothing into the user or CLI homes',
      async () => {
        const sandbox = createSandbox()
        const kernel = await bootKernel(sandbox)
        const homes = [sandbox.home, sandbox.claudeDir, sandbox.codexDir, sandbox.kimiDir]
        // Studio's skill sync for the presets already ran at boot; only later writes count.
        const presetsBefore = JSON.stringify(kernel.db.listPresets())
        const filesBefore = snapshotFiles(homes)
        // Session records are the CLIs' own writes (the fixture's), never Studio's.
        const isCliRecord = (path: string) =>
          path.startsWith(`${join(sandbox.claudeDir, 'projects')}${sep}`) ||
          path.startsWith(`${join(sandbox.codexDir, 'sessions')}${sep}`)

        const team = await createTeam(kernel, sandbox, { effort: 'high' })
        const root = team.rootId
        const codex = (await team.recruit({ name: 'codex', preset_id: 'nat-codex', effort: 'low' }))
          .id
        const kimi = (await team.recruit({ name: 'kimi', preset_id: 'nat-kimi', swarm: true })).id
        for (const id of [root, codex, kimi]) await waitIdle(kernel, id)

        const command = async (target: string, line: string, extra = {}) => {
          await waitIdle(kernel, target)
          return team.command(target, line, extra)
        }
        expect(await command(root, '/effort max', { allow_persistent: true })).toMatchObject({
          status: 'applied',
        })
        expect(await command(codex, '/model gpt-fake-2 --reasoning=high')).toMatchObject({
          status: 'sent',
        })
        expect(await command(kimi, '/swarm on')).toMatchObject({ status: 'sent' })
        await waitIdle(kernel, kimi)
        await rpc(kernel, 'node.nativeCommands', {
          task_id: team.task.id,
          target: kimi,
          observe: true,
        })

        await relaunch(kernel, sandbox, root, () =>
          rpc(kernel, 'node.handoff', {
            task_id: team.task.id,
            target: root,
            handoff: true,
            effort: 'low',
          })
        )
        await relaunch(kernel, sandbox, kimi, () =>
          rpc(kernel, 'node.switch', { task_id: team.task.id, target: kimi, swarm: false })
        )
        await boundSession(kernel, sandbox, codex)
        await relaunch(kernel, sandbox, codex, () =>
          rpc(kernel, 'node.restart', { task_id: team.task.id, target: codex })
        )
        for (const id of [root, codex, kimi]) await waitIdle(kernel, id)

        expect(JSON.stringify(kernel.db.listPresets())).toBe(presetsBefore)
        const changed = changedPaths(filesBefore, snapshotFiles(homes))
        expect(changed.filter((path) => !isCliRecord(path))).toEqual([])
        // The exclusion is not vacuous: the CLIs did write their own session records meanwhile.
        expect(changed.filter(isCliRecord).length).toBeGreaterThan(0)
      },
      TEST_TIMEOUT_MS
    )

    it(
      'persists confirmed /model switches into node.model and resumes with them',
      async () => {
        const sandbox = createSandbox()
        let kernel = await bootKernel(sandbox)
        const team = await createTeam(kernel, sandbox, { model: 'opus-x' })
        const worker = (await team.recruit({ name: 'worker', preset_id: 'nat-claude' })).id
        const codex = (await team.recruit({ name: 'codex', preset_id: 'nat-codex' })).id
        for (const id of [team.rootId, worker, codex]) await waitIdle(kernel, id)
        const workerSession = await boundSession(kernel, sandbox, worker)
        const codexSession = await boundSession(kernel, sandbox, codex)

        // Real `studio command` from root: a confirmed Claude switch becomes launch authority.
        const sent = await runStudio(kernel, team.rootId, [
          'command',
          '--allow-persistent',
          '@worker',
          '/model',
          'sonnet-y',
        ])
        expect(sent.stdout.split('\n')[0]).toBe('applied /model on @worker: Set model to sonnet-y')
        await waitFor(() => kernel.db.getNode(worker)?.model === 'sonnet-y', 'claude write-back')
        expect(kernel.db.getNode(worker)).toMatchObject({
          model: 'sonnet-y',
          detected_model: 'sonnet-y',
          detected_model_source: 'session',
        })

        // A rejected Codex switch leaves follow-CLI-default (`null`) untouched.
        await waitIdle(kernel, codex)
        expect(await team.command(codex, '/model gpt-missing')).toMatchObject({
          status: 'rejected',
        })
        await waitIdle(kernel, codex)
        await expectNeverDuring(
          () => kernel.db.getNode(codex)?.model !== null,
          600,
          'rejected /model write-back'
        )

        // The header `/model` action confirms through Codex's switch notice.
        await rpc(kernel, 'node.sendModelCommand', {
          task_id: team.task.id,
          node_id: codex,
          model: 'gpt-fake-2',
        })
        await waitFor(() => kernel.db.getNode(codex)?.model === 'gpt-fake-2', 'codex write-back')

        // Warm restart and cold kernel recovery both launch with the persisted model.
        const warm = await relaunch(kernel, sandbox, worker, () =>
          rpc(kernel, 'node.restart', { task_id: team.task.id, target: worker })
        )
        expect(warm.argv).toEqual(['--model', 'sonnet-y', '--resume', workerSession])
        await shutdownKernel(kernel)
        kernel = await bootKernel(sandbox)
        const cold = await relaunch(kernel, sandbox, codex, () =>
          rpc(kernel, 'node.start', { task_id: team.task.id, target: codex })
        )
        expect(cold.argv).toEqual(['--model', 'gpt-fake-2', 'resume', codexSession])
      },
      TEST_TIMEOUT_MS
    )
  }
)
