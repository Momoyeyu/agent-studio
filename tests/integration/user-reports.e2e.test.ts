import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { bootstrapKernel } from '../../src/kernel/index.ts'
import type { AgentNode, UserReport } from '../../src/shared/types.ts'

const fixturePath = resolve(import.meta.dirname, '../fixtures/fake-cli.mjs')
const cliPath = resolve(import.meta.dirname, '../../src/cli/studio.ts')
const MASTER_TOKEN = 'master-test-token'
const tempDirs: string[] = []

const waitFor = async (predicate: () => boolean | Promise<boolean>, timeoutMs = 8000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('Timed out waiting for condition')
}

describe('studio report --user end-to-end', () => {
  let kernel: Awaited<ReturnType<typeof bootstrapKernel>>
  let rootDir: string
  let prevHome: string | undefined

  beforeEach(async () => {
    const home = mkdtempSync(join(tmpdir(), 'studio-reports-home-'))
    rootDir = mkdtempSync(join(tmpdir(), 'studio-reports-root-'))
    tempDirs.push(home, rootDir)
    prevHome = process.env.HOME
    process.env.HOME = home
    process.env.AGENT_STUDIO_HOME = home
    kernel = await bootstrapKernel({
      dbPath: ':memory:',
      masterToken: MASTER_TOKEN,
      autoRestore: false,
    })
    kernel.service.upsertPreset({
      id: 'fake-cli',
      display_name: 'Fake CLI',
      command: process.execPath,
      args: [fixturePath],
    })
  })

  afterEach(async () => {
    await kernel.shutdown()
    delete process.env.AGENT_STUDIO_HOME
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  const nodeToken = (nodeId: string): string => {
    const token = kernel.db.getNodeAuthToken(nodeId)
    if (!token) throw new Error(`Missing token for ${nodeId}`)
    return token
  }

  const rpcRaw = async (method: string, body: Record<string, unknown>, token = MASTER_TOKEN) => {
    const res = await fetch(`${kernel.server.url}/rpc/${method}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    })
    const json = (await res.json()) as { ok: boolean; data?: unknown; error?: string }
    return { status: res.status, ...json }
  }

  const runCli = async (nodeId: string, args: string[], stdinText?: string) => {
    const child = execFile(process.execPath, [cliPath, ...args], {
      env: {
        ...process.env,
        AGENT_STUDIO_URL: kernel.server.url,
        AGENT_STUDIO_TOKEN: nodeToken(nodeId),
        AGENT_STUDIO_NODE_ID: nodeId,
      },
      timeout: 8000,
    })
    child.stdin?.end(stdinText)
    const { stdout } = await new Promise<{ stdout: string; stderr: string }>(
      (resolveRun, rejectRun) => {
        let out = ''
        let err = ''
        child.stdout?.on('data', (chunk) => {
          out += String(chunk)
        })
        child.stderr?.on('data', (chunk) => {
          err += String(chunk)
        })
        child.once('error', rejectRun)
        child.once('close', (code) => {
          if (code === 0) resolveRun({ stdout: out, stderr: err })
          else rejectRun(new Error(err || `studio exited with ${code}`))
        })
      }
    )
    return stdout
  }

  it('lets workers, leaders, and root report to the user over real PTYs while plain report stays upstream', async () => {
    const project = kernel.service.createProject({ name: 'reports-e2e', root_dir: rootDir })
    const { task, root } = await kernel.service.createTask({
      project_id: project.id,
      name: 'user-reports',
      preset_id: 'fake-cli',
    })
    await waitFor(() => kernel.pty.peek(root, 20).includes(`FAKE READY ${root.name}`))

    await runCli(root.id, [
      'recruit',
      '--name',
      'team-lead',
      '--role',
      'leader',
      '--preset',
      'fake-cli',
    ])
    await runCli(root.id, [
      'recruit',
      '--name',
      'worker-1',
      '--parent',
      '@team-lead',
      '--preset',
      'fake-cli',
    ])
    const nodes = kernel.db.listNodes(task.id)
    const leader = nodes.find((n) => n.name === 'team-lead')
    const worker = nodes.find((n) => n.name === 'worker-1')
    if (!leader || !worker) throw new Error('Expected leader and worker nodes')
    await waitFor(() => kernel.pty.peek(worker, 20).includes('FAKE READY worker-1'))

    kernel.pty.writeInput(
      worker.id,
      'RUN: report --user --title Worker-Milestone Worker key result ready\r'
    )
    await waitFor(() => kernel.pty.peek(worker, 40).includes('RUN_OK Reported to user'))

    const afterWorker = (await rpcRaw('report.list', { taskId: task.id })).data as {
      items: UserReport[]
      lastReadAt: number | null
    }
    expect(afterWorker.lastReadAt).toBeNull()
    expect(afterWorker.items).toHaveLength(1)
    expect(afterWorker.items[0]).toMatchObject({
      task_id: task.id,
      node_id: worker.id,
      node_name: 'worker-1',
      preset_id: 'fake-cli',
      title: 'Worker-Milestone',
      body: 'Worker key result ready',
    })

    kernel.pty.writeInput(worker.id, 'RUN: report Routine progress for leader\r')
    await waitFor(() => kernel.pty.peek(leader, 40).includes('Routine progress for leader'))
    expect(kernel.pty.peek(leader, 40)).toContain('kind="report"')
    const afterPlainReport = (await rpcRaw('report.list', { taskId: task.id })).data as {
      items: UserReport[]
    }
    expect(afterPlainReport.items).toHaveLength(1)

    const leaderJson = await runCli(
      leader.id,
      ['report', '--user', '--stdin', '--json'],
      '## Milestone\n\n- Integration verified\n- Ready for user review'
    )
    const leaderReport = JSON.parse(leaderJson) as UserReport
    expect(leaderReport).toMatchObject({
      task_id: task.id,
      node_id: leader.id,
      node_name: 'team-lead',
      title: null,
      body: '## Milestone\n\n- Integration verified\n- Ready for user review',
    })

    const rootOut = await runCli(root.id, [
      'report',
      '--user',
      '--title',
      'Decision needed',
      'Please pick option A or B',
    ])
    expect(rootOut).toContain('Reported to user')
    expect(rootOut).toContain('Decision needed')

    const finalList = (await rpcRaw('report.list', { taskId: task.id })).data as {
      items: UserReport[]
    }
    expect(finalList.items.map((item) => item.node_id)).toEqual([worker.id, leader.id, root.id])
  })

  it('enforces master-only read/delete permissions and pushes low-frequency reports revision events', async () => {
    const events: Array<{ type: string; task_id?: string }> = []
    const ws = new WebSocket(
      `${kernel.server.url.replace(/^http/, 'ws')}/ws?token=${encodeURIComponent(MASTER_TOKEN)}`
    )
    await new Promise<void>((resolveOpen) => ws.once('open', () => resolveOpen()))
    ws.on('message', (raw) => {
      events.push(JSON.parse(String(raw)) as { type: string; task_id?: string })
    })

    try {
      const project = kernel.service.createProject({ name: 'perm-e2e', root_dir: rootDir })
      const { task, root } = await kernel.service.createTask({
        project_id: project.id,
        name: 'perm-task',
        preset_id: 'fake-cli',
      })
      const worker: AgentNode = await kernel.service.recruit({
        task_id: task.id,
        parent_id: root.id,
        name: 'leaf',
        preset_id: 'fake-cli',
        start: false,
      })
      const workerToken = nodeToken(worker.id)
      await kernel.pty.stop(root.id)
      await waitFor(
        () =>
          kernel.db.getNode(root.id)?.status === 'stopped' &&
          events.some(
            (e) =>
              e.type === 'nodes' &&
              (e as unknown as { nodes?: AgentNode[] }).nodes?.some((n) => n.status === 'stopped')
          )
      )
      await new Promise((r) => setTimeout(r, 50))

      events.length = 0
      const spoofed = await rpcRaw(
        'report.create',
        { node_id: root.id, title: 'Auth check', body: 'Posted with worker token' },
        workerToken
      )
      expect(spoofed.status).toBe(200)
      const created = spoofed.data as UserReport
      expect(created.node_id).toBe(worker.id)

      await waitFor(() => events.some((e) => e.type === 'reports' && e.task_id === task.id))
      expect(events).toEqual([{ type: 'reports', task_id: task.id }])

      for (const [method, body] of [
        ['report.list', { taskId: task.id }],
        ['report.delete', { reportId: created.id }],
        ['report.markRead', { taskId: task.id }],
      ] as const) {
        const denied = await rpcRaw(method, body, workerToken)
        expect(denied.status).toBe(401)
        expect(denied.error).toMatch(/permissions/i)
      }

      const readAt = created.created_at - 1
      const partial = await rpcRaw('report.markRead', { taskId: task.id, readAt })
      expect(partial.status).toBe(200)
      expect((await rpcRaw('report.list', { taskId: task.id })).data).toMatchObject({
        lastReadAt: readAt,
      })

      const marked = await rpcRaw('report.markRead', { taskId: task.id })
      expect(marked.status).toBe(200)
      const listed = (await rpcRaw('report.list', { taskId: task.id })).data as {
        items: UserReport[]
        lastReadAt: number | null
      }
      expect(listed.items).toHaveLength(1)
      expect(typeof listed.lastReadAt).toBe('number')
      expect(listed.lastReadAt ?? 0).toBeGreaterThanOrEqual(created.created_at)

      const deleted = await rpcRaw('report.delete', { reportId: created.id })
      expect(deleted.status).toBe(200)
      await waitFor(() => events.filter((e) => e.type === 'reports').length === 4)
      expect(events).toEqual(
        Array.from({ length: 4 }, () => ({ type: 'reports', task_id: task.id }))
      )
      const afterDelete = (await rpcRaw('report.list', { taskId: task.id })).data as {
        items: UserReport[]
      }
      expect(afterDelete.items).toEqual([])

      const tooLarge = await rpcRaw(
        'report.create',
        { body: 'x'.repeat(64 * 1024 + 10) },
        workerToken
      )
      expect(tooLarge.status).toBe(400)
      expect(tooLarge.error).toMatch(/too large/)
    } finally {
      ws.close()
    }
  })
})
