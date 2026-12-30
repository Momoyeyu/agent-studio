import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseArgs } from '../../src/cli/args.ts'
import { COMMANDS } from '../../src/cli/commands/index.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { getHandoffContext } from '../../src/kernel/handoff-context.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'

const rpcMock = vi.hoisted(() => vi.fn())
vi.mock('../../src/cli/client.ts', () => ({ rpc: rpcMock }))

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  rpcMock.mockReset()
  vi.restoreAllMocks()
})

const createHarness = () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'studio-msg-keep-'))
  tempDirs.push(rootDir)
  const db = new StudioDb(':memory:')
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  pty.start = async () => {}
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: () => {},
    presets: () => {},
  })
  const project = service.createProject({ name: 'msg-keep', root_dir: rootDir })
  return { db, service, project }
}

const countRows = (db: StudioDb, taskId: string): number =>
  Number(
    (
      db.prepare('SELECT COUNT(*) AS total FROM messages WHERE task_id = ?').get(taskId) as
        | { total: number }
        | undefined
    )?.total ?? 0
  )

describe('node deletion preserves message history', () => {
  it('keeps every bidirectional and user message when deleting a leaf node', async () => {
    const { db, service, project } = createHarness()
    try {
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'keep-leaf',
        preset_id: 'claude',
      })
      const worker = await service.recruit(
        { task_id: task.id, parent_id: root.id, name: 'worker', preset_id: 'claude' },
        root.id
      )
      const peer = await service.recruit(
        { task_id: task.id, parent_id: root.id, name: 'peer', preset_id: 'claude' },
        root.id
      )

      const toWorker = db.insertMessage({
        task_id: task.id,
        from_node_id: root.id,
        to_node_id: worker.id,
        kind: 'send',
        body: 'implement the parser',
      })
      const fromWorker = db.insertMessage({
        task_id: task.id,
        from_node_id: worker.id,
        to_node_id: root.id,
        kind: 'report',
        body: 'parser done',
      })
      const userToWorker = db.insertMessage({
        task_id: task.id,
        from_node_id: null,
        to_node_id: worker.id,
        kind: 'user',
        body: 'please also add tests',
      })
      const workerToPeer = db.insertMessage({
        task_id: task.id,
        from_node_id: worker.id,
        to_node_id: peer.id,
        kind: 'send',
        body: 'review the parser',
      })
      const unrelated = db.insertMessage({
        task_id: task.id,
        from_node_id: root.id,
        to_node_id: peer.id,
        kind: 'send',
        body: 'unrelated work',
      })
      service.createUserReport({ node_id: worker.id, title: 'Done', body: 'parser shipped' })

      const result = await service.deleteNode(task.id, worker.id)

      expect(result.deleted_ids).toEqual([worker.id])
      expect(result.preserved_messages).toBe(4)
      expect(countRows(db, task.id)).toBe(5)
      expect(db.getNode(worker.id)).toBeUndefined()

      const survivingIds = new Set(db.listNodes(task.id).map((n) => n.id))
      expect(survivingIds).toEqual(new Set([root.id, peer.id]))
      expect(db.getNode(root.id)?.role).toBe('leader')

      const rootInbox = service.inbox(task.id, root.id)
      expect(rootInbox.map((m) => m.id)).toContain(fromWorker.id)
      expect(rootInbox.find((m) => m.id === fromWorker.id)?.from_node_id).toBe(worker.id)

      const peerInbox = service.inbox(task.id, peer.id)
      expect(peerInbox.map((m) => m.id)).toEqual(
        expect.arrayContaining([workerToPeer.id, unrelated.id])
      )
      expect(peerInbox.find((m) => m.id === workerToPeer.id)?.from_node_id).toBe(worker.id)

      const deletedInbox = db.listMessages(task.id, worker.id).map((m) => m.id)
      expect(deletedInbox).toEqual(expect.arrayContaining([toWorker.id, userToWorker.id]))

      const reports = db.listUserReports(task.id)
      expect(reports.some((r) => r.title === 'Done')).toBe(true)
    } finally {
      db.close()
    }
  })

  it('keeps intra-subtree messages and counts the whole subtree on --recursive delete', async () => {
    const { db, service, project } = createHarness()
    try {
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'keep-subtree',
        preset_id: 'claude',
      })
      const lead = await service.recruit(
        { task_id: task.id, parent_id: root.id, name: 'lead', preset_id: 'claude' },
        root.id
      )
      const child = await service.recruit(
        { task_id: task.id, parent_id: lead.id, name: 'child', preset_id: 'claude' },
        lead.id
      )
      const bystander = await service.recruit(
        { task_id: task.id, parent_id: root.id, name: 'bystander', preset_id: 'claude' },
        root.id
      )

      db.insertMessage({
        task_id: task.id,
        from_node_id: lead.id,
        to_node_id: child.id,
        kind: 'send',
        body: 'intra-subtree assignment',
      })
      db.insertMessage({
        task_id: task.id,
        from_node_id: child.id,
        to_node_id: root.id,
        kind: 'report',
        body: 'subtree report to root',
      })
      const kept = db.insertMessage({
        task_id: task.id,
        from_node_id: root.id,
        to_node_id: bystander.id,
        kind: 'send',
        body: 'bystander work',
      })

      const result = await service.deleteNode(task.id, lead.id, { recursive: true })

      expect(new Set(result.deleted_ids)).toEqual(new Set([lead.id, child.id]))
      expect(result.preserved_messages).toBe(2)
      expect(countRows(db, task.id)).toBe(3)
      const remainingIds = db.listNodes(task.id).map((n) => n.id)
      expect(remainingIds.sort()).toEqual([root.id, bystander.id].sort())
      expect(service.inbox(task.id, bystander.id).map((m) => m.id)).toEqual([kept.id])
      expect(service.inbox(task.id, root.id).map((m) => m.body)).toContain('subtree report to root')
    } finally {
      db.close()
    }
  })

  it('reports zero preserved messages for a node without history', async () => {
    const { db, service, project } = createHarness()
    try {
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'keep-empty',
        preset_id: 'claude',
      })
      const quiet = await service.recruit(
        { task_id: task.id, parent_id: root.id, name: 'quiet', preset_id: 'claude' },
        root.id
      )
      const result = await service.deleteNode(task.id, quiet.id)
      expect(result).toEqual({ deleted_ids: [quiet.id], preserved_messages: 0 })
    } finally {
      db.close()
    }
  })

  it('renders a deleted sender gracefully in handoff context', async () => {
    const { db, service, project } = createHarness()
    try {
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'keep-handoff',
        preset_id: 'claude',
      })
      const author = await service.recruit(
        { task_id: task.id, parent_id: root.id, name: 'author', preset_id: 'claude' },
        root.id
      )
      db.insertMessage({
        task_id: task.id,
        from_node_id: author.id,
        to_node_id: root.id,
        kind: 'send',
        body: 'Ship the parser fix and report back.',
      })
      await service.deleteNode(task.id, author.id)

      const context = getHandoffContext(db, root, root.cwd, null)
      expect(context.studio?.map((turn) => turn.from)).toContain(`Agent (${author.id})`)
    } finally {
      db.close()
    }
  })

  it('preserves messages through StudioDb.deleteNode and still cascades on task delete', async () => {
    const { db, service, project } = createHarness()
    try {
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'keep-db',
        preset_id: 'claude',
      })
      const worker = await service.recruit(
        { task_id: task.id, parent_id: root.id, name: 'worker', preset_id: 'claude' },
        root.id
      )
      db.insertMessage({
        task_id: task.id,
        from_node_id: worker.id,
        to_node_id: root.id,
        kind: 'report',
        body: 'direct db delete',
      })

      db.deleteNode(worker.id)
      expect(countRows(db, task.id)).toBe(1)
      expect(db.listMessages(task.id, root.id)[0]?.from_node_id).toBe(worker.id)

      await service.deleteTask(task.id)
      expect(countRows(db, task.id)).toBe(0)
    } finally {
      db.close()
    }
  })
})

