import { execFile } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { bootstrapKernel } from '../../src/kernel/index.ts'
import { resolveTaskStorageDir } from '../../src/kernel/paths.ts'
import type { AgentNode, HandoffNodeResult } from '../../src/shared/types.ts'

const execFileAsync = promisify(execFile)
const fixturePath = resolve(import.meta.dirname, '../fixtures/fake-cli.mjs')
const studioCliPath = resolve(import.meta.dirname, '../../src/cli/studio.ts')
const tempDirs: string[] = []

const waitFor = async (predicate: () => boolean | Promise<boolean>, timeoutMs = 8000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('Timed out waiting for condition')
}

describe('Agent-initiated handoff & switch (studio handoff / studio switch)', () => {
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
    kernel.service.upsertPreset({
      id: 'fake-cli-b',
      display_name: 'Fake CLI B',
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
    const token = kernel.db.getNodeAuthToken(nodeId) ?? 'missing-token'
    const { stdout } = await execFileAsync(process.execPath, [studioCliPath, ...args], {
      env: {
        ...process.env,
        AGENT_STUDIO_URL: kernel.server.url,
        AGENT_STUDIO_TOKEN: token,
        AGENT_STUDIO_NODE_ID: nodeId,
      },
      timeout: 8000,
    })
    return stdout
  }

  const createTeam = async () => {
    const project = kernel.service.createProject({ name: 'handoff-e2e', root_dir: rootDir })
    const { task, root } = await kernel.service.createTask({
      project_id: project.id,
      name: 'agent-handoff',
      root_name: 'boss',
      preset_id: 'fake-cli',
    })
    await waitFor(() => kernel.pty.peek(root, 20).includes('FAKE READY boss'))
    return { task, root }
  }

  const readPid = async (node: AgentNode) => {
    kernel.pty.writeInput(node.id, 'PIDINFO\r')
    await waitFor(() => /PIDINFO \d+/.test(kernel.pty.peek(node, 30)))
    const match = /PIDINFO (\d+)/.exec(kernel.pty.peek(node, 30))
    expect(match).toBeTruthy()
    return Number(match?.[1])
  }

  it('runs studio handoff on self: writes handoff.md, spawns a new PTY process, and delivers the handoff prompt', async () => {
    const { task, root } = await createTeam()
    const worker = await kernel.service.recruit(
      { task_id: task.id, parent_id: root.id, name: 'worker-a', preset_id: 'fake-cli' },
      root.id
    )
    await waitFor(() => kernel.pty.peek(worker, 20).includes('FAKE READY worker-a'))
    kernel.pty.writeInput(worker.id, 'continue\r')
    await waitFor(() => kernel.pty.peek(worker, 20).includes('CONTINUE[worker-a] 1'))
    const oldPid = await readPid(worker)

    const stdout = await runCli(worker.id, [
      'handoff',
      '--preset',
      'fake-cli-b',
      '--mode',
      'default',
      '--note',
      'context nearly full; finish unit tests next',
      '--json',
    ])
    const result = JSON.parse(stdout) as HandoffNodeResult
    expect(result.handoff_queued).toBe(true)
    expect(result.node.id).toBe(worker.id)
    expect(result.node.preset_id).toBe('fake-cli-b')
    const handoffFile = result.handoff_file ?? ''
    expect(handoffFile).toBeTruthy()
    expect(existsSync(handoffFile)).toBe(true)
    expect(handoffFile).toContain(join(resolveTaskStorageDir(task), 'handoffs'))
    expect(handoffFile.endsWith('handoff.md')).toBe(true)
    const handoffMd = readFileSync(handoffFile, 'utf8')
    expect(handoffMd).toContain('context nearly full; finish unit tests next')
    expect(handoffMd).toContain('worker-a')
    expect(handoffMd).toContain('Fake CLI → Fake CLI B')

    const summaryLine = result.handoff_state?.prompt
      .split('\n')
      .find((line) => line.startsWith('Brief if needed: `'))
    expect(summaryLine).toBeTruthy()
    const summaryPath = summaryLine?.slice('Brief if needed: `'.length, -1) ?? ''
    expect(summaryPath).not.toContain('\\')
    expect(realpathSync(resolve(rootDir, summaryPath))).toBe(realpathSync(handoffFile))

    await waitFor(() => {
      const screen = kernel.pty.getHistory(worker)
      return screen.includes('FAKE READY worker-a') && screen.includes('[Agent Studio handoff]')
    }, 10000)
    const screen = kernel.pty.getHistory(worker)
    expect(screen).toContain('handoff.md')
    expect(screen).toContain('context nearly full; finish unit tests next')
    expect(screen).toContain('hand off again')

    const newPid = await readPid(worker)
    expect(newPid).not.toBe(oldPid)

    await waitFor(
      () =>
        kernel.service.snapshot().handoffs?.find((h) => h.node_id === worker.id)?.status ===
        'delivered',
      10000
    )
  })

  it('lets a leader hand off a descendant via studio switch (default handoff) or bare-switch with --no-handoff', async () => {
    const { task, root } = await createTeam()
    const worker = await kernel.service.recruit(
      { task_id: task.id, parent_id: root.id, name: 'worker-a', preset_id: 'fake-cli' },
      root.id
    )
    await waitFor(() => kernel.pty.peek(worker, 20).includes('FAKE READY worker-a'))
    const oldPid = await readPid(worker)

    const stdout = await runCli(root.id, [
      'switch',
      '@worker-a',
      '--preset',
      'fake-cli-b',
      '--note',
      'switching CLI to unblock you',
    ])
    expect(stdout).toContain(`Handoff started for worker-a (${worker.id}) -> preset=fake-cli-b`)
    const handoffFile = /handoff_file=(.+)/.exec(stdout)?.[1]?.trim() ?? ''
    expect(handoffFile).toBeTruthy()
    expect(existsSync(handoffFile)).toBe(true)
    expect(readFileSync(handoffFile, 'utf8')).toContain('switching CLI to unblock you')

    await waitFor(
      () =>
        kernel.pty.peek(worker, 60).includes('FAKE READY worker-a') &&
        kernel.pty.getHistory(worker).includes('switching CLI to unblock you'),
      10000
    )
    expect(kernel.db.getNode(worker.id)?.preset_id).toBe('fake-cli-b')
    expect(await readPid(worker)).not.toBe(oldPid)

    const bareStdout = await runCli(root.id, [
      'switch',
      '@worker-a',
      '--preset',
      'fake-cli',
      '--no-handoff',
      '--json',
    ])
    const bare = JSON.parse(bareStdout) as HandoffNodeResult
    expect(bare.handoff_queued).toBe(false)
    expect(bare.handoff_file).toBeNull()
    expect(bare.node.preset_id).toBe('fake-cli')
    await waitFor(() => kernel.pty.peek(worker, 20).includes('FAKE READY worker-a'))
    const handoffMessages = kernel.db
      .listMessages(task.id, worker.id)
      .filter((m) => m.body.includes('[Agent Studio handoff]'))
    expect(handoffMessages).toHaveLength(1)
  })

  it('rejects subordinates switching ancestors, root, siblings, or bare-switching themselves', async () => {
    const { task, root } = await createTeam()
    const lead = await kernel.service.recruit(
      { task_id: task.id, parent_id: root.id, name: 'sub-lead', preset_id: 'fake-cli' },
      root.id
    )
    const sibling = await kernel.service.recruit(
      { task_id: task.id, parent_id: root.id, name: 'sibling', preset_id: 'fake-cli' },
      root.id
    )
    const worker = await kernel.service.recruit(
      { task_id: task.id, parent_id: lead.id, name: 'leaf-worker', preset_id: 'fake-cli' },
      lead.id
    )
    await waitFor(() => kernel.pty.peek(worker, 20).includes('FAKE READY leaf-worker'))

    await expect(runCli(worker.id, ['switch', '@sub-lead'])).rejects.toThrow(/Permission denied/)
    await expect(runCli(worker.id, ['switch', 'parent'])).rejects.toThrow(/Permission denied/)
    await expect(runCli(worker.id, ['switch', '@boss'])).rejects.toThrow(/Permission denied/)
    await expect(runCli(worker.id, ['switch', '@sibling'])).rejects.toThrow(/Permission denied/)
    await expect(runCli(lead.id, ['switch', '@sibling'])).rejects.toThrow(/Permission denied/)
    await expect(runCli(worker.id, ['switch', 'self', '--no-handoff'])).rejects.toThrow(
      /without handoff/
    )
    await expect(runCli(worker.id, ['handoff', '--no-handoff'])).rejects.toThrow(
      /--no-handoff is not supported/
    )

    for (const node of [root, lead, sibling, worker]) {
      expect(kernel.pty.isLive(node.id)).toBe(true)
      expect(kernel.db.getNode(node.id)?.preset_id).toBe('fake-cli')
    }
  })

  it('enforces a 30s cooldown on repeated agent-initiated handoffs for the same node while allowing master overrides', async () => {
    const { task, root } = await createTeam()
    const worker = await kernel.service.recruit(
      { task_id: task.id, parent_id: root.id, name: 'worker-a', preset_id: 'fake-cli' },
      root.id
    )
    await waitFor(() => kernel.pty.peek(worker, 20).includes('FAKE READY worker-a'))

    const first = JSON.parse(await runCli(worker.id, ['handoff', '--json'])) as HandoffNodeResult
    expect(first.handoff_queued).toBe(true)
    await waitFor(
      () =>
        kernel.service.snapshot().handoffs?.find((h) => h.node_id === worker.id)?.status ===
        'delivered',
      10000
    )

    await expect(runCli(worker.id, ['handoff'])).rejects.toThrow(/Handoff cooldown.*Retry in/i)
    await expect(runCli(root.id, ['switch', '@worker-a'])).rejects.toThrow(/Handoff cooldown/i)

    const res = await fetch(`${kernel.server.url}/rpc/node.switch`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer master-test-token',
      },
      body: JSON.stringify({
        task_id: task.id,
        target: worker.id,
        preset_id: 'fake-cli-b',
        handoff: true,
      }),
    })
    const payload = (await res.json()) as { ok: boolean; data: HandoffNodeResult }
    expect(res.ok).toBe(true)
    expect(payload.ok).toBe(true)
    expect(payload.data.handoff_queued).toBe(true)
    const latest = readFileSync(payload.data.handoff_file!, 'utf8')
    expect(latest).toContain(first.handoff_file!.replaceAll('\\', '/'))
    expect(latest).not.toContain('[Agent Studio handoff]')
    expect(latest).not.toContain('> Latest user:')
    expect(first.handoff_file).not.toBe(payload.data.handoff_file)
  })

  it('keeps the oldest assignment and latest request despite report noise and a legacy handoff', async () => {
    const { task, root } = await createTeam()
    const worker = await kernel.service.recruit(
      { task_id: task.id, parent_id: root.id, name: 'worker-a', preset_id: 'fake-cli' },
      root.id
    )
    await waitFor(() => kernel.pty.peek(worker, 20).includes('FAKE READY worker-a'))
    const message = (kind: 'send' | 'report' | 'system', body: string) => {
      const saved = kernel.db.insertMessage({
        task_id: task.id,
        from_node_id: kind === 'system' ? null : root.id,
        to_node_id: worker.id,
        kind,
        body,
      })
      kernel.db.setMessageDelivery(saved.id, 'delivered')
    }
    message('send', 'Original assignment: verify the local app. Keep user settings.')
    message(
      'system',
      '[Agent Studio 会话接力]\n- 交接摘要：`handoffs/earlier/handoff.md`\nOld note must not become a request.'
    )
    message('send', 'New priority: verify the tests. Wait for approval.')
    for (let n = 0; n < 65; n++) message('report', `Status report ${n}`)
    message('system', 'Housekeeping should not be promoted.')
    const result = JSON.parse(
      await runCli(root.id, ['switch', '@worker-a', '--json'])
    ) as HandoffNodeResult
    const brief = readFileSync(result.handoff_file!, 'utf8')
    expect(brief).toContain('Original assignment')
    expect(brief).toContain('New priority')
    expect(brief).toContain('Status report 64')
    expect(brief).toContain('Team report from boss')
    expect(brief).toContain('handoffs/earlier/handoff.md')
    expect(brief).toContain('Parent: boss')
    expect(brief).not.toMatch(/Housekeeping|Old note|Latest user:|Status report 1\b/)
    expect(result.handoff_state?.prompt).toContain('New priority')
    await waitFor(() => kernel.pty.getHistory(worker).includes('New priority'))
  })

  it('delivers the English fallback with context when the artifact directory cannot be created', async () => {
    const { root, task } = await createTeam()
    const target = join(resolveTaskStorageDir(task), 'handoffs')
    rmdirSync(target)
    writeFileSync(target, 'existing file')
    const result = JSON.parse(
      await runCli(root.id, ['handoff', '--note', 'Scope: verify the smoke test only.', '--json'])
    ) as HandoffNodeResult
    expect(result.handoff_file).toBeNull()
    const prompt = result.handoff_state!.prompt
    expect(prompt).toContain('Scope: verify the smoke test only.')
    expect(prompt).toContain('Terminal tail:')
    expect(prompt).not.toContain('Brief if needed:')
    expect(Buffer.byteLength(prompt.replace(/\n+/g, '  '))).toBeLessThan(1024)
    await waitFor(() => kernel.pty.getHistory(root).includes('Scope: verify the smoke test only.'))
  })

  it('politely rejects handoff on a brand-new node with no history without arming the cooldown', async () => {
    const { root } = await createTeam()
    await runCli(root.id, [
      'recruit',
      '--name',
      'fresh-worker',
      '--preset',
      'fake-cli',
      '--no-start',
    ])
    const fresh = kernel.db.listNodes(root.task_id).find((n) => n.name === 'fresh-worker')
    expect(fresh?.status).toBe('stopped')
    if (!fresh) throw new Error('fresh-worker was not recruited')

    await expect(runCli(root.id, ['switch', '@fresh-worker'])).rejects.toThrow(
      /尚无历史会话、运行日志或消息/
    )
    await expect(runCli(fresh.id, ['handoff'])).rejects.toThrow(/尚无历史会话、运行日志或消息/)
    expect(kernel.db.getNode(fresh.id)?.status).toBe('stopped')
    expect(kernel.pty.isLive(fresh.id)).toBe(false)

    await runCli(root.id, ['start', '@fresh-worker'])
    await waitFor(() => kernel.pty.peek(fresh, 20).includes('FAKE READY fresh-worker'))

    const handedOff = JSON.parse(await runCli(fresh.id, ['handoff', '--json'])) as HandoffNodeResult
    expect(handedOff.handoff_queued).toBe(true)
    expect(existsSync(handedOff.handoff_file ?? '')).toBe(true)
  })
})
