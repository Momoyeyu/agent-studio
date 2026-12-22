import { describe, expect, it } from 'vitest'
import type { NativeCatalog } from '../../src/shared/types.ts'
import {
  bootKernel,
  codeOf,
  createSandbox,
  createTeam,
  eventsOf,
  expectNeverDuring,
  installNativeE2eHooks,
  linesOf,
  rpc,
  waitIdle,
} from './native-e2e-helpers.ts'

installNativeE2eHooks()

// The wrapper is a POSIX shell script; Windows covers the same paths through tests/unit.
describe.skipIf(process.platform === 'win32')('native command authorization on real PTYs', () => {
  it('lets agents command their descendants only, while the desktop reaches any node of the task', async () => {
    const sandbox = createSandbox()
    const kernel = await bootKernel(sandbox)
    const team = await createTeam(kernel, sandbox)
    const root = team.rootId
    const child = (await team.recruit({ name: 'child', parent: root })).id
    const grandchild = (await team.recruit({ name: 'grandchild', parent: child })).id
    const sibling = (await team.recruit({ name: 'sibling', parent: root })).id
    const other = await kernel.service.createTask({
      project_id: team.task.project_id,
      name: 'other-task',
      root_name: 'other',
      preset_id: 'nat-claude',
    })
    const otherRoot = other.root.id
    for (const id of [root, child, grandchild, sibling, otherRoot]) await waitIdle(kernel, id)

    const send = (caller: string | null, target: string, word: string, taskId = team.task.id) =>
      rpc(
        kernel,
        'node.nativeCommand',
        { task_id: taskId, target, line: `/fixture-hello ${word}` },
        caller ?? undefined
      )
    const received = (target: string, word: string) =>
      linesOf(sandbox, target).includes(`/fixture-hello ${word}`)

    const allowed: Array<[string | null, string, string]> = [
      [root, child, 'root-child'],
      [root, grandchild, 'root-grandchild'],
      [child, grandchild, 'child-grandchild'],
      [null, sibling, 'desktop-sibling'],
      [null, root, 'desktop-root'],
    ]
    for (const [caller, target, word] of allowed) {
      await waitIdle(kernel, target)
      expect(await send(caller, target, word)).toMatchObject({ node_id: target, status: 'sent' })
      expect(received(target, word)).toBe(true)
    }

    const inputs = () =>
      [root, child, grandchild, sibling, otherRoot].map(
        (id) => eventsOf(sandbox, id, 'input').length
      )
    const before = inputs()
    const denied: Array<[string | null, string, string, string, string?]> = [
      [child, child, 'self', 'native_command.permission'],
      [child, sibling, 'sibling', 'native_command.permission'],
      [child, root, 'ancestor', 'native_command.permission'],
      [grandchild, child, 'parent', 'native_command.permission'],
      // An agent's scope is its own task: another task's node does not resolve at all.
      [child, otherRoot, 'other-task', 'native_command.not_found'],
      [null, otherRoot, 'desktop-cross-task', 'native_command.not_found'],
      [otherRoot, root, 'from-other-task', 'native_command.not_found', other.task.id],
    ]
    for (const [caller, target, word, code, taskId] of denied) {
      expect(await codeOf(send(caller, target, word, taskId))).toBe(code)
    }
    await expectNeverDuring(
      () => inputs().some((count, i) => count !== before[i]),
      500,
      'input to a denied target'
    )

    expect(
      (
        kernel.db.db
          .prepare("SELECT body FROM messages WHERE body LIKE '[native-command]%' ORDER BY rowid")
          .all() as Array<{ body: string }>
      ).map((row) => row.body)
    ).toEqual([
      '[native-command] @root -> @child /fixture-hello (1 argument withheld)',
      '[native-command] @root -> @grandchild /fixture-hello (1 argument withheld)',
      '[native-command] @child -> @grandchild /fixture-hello (1 argument withheld)',
      '[native-command] desktop -> @sibling /fixture-hello (1 argument withheld)',
      '[native-command] desktop -> @root /fixture-hello (1 argument withheld)',
    ])

    // Reading a catalog is allowed on yourself; observing types into the PTY, so it is not.
    await expect(
      rpc<NativeCatalog>(kernel, 'node.nativeCommands', { target: child }, child)
    ).resolves.toMatchObject({ node_id: child, brand: 'claude' })
    expect(
      await codeOf(rpc(kernel, 'node.nativeCommands', { target: child, observe: true }, child))
    ).toBe('native_command.permission')
    expect(await codeOf(rpc(kernel, 'node.nativeCommands', { target: sibling }, child))).toBe(
      'native_command.permission'
    )
    expect(eventsOf(sandbox, child, 'palette_open')).toEqual([])
  }, 90_000)
})