describe('studio delete warning', () => {
  const runDelete = async (argv: string[]) => {
    const args = parseArgs(argv)
    const handler = COMMANDS[args.command]
    if (!handler) throw new Error(`Unknown command "${args.command}"`)
    const stdout: string[] = []
    const stderr: string[] = []
    vi.spyOn(console, 'log').mockImplementation((line: string) => {
      stdout.push(line)
    })
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr.push(String(chunk))
      return true
    })
    const json = args.flags.json === true
    await handler({
      ...args,
      out: (data, human) => {
        if (json) console.log(JSON.stringify(data, null, 2))
        else human()
      },
    })
    return { stdout: stdout.join('\n'), stderr: stderr.join('') }
  }

  it('warns on stderr without prompting or polluting stdout', async () => {
    rpcMock.mockResolvedValue({ deleted_ids: ['n-1', 'n-2'], preserved_messages: 3 })
    const { stdout, stderr } = await runDelete(['delete', '@lead', '--recursive'])

    expect(rpcMock).toHaveBeenCalledWith('node.delete', { target: '@lead', recursive: true })
    expect(stderr).toBe(
      'Warning: 3 messages involving the deleted node(s) were preserved in task history.\n'
    )
    expect(JSON.parse(stdout)).toEqual({ deleted_ids: ['n-1', 'n-2'], preserved_messages: 3 })
  })

  it('uses singular copy for one preserved message', async () => {
    rpcMock.mockResolvedValue({ deleted_ids: ['n-1'], preserved_messages: 1 })
    const { stderr } = await runDelete(['delete', '@worker'])
    expect(stderr).toBe(
      'Warning: 1 message involving the deleted node(s) was preserved in task history.\n'
    )
  })

  it.each([
    { label: 'zero preserved messages', result: { deleted_ids: ['n-1'], preserved_messages: 0 } },
    { label: 'older kernel omitting the field', result: { deleted_ids: ['n-1'] } },
  ])('stays silent for $label', async ({ result }) => {
    rpcMock.mockResolvedValue(result)
    const { stdout, stderr } = await runDelete(['delete', '@quiet', '--json'])
    expect(stderr).toBe('')
    expect(JSON.parse(stdout)).toEqual(result)
  })
})
