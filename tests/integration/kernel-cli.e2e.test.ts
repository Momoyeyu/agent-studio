import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { bootstrapKernel } from '../../src/kernel/index.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const execFileAsync = promisify(execFile)
const fixturePath = resolve(import.meta.dirname, '../fixtures/fake-cli.mjs')
const tempDirs: string[] = []

const waitFor = async (predicate: () => boolean | Promise<boolean>, timeoutMs = 8000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, 80))
  }
  throw new Error('Timed out waiting for condition')
}

describe('Kernel + PTY + studio CLI end-to-end', () => {
  let kernel: Awaited<ReturnType<typeof bootstrapKernel>>
  let rootDir: string
  let prevHome: string | undefined

  beforeEach(async () => {
    const home = mkdtempSync(join(tmpdir(), 'studio-home-'))
    rootDir = mkdtempSync(join(tmpdir(), 'studio-root-'))
    tempDirs.push(home, rootDir)
    prevHome = process.env.HOME
    process.env.HOME = home
    process.env.AGENT_STUDIO_HOME = home
    kernel = await bootstrapKernel({ dbPath: ':memory:', masterToken: 'master-test-token' })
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

  const runCli = async (nodeId: string, args: string[]) => {
    const token = kernel.db.getNodeAuthToken(nodeId)!
    const { stdout } = await execFileAsync(
      process.execPath,
      [resolve(import.meta.dirname, '../../src/cli/studio.ts'), ...args],
      {
        env: {
          ...process.env,
          AGENT_STUDIO_URL: kernel.server.url,
          AGENT_STUDIO_TOKEN: token,
          AGENT_STUDIO_NODE_ID: nodeId,
        },
        timeout: 8000,
      }
    )
    return stdout
  }

  it('orchestrates multi-level recruitment, messaging, reporting, peek and restart over real PTYs', async () => {
    const project = kernel.service.createProject({ name: 'e2e', root_dir: rootDir })
    const { task, root } = await kernel.service.createTask({
      project_id: project.id,
      name: 'artifact',
      preset_id: 'fake-cli',
    })

    expect(root.name).toBe('boss')
    expect(root.role).toBe('leader')
    await waitFor(() => kernel.pty.peek(root, 20).includes('FAKE READY boss'))
    expect(kernel.pty.peek(root, 20)).not.toContain('studio-message')

    await runCli(root.id, ['recruit', '--name', '3d', '--role', 'leader', '--preset', 'fake-cli'])
    await runCli(root.id, [
      'recruit',
      '--name',
      '3d-worker',
      '--parent',
      '@3d',
      '--preset',
      'fake-cli',
    ])

    const nodes = kernel.db.listNodes(task.id)
    const leader = nodes.find((n) => n.name === '3d')!
    const worker = nodes.find((n) => n.name === '3d-worker')!
    expect(leader.role).toBe('leader')
    expect(worker.parent_id).toBe(leader.id)

    await waitFor(() => kernel.pty.peek(worker, 20).includes('FAKE READY 3d-worker'))

    const sendResult = await runCli(root.id, ['send', '@3d-worker', 'implement the 3d scene'])
    try {
      await waitFor(() =>
        kernel.pty.peek(worker, 40).includes('ECHO[3d-worker] <studio-message from="boss"')
      )
    } catch (err) {
      console.error('SEND RESULT:', sendResult)
      console.error('WORKER PEEK:\n', kernel.pty.peek(worker, 60))
      throw err
    }
    expect(kernel.pty.peek(worker, 30)).toContain('implement the 3d scene')

    kernel.pty.writeInput(worker.id, 'RUN: report Done: 3d scene ready\r')
    await waitFor(() => kernel.pty.peek(leader, 40).includes('Done: 3d scene ready'))
    expect(kernel.pty.peek(leader, 40)).toContain('kind="report"')

    kernel.pty.writeInput(worker.id, `RUN: send @${root.id} Cross-layer sync from worker\r`)
    await waitFor(() => kernel.pty.peek(root, 40).includes('Cross-layer sync from worker'))
    expect(kernel.pty.peek(root, 40)).toContain('from="3d-worker"')

    const peekOut = await runCli(root.id, ['peek', '@3d-worker', '--lines', '20'])
    expect(peekOut).toContain('3d scene')

    const statusJson = JSON.parse(
      await runCli(leader.id, ['status', 'children', '--json'])
    ) as AgentNode[]
    expect(statusJson).toHaveLength(1)
    expect(statusJson[0]!.id).toBe(worker.id)

    await expect(runCli(root.id, ['delete', '3d'])).rejects.toThrow(/child nodes/)

    const offsetBeforeRestart = kernel.pty.getSnapshotWithOffset(worker).total_chars
    const restarted = await kernel.service.restartNode(task.id, '@3d-worker', root.id)
    expect(['starting', 'idle', 'running']).toContain(restarted.status)
    await waitFor(() => kernel.pty.getSnapshotWithOffset(worker).total_chars > offsetBeforeRestart)
    expect(kernel.pty.getSnapshotWithOffset(worker).data).toContain('FAKE READY 3d-worker')

    const treeOut = await runCli(root.id, ['tree'])
    expect(treeOut).toContain('3d')
    expect(treeOut).toContain('3d-worker')

    await runCli(root.id, ['recruit', '--name', 'review', '--preset', 'fake-cli'])
    await runCli(root.id, ['move', '@3d-worker', '--parent', '@review'])
    const movedWhoami = JSON.parse(await runCli(worker.id, ['whoami', '--json'])) as {
      node: AgentNode
      parent: { id: string; name: string } | null
    }
    expect(movedWhoami.parent?.name).toBe('review')
    expect(kernel.db.listNodes(task.id).find((n) => n.name === 'review')?.role).toBe('leader')
    expect(kernel.db.listNodes(task.id).find((n) => n.name === '3d')?.role).toBe('worker')

    const manifest = JSON.parse(
      readFileSync(join(rootDir, '.agent-studio', 'tasks', task.id, 'task.json'), 'utf8')
    ) as { nodes: Array<{ name: string; parent_id: string | null; role: string }> }
    const reviewManifest = manifest.nodes.find((n) => n.name === 'review')
    const workerManifest = manifest.nodes.find((n) => n.name === '3d-worker')
    expect(reviewManifest?.role).toBe('leader')
    expect(workerManifest?.parent_id).toBe(
      kernel.db.listNodes(task.id).find((n) => n.name === 'review')?.id
    )

    await runCli(root.id, ['delete', 'review', '--recursive'])
    await runCli(root.id, ['delete', '3d'])
    expect(kernel.db.listNodes(task.id).map((n) => n.name)).toEqual(['boss'])
  })

  it('serves per-preset model discovery over preset.models RPC', async () => {
    kernel.service.upsertPreset({
      id: 'byok-codex',
      base_preset_id: 'codex',
      display_name: 'BYOK Codex',
      command: 'codex',
      env: { OPENAI_MODEL: 'gateway/custom-model' },
    })
    const res = await fetch(`${kernel.server.url}/rpc/preset.models`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer master-test-token',
      },
      body: JSON.stringify({ id: 'byok-codex' }),
    })
    const payload = (await res.json()) as {
      ok: boolean
      data: { models: Array<{ id: string; source: string }>; default_model: string | null }
    }
    expect(payload.ok).toBe(true)
    expect(payload.data.default_model).toBe('gateway/custom-model')
    expect(payload.data.models[0]).toEqual({ id: 'gateway/custom-model', source: 'config' })
    expect(
      payload.data.models.some((m) => m.id === 'gpt-5.3-codex' && m.source === 'builtin')
    ).toBe(true)
  })

  it('heals drifted stopped DB status when startNode is called on an already-live PTY', async () => {
    const project = kernel.service.createProject({ name: 'heal', root_dir: rootDir })
    const { task, root } = await kernel.service.createTask({
      project_id: project.id,
      name: 'heal-task',
      preset_id: 'fake-cli',
    })
    await waitFor(() => kernel.pty.peek(root, 20).includes('FAKE READY boss'))

    // Simulate external DB status drift while PTY process is still alive.
    kernel.db.updateNode(root.id, { status: 'stopped' })
    expect(kernel.db.getNode(root.id)?.status).toBe('stopped')

    const started = await kernel.service.startNode(task.id, root.id)
    expect(['running', 'idle']).toContain(started.status)
    expect(kernel.db.getNode(root.id)?.status).toBe(started.status)
  })

  it('defers incoming agent messages while the user is typing or composing IME input', async () => {
    const project = kernel.service.createProject({ name: 'typing-guard', root_dir: rootDir })
    const { task, root } = await kernel.service.createTask({
      project_id: project.id,
      name: 'no-interrupt',
      preset_id: 'fake-cli',
    })
    await waitFor(() => kernel.pty.peek(root, 20).includes('FAKE READY boss'))
    const worker = await kernel.service.recruit(
      { task_id: task.id, parent_id: root.id, name: 'worker-1', preset_id: 'fake-cli' },
      root.id
    )
    await waitFor(() => kernel.pty.peek(worker, 20).includes('FAKE READY worker-1'))

    // 1. User begins typing a prompt (without hitting Enter yet)
    kernel.pty.writeInput(root.id, 'my half typed ')
    expect(kernel.pty.isUserTyping(root.id)).toBe(true)

    // 2. Worker sends a report -> must queue cleanly instead of injecting into the user's draft!
    const sendRes = JSON.parse(
      await runCli(worker.id, ['report', 'Worker finished report', '--json'])
    ) as Array<{ delivery: string; reason?: string }>
    expect(sendRes[0]?.delivery).toBe('queued')
    expect(sendRes[0]?.reason).toBe('user_typing')

    await new Promise((r) => setTimeout(r, 350))
    expect(kernel.pty.peek(root, 40)).not.toContain('Worker finished report')
    expect(kernel.pty.getDeferredPromptCount(root.id)).toBe(1)

    // 3. User finishes typing and presses Enter -> user prompt runs intact, THEN queued message flushes!
    kernel.pty.writeInput(root.id, 'human prompt\r')
    await waitFor(() => kernel.pty.peek(root, 40).includes('ECHO[boss] my half typed human prompt'))
    await waitFor(() => kernel.pty.peek(root, 40).includes('Worker finished report'))
    expect(kernel.pty.getDeferredPromptCount(root.id)).toBe(0)

    // Verify user prompt line was NOT polluted by <studio-message>
    const tail = kernel.pty.peek(root, 60)
    expect(tail).toContain('ECHO[boss] my half typed human prompt')
    expect(tail).not.toContain('my half typed human prompt<studio-message')

    // 4. Verify IME composition guard before any characters are committed
    kernel.pty.setUserComposing(root.id, true)
    expect(kernel.pty.isUserTyping(root.id)).toBe(true)
    const imeRes = JSON.parse(
      await runCli(worker.id, ['report', 'During IME pre-edit', '--json'])
    ) as Array<{ delivery: string; reason?: string }>
    expect(imeRes[0]?.delivery).toBe('queued')
    expect(imeRes[0]?.reason).toBe('user_typing')
    expect(kernel.pty.peek(root, 40)).not.toContain('During IME pre-edit')

    kernel.pty.setUserComposing(root.id, false)
    await waitFor(() => kernel.pty.peek(root, 40).includes('During IME pre-edit'))
  })
})
