import { execFile } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { bootstrapKernel } from '../../src/kernel/index.ts'
import { resolveTaskStorageDir } from '../../src/kernel/paths.ts'
import type {
  AgentNode,
  NodeInteractionState,
  NodeKeyResult,
  TerminalSnapshot,
} from '../../src/shared/types.ts'

const require = createRequire(import.meta.url)
const { Terminal: HeadlessTerminal } =
  require('@xterm/headless') as typeof import('@xterm/headless')

const execFileAsync = promisify(execFile)
const fixturePath = resolve(import.meta.dirname, '../fixtures/fake-cli.mjs')
const tempDirs: string[] = []

const waitFor = async (predicate: () => boolean | Promise<boolean>, timeoutMs = 8000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('Timed out waiting for condition')
}

describe('Kernel + PTY + studio CLI end-to-end', () => {
  let kernel: Awaited<ReturnType<typeof bootstrapKernel>>
  let rootDir: string
  let prevHome: string | undefined
  let prevCodexHome: string | undefined

  beforeEach(async () => {
    const home = mkdtempSync(join(tmpdir(), 'studio-home-'))
    rootDir = mkdtempSync(join(tmpdir(), 'studio-root-'))
    tempDirs.push(home, rootDir)
    prevHome = process.env.HOME
    prevCodexHome = process.env.CODEX_HOME
    process.env.HOME = home
    process.env.CODEX_HOME = join(home, 'codex')
    process.env.AGENT_STUDIO_HOME = home
    kernel = await bootstrapKernel({ dbPath: ':memory:', masterToken: 'master-test-token' })
    kernel.service.upsertPreset({
      id: 'fake-cli',
      display_name: 'Fake CLI',
      command: process.execPath,
      args: [fixturePath],
    })
    kernel.service.upsertPreset({
      id: 'fake-cli-trust',
      display_name: 'Fake CLI Trust',
      command: process.execPath,
      args: [fixturePath],
      env: { FAKE_CLI_MODE: 'trust' },
    })
    kernel.service.upsertPreset({
      id: 'fake-cli-question',
      display_name: 'Fake CLI Question',
      command: process.execPath,
      args: [fixturePath],
      env: { FAKE_CLI_MODE: 'question' },
    })
  })

  afterEach(async () => {
    await kernel.shutdown()
    delete process.env.AGENT_STUDIO_HOME
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = prevCodexHome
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

  it('persists session_id passed through task.create and node.recruit RPC endpoints', async () => {
    const rpc = async <T>(
      method: string,
      body: Record<string, unknown>,
      token = 'master-test-token'
    ): Promise<T> => {
      const res = await fetch(`${kernel.server.url}/rpc/${method}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      })
      const json = (await res.json()) as { ok: boolean; data?: T; error?: string }
      if (!res.ok || !json.ok) throw new Error(json.error ?? `RPC ${method} failed`)
      return json.data as T
    }

    const sessionId = '11111111-2222-4333-8444-555555555555'
    const workerSessionId = 'session_9876543210abcdef'
    const project = await rpc<{ id: string }>('project.create', {
      name: 'rpc-session',
      root_dir: rootDir,
    })

    const created = await rpc<{ task: { id: string }; root: AgentNode }>('task.create', {
      project_id: project.id,
      name: 'rpc-root-session',
      preset_id: 'fake-cli',
      session_id: sessionId,
    })
    expect(created.root.session_id).toBe(sessionId)
    expect(kernel.db.getNode(created.root.id)?.session_id).toBe(sessionId)

    const rootToken = kernel.db.getNodeAuthToken(created.root.id) ?? 'missing-token'
    const worker = await rpc<AgentNode>(
      'node.recruit',
      {
        name: 'rpc-worker',
        preset_id: 'fake-cli',
        session_id: workerSessionId,
      },
      rootToken
    )
    expect(worker.session_id).toBe(workerSessionId)
    expect(kernel.db.getNode(worker.id)?.session_id).toBe(workerSessionId)

    const masterRecruit = await rpc<AgentNode>('node.recruit', {
      task_id: created.task.id,
      parent_id: created.root.id,
      name: 'rpc-master-worker',
      preset_id: 'fake-cli',
      session_id: sessionId,
      start: false,
    })
    expect(masterRecruit.session_id).toBe(sessionId)
    expect(kernel.db.getNode(masterRecruit.id)?.session_id).toBe(sessionId)
  })

  it('orchestrates multi-level recruitment, messaging, reporting, peek and restart over real PTYs', async () => {
    const project = kernel.service.createProject({ name: 'e2e', root_dir: rootDir })
    const { task, root } = await kernel.service.createTask({
      project_id: project.id,
      name: 'artifact',
      preset_id: 'fake-cli',
      root_name: 'boss',
    })

    expect(root.name).toBe('boss')
    expect(root.role).toBe('worker')
    await waitFor(() => kernel.pty.peek(root, 20).includes('FAKE READY boss'))
    expect(kernel.pty.peek(root, 20)).not.toContain('studio-message')

    await runCli(root.id, ['recruit', '--name', '3d', '--preset', 'fake-cli'])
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
    expect(nodes.find((n) => n.id === root.id)?.role).toBe('leader')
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
    await waitFor(() => {
      const snap = kernel.pty.getSnapshotWithOffset(worker)
      return snap.total_chars > offsetBeforeRestart && snap.data.includes('FAKE READY 3d-worker')
    })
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
      readFileSync(join(resolveTaskStorageDir(task), 'task.json'), 'utf8')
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
      root_name: 'boss',
    })
    await waitFor(() => kernel.pty.peek(root, 20).includes('FAKE READY boss'))

    // The raw output can precede the readiness transition. Start the drift
    // scenario only after this process has finished starting.
    await waitFor(() => kernel.db.getNode(root.id)?.status === 'idle', 6000)
    const live = kernel.pty.liveNodes.get(root.id)
    expect(live).toBeDefined()

    // Simulate external DB status drift while PTY process is still alive.
    kernel.db.updateNode(root.id, { status: 'stopped' })
    expect(kernel.db.getNode(root.id)?.status).toBe('stopped')

    const started = await kernel.service.startNode(task.id, root.id)
    expect(['running', 'idle']).toContain(started.status)
    expect(kernel.db.getNode(root.id)?.status).toBe(started.status)
    expect(kernel.pty.liveNodes.get(root.id)).toBe(live)
  })

  it('defers incoming agent messages while the user is typing or composing IME input', async () => {
    const project = kernel.service.createProject({ name: 'typing-guard', root_dir: rootDir })
    const { task, root } = await kernel.service.createTask({
      project_id: project.id,
      name: 'no-interrupt',
      preset_id: 'fake-cli',
      root_name: 'boss',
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

  it('fails a Chat-view send fast when the PTY holds an unsent draft, keeping the draft intact', async () => {
    const project = kernel.service.createProject({ name: 'chat-draft-guard', root_dir: rootDir })
    const { task, root } = await kernel.service.createTask({
      project_id: project.id,
      name: 'chat-draft',
      preset_id: 'fake-cli',
      root_name: 'boss',
    })
    await waitFor(() => kernel.pty.peek(root, 20).includes('FAKE READY boss'))
    await waitFor(() => kernel.pty.liveNodes.get(root.id)?.status === 'idle')

    kernel.pty.writeInput(root.id, 'half typed draft')
    await waitFor(() => kernel.pty.peek(root, 20).includes('half typed draft'))
    expect(kernel.pty.isUserTyping(root.id)).toBe(true)

    const res = await kernel.service.send({
      task_id: task.id,
      from_node_id: null,
      kind: 'user',
      targets: [root.id],
      body: 'chat view message',
    })
    expect(res[0]).toMatchObject({ delivery: 'failed', reason: 'user_typing' })
    expect(kernel.pty.getDeferredPromptCount(root.id)).toBe(0)

    await new Promise((r) => setTimeout(r, 300))
    const tail = kernel.pty.peek(root, 30)
    expect(tail).toContain('half typed draft')
    expect(tail).not.toContain('chat view message')

    kernel.pty.writeInput(root.id, '\r')
    await waitFor(() => kernel.pty.peek(root, 40).includes('ECHO[boss] half typed draft'))
    await waitFor(() => !kernel.pty.isUserTyping(root.id))
    const retry = await kernel.service.send({
      task_id: task.id,
      from_node_id: null,
      kind: 'user',
      targets: [root.id],
      body: 'chat view message',
    })
    expect(retry[0]).toMatchObject({ delivery: 'delivered' })
    await waitFor(() => kernel.pty.peek(root, 40).includes('chat view message'))
  })

  it('serves clean headless serialized snapshots for heavy >300KB alt-screen CJK TUIs, preserves SGR mouse & cursor modes, and remembers pre-start viewport size', async () => {
    const tuiScript = join(rootDir, 'heavy-tui.mjs')
    writeFileSync(
      tuiScript,
      `
const cols = process.stdout.columns || 0;
const rows = process.stdout.rows || 0;
// Enter alt-screen + SGR mouse tracking + hidden cursor + emit terminal queries
process.stdout.write('\\x1b[?1049h\\x1b[?2004h\\x1b[?1003h\\x1b[?1006h\\x1b[?25l');
process.stdout.write('\\x1b[6n\\x1b[c\\x1b]11;?\\x07');
// Flood >300KB of truecolor + CJK updates (far exceeding old 256KB ring buffer)
const line = '\\x1b[38;2;215;119;87m中文状态输出测试 Claude/Codex 渲染验证 0123456789\\x1b[0m';
for (let i = 0; i < 4500; i++) {
  process.stdout.write('\\x1b[3;1H\\x1b[2K' + line + ' #' + i);
}
// Paint final structured screen
process.stdout.write('\\x1b[1;1H\\x1b[2KSIZE=' + cols + 'x' + rows);
process.stdout.write('\\x1b[2;1H\\x1b[2K中文最终帧正常 RENDER_OK');
process.stdout.write('\\x1b[4;1H\\x1b[2KREADY_MARKER');
setInterval(() => {}, 10000);
`,
      'utf8'
    )

    kernel.service.upsertPreset({
      id: 'heavy-tui',
      display_name: 'Heavy TUI',
      command: process.execPath,
      args: [tuiScript],
    })

    const project = kernel.service.createProject({ name: 'tui-snap', root_dir: rootDir })
    const { task, root } = await kernel.service.createTask({
      project_id: project.id,
      name: 'snap-task',
      preset_id: 'fake-cli',
    })

    const worker = await kernel.service.recruit(
      {
        task_id: task.id,
        parent_id: root.id,
        name: 'tui-worker',
        preset_id: 'heavy-tui',
        start: false,
      },
      root.id
    )

    // Pre-start resize must be remembered when spawning the PTY!
    kernel.pty.resize(worker.id, 134, 38)
    await kernel.service.startNode(task.id, worker.id)
    await waitFor(() => kernel.pty.getHistory(worker).includes('READY_MARKER'), 12000)

    // Fetch snapshot over real control HTTP RPC (same path as desktop renderer)
    const res = await fetch(`${kernel.server.url}/rpc/terminal.history`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer master-test-token',
      },
      body: JSON.stringify({ node_id: worker.id }),
    })
    const payload = (await res.json()) as { ok: boolean; data: TerminalSnapshot }
    expect(payload.ok).toBe(true)
    const snap = payload.data
    expect(snap.serialized).toBe(true)
    expect(snap.cols).toBe(134)
    expect(snap.rows).toBe(38)
    expect(snap.data).not.toContain('\u001b[6n')
    expect(snap.data).not.toContain('\u001b]11;?')
    expect(snap.data).toContain('\u001b[?1049h')
    if (process.platform !== 'win32') {
      expect(snap.data).toContain('\u001b[?1003h')
      expect(snap.data).toContain('\u001b[?1006h')
    }
    expect(snap.data).toContain('\u001b[?25l')
    expect(snap.data).not.toContain('\ufffd')

    // Replay snapshot into a fresh terminal at (snap.cols, snap.rows) and verify exact screen rows
    const client = new HeadlessTerminal({
      cols: snap.cols ?? 120,
      rows: snap.rows ?? 32,
      scrollback: 5000,
      allowProposedApi: true,
    })
    try {
      await new Promise<void>((r) => client.write(snap.data, r))
      expect(client.buffer.active.type).toBe('alternate')
      expect(client.buffer.active.getLine(0)?.translateToString(true)).toBe('SIZE=134x38')
      expect(client.buffer.active.getLine(1)?.translateToString(true)).toBe(
        '中文最终帧正常 RENDER_OK'
      )
      expect(client.buffer.active.getLine(3)?.translateToString(true)).toBe('READY_MARKER')
    } finally {
      client.dispose()
    }

    // Stop worker and verify disk-log history snapshot strips queries and appends mode reset
    await kernel.pty.stop(worker.id)
    const diskSnap = await kernel.pty.getSnapshotAsync(worker)
    expect(diskSnap.serialized).toBe(false)
    expect(diskSnap.data).not.toContain('\ufffd')
    expect(diskSnap.data).not.toContain('\u001b[6n')
    expect(diskSnap.data).not.toContain('\u001b]11;?')
    expect(diskSnap.data).toContain('\u001b[?1049l')
    expect(diskSnap.data).toContain('\u001b[?1006l')
    expect(diskSnap.data).toContain('\u001b[?25h')
  })

  it('switches any node (including boss) across CLIs with optional lazy handoff and enforces same-session boundary checks', async () => {
    kernel.service.upsertPreset({
      id: 'fake-cli-b',
      display_name: 'Fake CLI B',
      command: process.execPath,
      args: [fixturePath],
    })

    const project = kernel.service.createProject({ name: 'switch-demo', root_dir: rootDir })
    const { task, root } = await kernel.service.createTask({
      project_id: project.id,
      name: 'relay-task',
      preset_id: 'fake-cli',
      root_name: 'boss',
    })
    await waitFor(() => kernel.pty.peek(root, 20).includes('FAKE READY boss'))

    const worker = await kernel.service.recruit(
      { task_id: task.id, parent_id: root.id, name: 'worker-a', preset_id: 'fake-cli' },
      root.id
    )
    await waitFor(() => kernel.pty.peek(worker, 20).includes('FAKE READY worker-a'))

    // Bind a known session ID onto boss before switching
    await kernel.service.setNodeSession(task.id, root.id, 'prev-session-1111', false)

    // 1. Boundary check: self-handoff to the exact same session ID must fail without stopping boss
    await expect(
      kernel.service.handoffNode({
        task_id: task.id,
        target: root.id,
        preset_id: 'fake-cli',
        session_id: 'prev-session-1111',
        handoff: true,
      })
    ).rejects.toThrow(/同一个会话/)
    expect(kernel.pty.isLive(root.id)).toBe(true)
    expect(kernel.db.getNode(root.id)?.preset_id).toBe('fake-cli')

    // 2. Cross-CLI switch WITH handoff on boss -> preserves id/role/root/children and injects handoff prompt
    const res = await kernel.service.handoffNode({
      task_id: task.id,
      target: root.id,
      preset_id: 'fake-cli-b',
      mode: 'full-access',
      model: 'relay-model-x',
      session_id: null,
      handoff: true,
      handoff_note: 'quota exhausted mid-task',
    })
    expect(res.handoff_queued).toBe(true)
    expect(res.previous_session_id).toBe('prev-session-1111')
    expect(res.node.id).toBe(root.id)
    expect(res.node.role).toBe('leader')
    expect(res.node.preset_id).toBe('fake-cli-b')
    expect(res.node.model).toBe('relay-model-x')
    expect(res.node.mode).toBe('full-access')
    expect(res.node.session_id).toBeNull()
    expect(kernel.db.getTask(task.id)?.root_node_id).toBe(root.id)
    expect(kernel.db.getNode(worker.id)?.parent_id).toBe(root.id)

    // Inspect bytes received through the PTY. Screen wrapping can split a session ID.
    await waitFor(() => kernel.pty.getHistory(root).includes('prev-session-1111'), 10000)
    const bossTail = kernel.pty.getHistory(root)
    expect(bossTail).toContain('[Agent Studio handoff]')
    expect(bossTail).toContain('quota exhausted mid-task')
    expect(bossTail).toContain('Brief if needed')
    expect(bossTail).toContain('studio whoami')

    const deliveredMsgs = kernel.db
      .listMessages(task.id, root.id)
      .filter((m) => m.kind === 'system' && m.body.includes('[Agent Studio handoff]'))
    expect(deliveredMsgs.length).toBe(1)
    await waitFor(() =>
      kernel.db
        .listMessages(task.id, root.id)
        .some((m) => m.id === deliveredMsgs[0]?.id && m.delivery === 'delivered')
    )

    // Verify task.json manifest synced with new CLI config
    const manifest = JSON.parse(
      readFileSync(join(resolveTaskStorageDir(task), 'task.json'), 'utf8')
    ) as { nodes: Array<{ id: string; preset_id: string; model: string | null }> }
    expect(manifest.nodes.find((n) => n.id === root.id)).toMatchObject({
      preset_id: 'fake-cli-b',
      model: 'relay-model-x',
    })

    // 3. Same-CLI fresh-session handoff (allowed when session_id is cleared!)
    const sameCliRelay = await kernel.service.handoffNode({
      task_id: task.id,
      target: root.id,
      preset_id: 'fake-cli-b',
      session_id: null,
      handoff: true,
    })
    expect(sameCliRelay.handoff_queued).toBe(true)
    await waitFor(
      () =>
        kernel.db
          .listMessages(task.id, root.id)
          .filter((m) => m.kind === 'system' && m.delivery === 'delivered').length === 2,
      10000
    )

    // 4. Direct switch WITHOUT handoff on worker -> replaces CLI & session cleanly without injecting prompt
    const direct = await kernel.service.handoffNode({
      task_id: task.id,
      target: worker.id,
      preset_id: 'fake-cli-b',
      session_id: 'target-existing-999',
      handoff: false,
    })
    expect(direct.handoff_queued).toBe(false)
    expect(direct.node.preset_id).toBe('fake-cli-b')
    expect(direct.node.session_id).toBe('target-existing-999')
    await waitFor(() => kernel.pty.peek(worker, 20).includes('FAKE READY worker-a'))
    expect(kernel.db.listMessages(task.id, worker.id)).toHaveLength(0)
    expect(kernel.pty.peek(worker, 40)).not.toContain('[Agent Studio handoff]')
  })

  it('tracks running vs idle status accurately across busy pauses, ANSI redraws, and idle resume', async () => {
    const tuiScript = join(rootDir, 'status-tui.mjs')
    writeFileSync(
      tuiScript,
      `
import readline from 'node:readline'
const drawIdle = (hint = 'Try "run tests"') => {
  process.stdout.write('\\x1b[2J\\x1b[HAll set.\\r\\n✻ Worked for 4s\\r\\n────────────────────\\r\\n❯ ' + hint + '\\r\\n────────────────────\\r\\n  ? for shortcuts')
}
const drawBusy = () => {
  // Keep ❯ visible on screen while showing busy indicator, just like real Ink/Ratatui TUIs.
  process.stdout.write('\\x1b[2J\\x1b[H✶ Thinking… (2s · ↓ 120 tokens)\\r\\n────────────────────\\r\\n❯ \\r\\n────────────────────\\r\\n  accept edits on · esc to interrupt')
}
drawIdle('Try "start"')
readline.emitKeypressEvents(process.stdin)
if (process.stdin.isTTY) process.stdin.setRawMode(true)
process.stdin.on('data', (buf) => {
  const s = buf.toString('utf8')
  if (s === '\\x03') process.exit(0)
  if (s === 'b') {
    // Enter busy state and stay completely silent (simulating slow LLM/tool wait).
    drawBusy()
  } else if (s === 'f') {
    // Finish by updating ONLY top and bottom rows via cursor addressing (leaving ❯ untouched).
    process.stdout.write('\\x1b[1;1H\\x1b[2K✻ Worked for 12s\\x1b[5;1H\\x1b[2K  ? for shortcuts\\x1b[3;3HTry "done"')
  } else if (s === 'w') {
    // Resume busy work directly from idle without user pressing Enter.
    drawBusy()
  } else if (s === '1') {
    // Echo normal typing at idle prompt.
    process.stdout.write('\\x1b[3;3H\\x1b[K1')
  }
})
`,
      'utf8'
    )

    kernel.db.upsertPreset({
      id: 'fake-claude-tui',
      base_preset_id: 'claude',
      display_name: 'Fake Claude TUI',
      command: process.execPath,
      args: [tuiScript],
    })

    const project = kernel.service.createProject({ name: 'StatusProj', root_dir: rootDir })
    const { root } = await kernel.service.createTask({
      project_id: project.id,
      name: 'StatusTask',
      root_name: 'boss',
      preset_id: 'fake-claude-tui',
    })

    // 1. Startup with placeholder prompt ("❯ Try \"start\"") must settle to idle (never stuck blue).
    await waitFor(() => kernel.db.getNode(root.id)?.status === 'idle', 6000)

    // 2. Typing a character at idle prompt must NOT flicker status to running.
    kernel.pty.writeInput(root.id, '1')
    await new Promise((r) => setTimeout(r, 500))
    expect(kernel.db.getNode(root.id)?.status).toBe('idle')

    // 3. Entering busy screen (with ❯ still visible!) transitions to running and stays running
    //    even across a >1.4s completely silent wait (never false-green).
    kernel.pty.writeInput(root.id, 'b')
    await waitFor(() => kernel.db.getNode(root.id)?.status === 'running', 3000)
    await new Promise((r) => setTimeout(r, 1450))
    expect(kernel.db.getNode(root.id)?.status).toBe('running')

    // 4. Clearing the busy line via ANSI cursor positioning (without re-emitting ❯) must settle to idle.
    kernel.pty.writeInput(root.id, 'f')
    await waitFor(() => kernel.db.getNode(root.id)?.status === 'idle', 4000)

    // 5. Resuming busy work directly from idle (without pressing Enter) must transition back to running.
    kernel.pty.writeInput(root.id, 'w')
    await waitFor(() => kernel.db.getNode(root.id)?.status === 'running', 3000)
  })

  it('pauses handoff during startup trust dialogs, resumes automatically after confirmation, and resets screen cleanly', async () => {
    const altScreenCli = join(rootDir, 'alt-screen-cli.mjs')
    writeFileSync(
      altScreenCli,
      `
process.stdout.write('\\x1b[?1049h\\x1b[?2026h\\x1b[5;15rOLD_CLI_ALT_GARBAGE\\r\\n❯ ')
if (process.stdin.isTTY) process.stdin.setRawMode(true)
process.stdin.on('data', () => {})
`,
      'utf8'
    )

    const trustThenReadyCli = join(rootDir, 'trust-target-cli.mjs')
    const receivedLog = join(rootDir, 'trust-target-received.txt')
    writeFileSync(
      trustThenReadyCli,
      `
import { appendFileSync } from 'node:fs'
let trusted = false
let buf = ''
process.stdout.write('\\x1b[?2004h\\x1b[2J\\x1b[HTrust this project?\\r\\n↑↓ navigate · Enter select · Esc exit\\r\\n ❯ Trust and continue\\r\\n')
if (process.stdin.isTTY) process.stdin.setRawMode(true)
process.stdin.on('data', (chunk) => {
  const s = chunk.toString('utf8')
  if (s === '\\x03') process.exit(0)
  if (!trusted) {
    if (s.includes('\\r') || s.includes('\\n')) {
      trusted = true
      process.stdout.write('\\x1b[2J\\x1b[H╭──────────╮\\r\\n│ >        │\\r\\n╰──────────╯\\r\\n')
    }
    return
  }
  buf += s
  if (s.includes('\\r') || s.includes('\\n')) {
    appendFileSync(${JSON.stringify(receivedLog)}, buf + '\\n---SUBMIT---\\n')
    buf = ''
    process.stdout.write('\\r\\n● HANDOFF_ACCEPTED\\r\\n│ >        │\\r\\n')
  }
})
`,
      'utf8'
    )

    kernel.db.upsertPreset({
      id: 'fake-alt-a',
      base_preset_id: 'claude',
      display_name: 'Alt CLI A',
      command: process.execPath,
      args: [altScreenCli],
    })
    kernel.db.upsertPreset({
      id: 'fake-trust-kimi',
      base_preset_id: 'kimi',
      display_name: 'Trust Kimi B',
      command: process.execPath,
      args: [trustThenReadyCli],
    })

    const project = kernel.service.createProject({ name: 'HandoffTrust', root_dir: rootDir })
    const { task, root } = await kernel.service.createTask({
      project_id: project.id,
      name: 'TrustFlow',
      preset_id: 'fake-alt-a',
    })
    await waitFor(() => kernel.pty.getHistory(root).includes('OLD_CLI_ALT_GARBAGE'))

    // Switch with handoff from dirty alt-screen CLI A -> Trust-gated Kimi-like CLI B
    const switched = await kernel.service.handoffNode({
      task_id: task.id,
      target: root.id,
      preset_id: 'fake-trust-kimi',
      handoff: true,
      handoff_note: '请接续前序任务',
    })
    expect(switched.handoff_queued).toBe(true)
    expect(switched.handoff_file).toBeTruthy()
    expect(readFileSync(switched.handoff_file ?? '', 'utf8')).toContain('Alt CLI A → Trust Kimi B')

    // 1. Snapshot of switched node must be cleanly reset (zero OLD_CLI_ALT_GARBAGE leak!)
    const snap = await kernel.pty.getSnapshotAsync(switched.node)
    expect(snap.data).not.toContain('OLD_CLI_ALT_GARBAGE')

    // 2. Handoff MUST pause in waiting_user while Trust dialog is shown (must NOT swallow prompt!)
    await waitFor(() => {
      const h = kernel.service.snapshot().handoffs?.find((item) => item.node_id === root.id)
      return h?.status === 'waiting_user' && h.reason === '信任目录确认'
    }, 6000)

    // 3. User confirms Trust dialog with Enter -> handoff automatically delivers & reaches 'delivered'!
    kernel.pty.writeInput(root.id, '\r')
    await waitFor(() => {
      const h = kernel.service.snapshot().handoffs?.find((item) => item.node_id === root.id)
      return h?.status === 'delivered'
    }, 8000)

    // 4. Target CLI actually received the handoff prompt referencing workspace handoff.md
    await waitFor(() => kernel.pty.peek(switched.node, 20).includes('HANDOFF_ACCEPTED'), 4000)
    const received = readFileSync(receivedLog, 'utf8')
    expect(received).toContain('[Agent Studio handoff]')
    expect(received).toContain('handoff.md')
  })

  it('detects startup trust dialogs without auto-injecting the parent, resolves via studio keys, and resumes messaging', async () => {
    const project = kernel.service.createProject({ name: 'trust-e2e', root_dir: rootDir })
    const { task, root } = await kernel.service.createTask({
      project_id: project.id,
      name: 'trust-flow',
      preset_id: 'fake-cli',
      root_name: 'boss',
    })
    await waitFor(() => kernel.pty.peek(root, 20).includes('FAKE READY boss'))

    const worker = await kernel.service.recruit(
      { task_id: task.id, parent_id: root.id, name: 'trust-worker', preset_id: 'fake-cli-trust' },
      root.id
    )

    // 1. Kernel detects the startup trust dialog without injecting text into the parent PTY.
    await waitFor(() => kernel.service.getInteraction(worker.id)?.kind === 'trust', 6000)
    const detected = kernel.service.getInteraction(worker.id)
    expect(detected?.label).toBe('信任目录确认')
    expect(detected?.notified_parent_at).toBeNull()
    expect(
      kernel.db
        .listMessages(task.id, root.id)
        .some((m) => m.kind === 'system' && m.body.includes('[Agent Studio 交互待处理]'))
    ).toBe(false)

    // 2. Parent inspects a clean rendered screen via studio peek (no ANSI escapes).
    const peeked = await runCli(root.id, ['peek', '@trust-worker', '--lines', '20'])
    expect(peeked).toContain('Do you trust the files in this folder?')
    expect(peeked).toContain('❯ No, exit')
    expect(peeked).not.toContain('\u001b[')

    // Self-targeting key injection is rejected.
    await expect(runCli(worker.id, ['keys', 'self', 'enter'])).rejects.toThrow()

    // 3. Parent answers with down + enter via studio keys.
    const keyRes = JSON.parse(
      await runCli(root.id, [
        'keys',
        '@trust-worker',
        'down',
        'enter',
        '--note',
        'Confirm test workspace trust',
        '--json',
      ])
    ) as NodeKeyResult
    expect(keyRes.node_id).toBe(worker.id)
    expect(keyRes.sent_steps).toBe(2)
    expect(keyRes.interaction_after).toBeNull()
    expect(keyRes.screen_after).toContain('FAKE READY trust-worker')

    await waitFor(() => kernel.service.getInteraction(worker.id) === null)
    expect(
      kernel.db
        .listMessages(task.id, worker.id)
        .some(
          (m) =>
            m.body.includes('[interaction:handled]') &&
            m.body.includes('Confirm test workspace trust')
        )
    ).toBe(true)

    // 4. Normal messaging works after the trust dialog clears.
    await runCli(root.id, ['send', '@trust-worker', 'post-trust hello'])
    await waitFor(() => kernel.pty.peek(worker, 40).includes('post-trust hello'))
    expect(kernel.pty.peek(worker, 40)).toContain('ECHO[trust-worker]')
  })

  it('detects clarification questions and lets the parent answer via studio respond (menu selection and free text)', async () => {
    const project = kernel.service.createProject({ name: 'question-e2e', root_dir: rootDir })
    const { task, root } = await kernel.service.createTask({
      project_id: project.id,
      name: 'question-flow',
      preset_id: 'fake-cli',
      root_name: 'boss',
    })
    await waitFor(() => kernel.pty.peek(root, 20).includes('FAKE READY boss'))

    const worker = await kernel.service.recruit(
      {
        task_id: task.id,
        parent_id: root.id,
        name: 'question-worker',
        preset_id: 'fake-cli-question',
      },
      root.id
    )

    // 1. Startup question detected without auto-injecting text into the parent PTY.
    await waitFor(() => kernel.service.getInteraction(worker.id)?.kind === 'question', 6000)
    expect(kernel.service.getInteraction(worker.id)?.label).toBe('等待回答问题')
    expect(kernel.service.getInteraction(worker.id)?.notified_parent_at).toBeNull()
    expect(
      kernel.db
        .listMessages(task.id, root.id)
        .some((m) => m.body.includes('[Agent Studio 交互待处理]'))
    ).toBe(false)

    // 2. Navigate down + enter to pick the second option.
    const menuRes = JSON.parse(
      await runCli(root.id, [
        'respond',
        '@question-worker',
        '--keys',
        'down,enter',
        '--note',
        'Select recommended option',
        '--json',
      ])
    ) as NodeKeyResult
    expect(menuRes.interaction_after).toBeNull()
    await waitFor(() =>
      kernel.pty.peek(worker, 30).includes('ANSWER[question-worker] Option B (recommended)')
    )
    expect(kernel.pty.peek(worker, 30)).toContain('FAKE READY question-worker')
    expect(kernel.service.getInteraction(worker.id)).toBeNull()

    // 3. Trigger a mid-session question and answer with free-form CJK text.
    kernel.pty.writeInput(worker.id, 'QUESTION\r')
    await waitFor(() => kernel.service.getInteraction(worker.id)?.kind === 'question', 6000)

    const textRes = JSON.parse(
      await runCli(root.id, [
        'respond',
        '@question-worker',
        'Use the existing schema 保持现有结构',
        '--json',
      ])
    ) as NodeKeyResult
    expect(textRes.interaction_after).toBeNull()
    await waitFor(() =>
      kernel.pty
        .peek(worker, 30)
        .includes('ANSWER[question-worker] Use the existing schema 保持现有结构')
    )
    await waitFor(() => kernel.db.getNode(worker.id)?.status === 'idle', 6000)
  })

  it('escalates undecidable prompts to the user, surfaces escalation in studio status, and supports dismissInteraction', async () => {
    const project = kernel.service.createProject({ name: 'escalate-e2e', root_dir: rootDir })
    const { task, root } = await kernel.service.createTask({
      project_id: project.id,
      name: 'escalate-flow',
      preset_id: 'fake-cli',
      root_name: 'boss',
    })
    await waitFor(() => kernel.pty.peek(root, 20).includes('FAKE READY boss'))

    const worker = await kernel.service.recruit(
      {
        task_id: task.id,
        parent_id: root.id,
        name: 'escalate-worker',
        preset_id: 'fake-cli-question',
      },
      root.id
    )
    await waitFor(() => kernel.service.getInteraction(worker.id)?.kind === 'question', 6000)

    const escalated = JSON.parse(
      await runCli(root.id, ['escalate', '@escalate-worker', '请确认默认方案', '--json'])
    ) as NodeInteractionState
    expect(escalated.node_id).toBe(worker.id)
    expect(escalated.escalated_to_user).toBe(true)
    expect(escalated.label).toBe('Question')
    expect(escalated.escalation_note).toBe('请确认默认方案')

    const statusText = await runCli(root.id, ['status', '@escalate-worker'])
    expect(statusText).toContain('[Escalated to user: Question] — 请确认默认方案')

    const statusJson = JSON.parse(
      await runCli(root.id, ['status', '@escalate-worker', '--json'])
    ) as Array<{ pending_interaction: NodeInteractionState | null }>
    expect(statusJson[0]?.pending_interaction?.escalated_to_user).toBe(true)
    expect(statusJson[0]?.pending_interaction?.label).toBe('Question')
    expect(statusJson[0]?.pending_interaction?.escalation_note).toBe('请确认默认方案')

    // Dismiss via the same master-token RPC used by the desktop IPC handler.
    const dismissRes = await fetch(`${kernel.server.url}/rpc/node.dismissInteraction`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer master-test-token',
      },
      body: JSON.stringify({ node_id: worker.id }),
    })
    expect(dismissRes.status).toBe(200)
    expect(kernel.service.getInteraction(worker.id)).toBeNull()

    // Unchanged screen after dismissal must not resurface the dismissed prompt.
    await new Promise((r) => setTimeout(r, 600))
    expect(kernel.service.getInteraction(worker.id)).toBeNull()

    // Agent tokens cannot dismiss interactions (master-only guard).
    const forbiddenRes = await fetch(`${kernel.server.url}/rpc/node.dismissInteraction`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${kernel.db.getNodeAuthToken(root.id)}`,
      },
      body: JSON.stringify({ node_id: worker.id }),
    })
    expect(forbiddenRes.status).toBe(401)
  })

  it('resolves preset env.PATH wrappers over real PTYs while keeping the built-in studio shim first', async () => {
    const customBin = mkdtempSync(join(tmpdir(), 'studio-custom-bin-'))
    tempDirs.push(customBin)
    const isWin = process.platform === 'win32'
    const probePath = join(customBin, isWin ? 'as-path-probe.cmd' : 'as-path-probe')
    const decoyStudioPath = join(customBin, isWin ? 'studio.cmd' : 'studio')
    const nodeBin = process.execPath

    if (isWin) {
      writeFileSync(
        probePath,
        [
          '@echo off',
          `call studio whoami --json > "${join(customBin, 'whoami.json')}"`,
          'if errorlevel 1 exit /b 1',
          `"${nodeBin}" "${fixturePath}" %*`,
          '',
        ].join('\r\n')
      )
      writeFileSync(decoyStudioPath, '@echo off\r\nexit /b 99\r\n')
    } else {
      writeFileSync(
        probePath,
        [
          '#!/bin/sh',
          `studio whoami --json > "${join(customBin, 'whoami.json')}" || exit 1`,
          `exec "${nodeBin}" "${fixturePath}" "$@"`,
          '',
        ].join('\n')
      )
      writeFileSync(decoyStudioPath, '#!/bin/sh\nexit 99\n')
      chmodSync(probePath, 0o755)
      chmodSync(decoyStudioPath, 0o755)
    }

    kernel.service.upsertPreset({
      id: 'path-probe-cli',
      display_name: 'Path Probe CLI',
      command: 'as-path-probe',
      args: [],
      env: { [isWin ? 'Path' : 'PATH']: customBin },
    })

    const project = kernel.service.createProject({ name: 'e2e', root_dir: rootDir })
    await kernel.service.createTask({
      project_id: project.id,
      name: 'artifact',
      preset_id: 'fake-cli',
    })

    await runCli(kernel.db.listNodes(kernel.db.listTasks()[0]?.id ?? '')[0]?.id ?? '', [
      'recruit',
      '--name',
      'path-worker',
      '--preset',
      'path-probe-cli',
    ])
    const worker = kernel.db
      .listNodes(kernel.db.listTasks()[0]?.id ?? '')
      .find((n) => n.name === 'path-worker')
    expect(worker).toBeTruthy()
    if (!worker) throw new Error('path-worker missing')

    await waitFor(() => kernel.pty.peek(worker, 20).includes('FAKE READY path-worker'))
    const whoami = JSON.parse(readFileSync(join(customBin, 'whoami.json'), 'utf8')) as {
      node: { id: string }
    }
    expect(whoami.node.id).toBe(worker.id)
  })
})
