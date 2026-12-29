import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dispatchRpc } from '../../src/kernel/control-rpc.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { createEventBroadcaster } from '../../src/kernel/index.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { PtyProcessSupervisor } from '../../src/kernel/pty-process.ts'
import { QUIET_SETTLE_MS, USER_COMPOSING_TIMEOUT_MS } from '../../src/kernel/pty-types.ts'
import type { ControlServerHandle } from '../../src/kernel/server.ts'
import { StudioService } from '../../src/kernel/service.ts'
import type { StudioEvent } from '../../src/shared/types.ts'

const BUSY_SCREEN = '✶ Thinking…\r\n❯ \r\n  esc to interrupt'
const IDLE_SCREEN = '❯ '
const TRUST_SCREEN = [
  'Do you trust the files in this folder?',
  '/workspace/demo',
  '❯ 1. Yes, I trust this folder',
  '  2. No, exit',
  'Enter to confirm · Esc to exit',
].join('\r\n')
const WAITING = '✻ Waiting for 1 background agent to finish'
const waitingFrame = (cols: number, suffix = '', before: string[] = []) =>
  [
    ...before,
    `${WAITING}${suffix}`,
    '─'.repeat(cols),
    '❯ ',
    '─'.repeat(cols),
    '? for shortcuts',
  ].join('\r\n')

const dirs: string[] = []
const dbs: StudioDb[] = []
const managers: PtyManager[] = []

// A deferred prompt is either parked in deferredPrompts or shifted out mid-flush inside deliver().
const queuedOrFlushing = (pty: PtyManager, nodeId: string): number =>
  pty.getDeferredPromptCount(nodeId) + (pty.liveNodes.get(nodeId)?.flushingDeferred ? 1 : 0)

const createHarness = async (initial: 'idle' | 'starting' = 'idle') => {
  const rootDir = mkdtempSync(join(tmpdir(), 'studio-direct-input-'))
  dirs.push(rootDir)
  vi.stubEnv('HOME', rootDir)
  vi.stubEnv('USERPROFILE', rootDir)
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(rootDir, 'claude'))
  const db = new StudioDb(':memory:')
  dbs.push(db)
  const published: StudioEvent[] = []
  const bus = createEventBroadcaster(
    db,
    () => {},
    () => []
  )
  const pty = new PtyManager(
    db,
    { onTerminal: () => {}, onNodesChanged: bus.events.nodes },
    () => ({})
  )
  bus.bind(
    {
      broadcast: (event: StudioEvent) => published.push(event),
      hasClients: () => true,
    } as unknown as ControlServerHandle,
    pty
  )
  managers.push(pty)
  const service = new StudioService(db, pty, bus.events)
  const written: string[] = []
  let emitData: (data: string) => void = () => {}
  vi.spyOn(PtyProcessSupervisor.prototype, 'spawn').mockImplementation(async () => {
    const proc = {
      pid: process.pid,
      cols: 100,
      rows: 30,
      resize: vi.fn(),
      write: vi.fn((data: string) => {
        written.push(data)
      }),
      kill: vi.fn(),
      onData: vi.fn((cb: (data: string) => void) => {
        emitData = cb
        return { dispose: () => {} }
      }),
      onExit: vi.fn(() => ({ dispose: () => {} })),
    }
    return proc as unknown as IPty
  })

  const project = service.createProject({ name: 'direct', root_dir: rootDir })
  const { task, root } = await service.createTask({
    project_id: project.id,
    name: 'direct-input',
    preset_id: 'claude',
  })
  const worker = await service.recruit(
    {
      task_id: task.id,
      parent_id: root.id,
      name: 'worker',
      preset_id: 'claude',
      start: false,
    },
    root.id
  )
  written.length = 0
  await pty.start(worker.id)

  const paintScreen = (screen: string) => {
    emitData(`\x1b[2J\x1b[H\x1b[?2004h${screen}`)
  }
  const renderScreen = async (screen: string) => {
    paintScreen(screen)
    await vi.advanceTimersByTimeAsync(40)
  }

  if (initial === 'idle') {
    await renderScreen(IDLE_SCREEN)
    await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS)
  }
  expect(pty.liveNodes.get(worker.id)?.status).toBe(initial)
  return {
    db,
    pty,
    service,
    task,
    root,
    worker,
    written,
    paintScreen,
    renderScreen,
    rootDir,
    published,
    emitter: () => emitData,
  }
}

describe('human direct PTY submit vs agent reliable submit', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(PtyProcessSupervisor.prototype, 'stop').mockResolvedValue()
    vi.spyOn(PtyProcessSupervisor.prototype, 'killOrphan').mockImplementation(async () => {})
  })

  afterEach(async () => {
    vi.useRealTimers()
    for (const pty of managers.splice(0)) await pty.stopAll()
    for (const db of dbs.splice(0)) db.close()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it.each(
    [41, 45, 80].flatMap((cols) => ['', '…', '...'].map((suffix) => ({ cols, suffix })))
  )('projects Claude waiting at $cols columns ($suffix) while PTY input stays ready', async ({
    cols,
    suffix,
  }) => {
    const { db, pty, service, task, root, worker, written, renderScreen } = await createHarness()
    db.updateNode(worker.id, { session_id: 'waiting-session' })
    const frame = waitingFrame(cols, suffix)
    pty.resize(worker.id, cols, 24)
    await renderScreen(frame)
    await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS)
    const live = pty.liveNodes.get(worker.id)!
    const waitingAnalysis = live.writer.screenState()
    const rawStatus = db.getNode(worker.id)?.status
    const snapshot = service.snapshot().nodes.find((node) => node.id === worker.id)
    const tree = await dispatchRpc(
      'node.tree',
      { task_id: task.id },
      { isMaster: true, node: null },
      {
        service,
        broadcast: () => {},
      }
    )
    const recovery = pty
      .captureShutdownRecoverySnapshot()
      .find((entry) => entry.node_id === worker.id)
    const message = service.send({
      task_id: task.id,
      from_node_id: root.id,
      targets: [worker.id],
      body: 'queued at Claude',
      kind: 'send',
    })
    await vi.advanceTimersByTimeAsync(1000)
    const firstWrites = written.splice(0)
    await vi.advanceTimersByTimeAsync(9000)
    await message
    written.length = 0

    await renderScreen(frame)
    await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS)
    const stopped = service.interrupt(task.id, worker.id, undefined, root.id)
    await vi.advanceTimersByTimeAsync(350)
    const pureKeys = [...written]
    const stillWaiting = service.status(task.id, worker.id)[0]?.status
    await renderScreen(IDLE_SCREEN)
    await vi.advanceTimersByTimeAsync(1500)

    expect(waitingAnalysis).toMatchObject({ ready: true, busy: false, prompt: null })
    expect(rawStatus).toBe('idle')
    expect(snapshot?.status).toBe('running')
    expect(tree).toMatchObject({
      nodes: expect.arrayContaining([
        expect.objectContaining({ id: worker.id, status: 'running' }),
      ]),
    })
    expect(recovery).toMatchObject({ was_status: 'idle', needs_continue: false })
    expect(firstWrites).toEqual([expect.stringContaining('queued at Claude'), '\r'])
    expect(pureKeys).toEqual(['\x1b'])
    expect(stillWaiting).toBe('running')
    expect(await stopped).toMatchObject([{ interrupt: 'interrupted' }])
    expect(service.status(task.id, worker.id)[0]?.status).toBe('idle')
  })

  it('keeps a waiting display out of cold crash recovery when no shutdown snapshot exists', async () => {
    const { db, pty, service, worker, rootDir, renderScreen } = await createHarness()
    db.updateNode(worker.id, { session_id: 'waiting-session' })
    pty.resize(worker.id, 80, 24)
    await renderScreen(waitingFrame(80, '…'))
    await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS)
    const file = join(rootDir, 'crash-copy.sqlite')
    db.db.prepare('VACUUM INTO ?').run(file)
    const boot = new StudioDb(file, { resetActiveStatuses: true })
    try {
      expect(service.status(worker.task_id, worker.id)[0]?.status).toBe('running')
      expect(boot.getRecoveryEntry(worker.id)).toMatchObject({
        source: 'crash',
        was_status: 'idle',
        needs_continue: false,
        session_id: 'waiting-session',
      })
    } finally {
      boot.close()
    }
  })

  it('broadcasts both visual transitions over the same idle row and projects prebuilt node lists', async () => {
    const { db, pty, service, task, root, worker, published, emitter, renderScreen } =
      await createHarness()
    const statuses = () =>
      published.flatMap((event) =>
        event.type === 'nodes'
          ? event.nodes.filter((node) => node.id === worker.id).map((node) => node.status)
          : []
      )
    pty.resize(worker.id, 45, 24)
    published.length = 0
    await renderScreen(waitingFrame(45, '…'))
    await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS + 300)
    expect(db.getNode(worker.id)?.status).toBe('idle')
    expect(statuses()).toEqual(['running'])
    const whoami = (id: string) =>
      dispatchRpc(
        'node.whoami',
        {},
        { isMaster: false, node: db.getNode(id)! },
        { service, broadcast: () => {} }
      )
    expect(await whoami(worker.id)).toMatchObject({ node: { id: worker.id, status: 'running' } })
    expect(await whoami(root.id)).toMatchObject({
      children: [expect.objectContaining({ id: worker.id, status: 'running' })],
    })
    const grandchild = await service.recruit({
      task_id: task.id,
      parent_id: worker.id,
      name: 'grandchild',
      start: false,
    })
    expect(await whoami(grandchild.id)).toMatchObject({
      parent: { id: worker.id, status: 'running' },
    })
    published.length = 0
    service.emit.nodes(task.id, db.listNodes(task.id))
    expect(statuses()).toEqual(['running'])

    await renderScreen(IDLE_SCREEN)
    await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS + 300)
    expect(db.getNode(worker.id)?.status).toBe('idle')
    expect(statuses()).toEqual(['running', 'idle'])

    await renderScreen(waitingFrame(45))
    await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS + 300)
    expect(statuses().at(-1)).toBe('running')
    const oldEmit = emitter()
    await pty.stop(worker.id)
    expect(statuses().at(-1)).toBe('stopped')
    await pty.start(worker.id)
    await renderScreen(IDLE_SCREEN)
    await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS + 300)
    published.length = 0
    oldEmit(waitingFrame(45))
    await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS + 300)
    expect(service.status(task.id, worker.id)[0]?.status).toBe('idle')
    expect(statuses()).toEqual([])
  })

  it.each([
    '',
    '…',
  ])('rejects /model before paste for Claude Waiting (%s), including queued screen writes', async (suffix) => {
    const { pty, service, task, worker, written, paintScreen, renderScreen } = await createHarness()
    pty.resize(worker.id, 80, 24)
    const model = () =>
      dispatchRpc(
        'node.sendModelCommand',
        { task_id: task.id, node_id: worker.id, model: 'sonnet' },
        { isMaster: true, node: null },
        { service, broadcast: () => {} }
      )
    await renderScreen(waitingFrame(80, suffix))
    await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS + 100)
    expect(service.status(task.id, worker.id)[0]?.status).toBe('running')
    await Promise.all([expect(model()).rejects.toThrow(/空闲/), vi.advanceTimersByTimeAsync(1000)])
    expect(written).toEqual([])

    await renderScreen(IDLE_SCREEN)
    await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS + 100)
    const pending = expect(model()).rejects.toThrow(/空闲/)
    paintScreen(waitingFrame(80, suffix))
    expect(service.status(task.id, worker.id)[0]?.status).toBe('idle')
    await Promise.all([pending, vi.advanceTimersByTimeAsync(1000)])
    expect(written).toEqual([])
  })

  it('does not press Enter if Claude enters Waiting after a model command was pasted', async () => {
    const { pty, service, task, worker, written, paintScreen } = await createHarness()
    pty.resize(worker.id, 80, 24)
    const pending = dispatchRpc(
      'node.sendModelCommand',
      { task_id: task.id, node_id: worker.id, model: 'sonnet' },
      { isMaster: true, node: null },
      { service, broadcast: () => {} }
    )
    const failed = expect(pending).rejects.toMatchObject({ code: 'pasted_before_blocker' })
    await vi.advanceTimersByTimeAsync(80)
    expect(written).toEqual(['\x1b[200~/model sonnet\x1b[201~'])
    paintScreen(waitingFrame(80, '…'))
    await Promise.all([failed, vi.advanceTimersByTimeAsync(1000)])
    expect(written).toEqual(['\x1b[200~/model sonnet\x1b[201~'])
  })

  it('continues to show Claude waiting while a human has slash autocomplete open', async () => {
    const { db, pty, service, worker, renderScreen } = await createHarness()
    pty.resize(worker.id, 80, 24)
    pty.writeInput(worker.id, '/mod')
    const frame = waitingFrame(80)
      .replace('❯ \r\n', '❯ /mod\r\n')
      .replace('? for shortcuts', '/model  Switch model\r\n/mode   Switch mode')
    await renderScreen(frame)
    await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS + 100)

    expect(pty.liveNodes.get(worker.id)?.writer.screenState()).toMatchObject({
      autocomplete: true,
      claudeWaiting: true,
      ready: false,
    })
    expect(db.getNode(worker.id)?.status).toBe('idle')
    expect(service.status(worker.task_id, worker.id)[0]?.status).toBe('running')
  })

  it('keeps real foreground work and a permission screen distinct from Claude waiting', async () => {
    const { db, pty, service, worker, renderScreen } = await createHarness()
    db.updateNode(worker.id, { session_id: 'waiting-session' })
    pty.resize(worker.id, 80, 24)
    await renderScreen(waitingFrame(80, '…', ['✶ Thinking… (4s)']))
    await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS)
    const live = pty.liveNodes.get(worker.id)!
    expect(live.writer.screenState()).toMatchObject({ busy: true, ready: false })
    expect(db.getNode(worker.id)?.status).toBe('running')
    expect(
      pty.captureShutdownRecoverySnapshot().find((entry) => entry.node_id === worker.id)
    ).toMatchObject({ needs_continue: true })

    await renderScreen(`${waitingFrame(80, '…')}\r\n${TRUST_SCREEN}`)
    await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS)
    expect(live.writer.screenState()).toMatchObject({ ready: false, prompt: { kind: 'trust' } })

    await renderScreen(`⏺ User quote: ${WAITING}…\r\n${IDLE_SCREEN}`)
    await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS)
    expect(service.status(worker.task_id, worker.id)[0]?.status).toBe('idle')
  })

  it('does not send Chat into a startup confirmation after spawn has returned', async () => {
    const { service, task, worker, written, renderScreen } = await createHarness('starting')
    const pending = service.send({
      task_id: task.id,
      from_node_id: null,
      kind: 'user',
      targets: [worker.id],
      body: 'start safely',
    })
    await vi.advanceTimersByTimeAsync(500)
    await renderScreen(TRUST_SCREEN)
    await vi.advanceTimersByTimeAsync(26_000)
    await expect(pending).resolves.toMatchObject([{ delivery: 'failed', reason: 'interaction' }])
    expect(written).toEqual([])
  })

  it('writes a human Chat message to a busy node without waiting for prompt-ready and leaves unread at 0', async () => {
    const { db, service, task, worker, written, renderScreen } = await createHarness()
    await renderScreen(BUSY_SCREEN)

    const pending = service.send({
      task_id: task.id,
      from_node_id: null,
      kind: 'user',
      targets: [worker.id],
      body: '顺便补一条边界用例',
    })
    await vi.advanceTimersByTimeAsync(800)
    const result = await pending

    expect(result[0]?.delivery).toBe('delivered')
    expect(written).toEqual(['\x1b[200~顺便补一条边界用例\x1b[201~', '\r'])
    expect(db.getNode(worker.id)?.unread_count).toBe(0)
  })

  it('fails a human Chat message fast instead of writing or queueing when a confirmation is open', async () => {
    const { db, pty, service, task, root, worker, written, renderScreen } = await createHarness()
    await renderScreen(TRUST_SCREEN)

    const pending = service.send({
      task_id: task.id,
      from_node_id: null,
      kind: 'user',
      targets: [worker.id],
      body: '确认后再看这个',
    })
    await vi.advanceTimersByTimeAsync(200)
    const result = await pending

    expect(result[0]).toMatchObject({ delivery: 'failed', reason: 'interaction_blocked' })
    expect(written).toEqual([])
    expect(pty.getDeferredPromptCount(worker.id)).toBe(0)
    expect(db.getNode(worker.id)?.unread_count).toBe(0)

    // Agent sends still queue behind the open confirmation and flush once it closes.
    const agentPending = service.send({
      task_id: task.id,
      from_node_id: root.id,
      kind: 'send',
      targets: [worker.id],
      body: 'agent waits for confirmation',
    })
    await vi.advanceTimersByTimeAsync(9000)
    const agent = await agentPending
    expect(agent[0]).toMatchObject({ delivery: 'queued', reason: 'interaction_blocked' })
    expect(queuedOrFlushing(pty, worker.id)).toBe(1)
    expect(written).toEqual([])
    await renderScreen(IDLE_SCREEN)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(written).toHaveLength(2)
    expect(written[0]).toContain('agent waits for confirmation')
    expect(written[1]).toBe('\r')
  })

  it('delivers a human Chat message to a busy node without parking behind a waiting agent send', async () => {
    const { pty, service, task, root, worker, written, renderScreen } = await createHarness()
    await renderScreen(BUSY_SCREEN)

    const agentPending = service.send({
      task_id: task.id,
      from_node_id: root.id,
      kind: 'send',
      targets: [worker.id],
      body: 'agent waits for idle',
    })
    await vi.advanceTimersByTimeAsync(1500)
    expect(written).toEqual([])

    const humanPending = service.send({
      task_id: task.id,
      from_node_id: null,
      kind: 'user',
      targets: [worker.id],
      body: 'human jumps ahead',
    })
    await vi.advanceTimersByTimeAsync(1000)
    const [agent, human] = await Promise.all([agentPending, humanPending])

    expect(human[0]).toMatchObject({ delivery: 'delivered' })
    expect(written[0]).toBe('\x1b[200~human jumps ahead\x1b[201~')
    // The preempted agent send stays queued (never dropped) and flushes once the node is idle.
    expect(agent[0]?.delivery).toBe('queued')
    expect(queuedOrFlushing(pty, worker.id)).toBe(1)
    expect(written.some((chunk) => chunk.includes('agent waits for idle'))).toBe(false)
    await renderScreen(IDLE_SCREEN)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(written[0]).toBe('\x1b[200~human jumps ahead\x1b[201~')
    expect(written.some((chunk) => chunk.includes('agent waits for idle'))).toBe(true)
    expect(pty.getDeferredPromptCount(worker.id)).toBe(0)
  })

  it('does not let a human Chat message preempt a strictReady handoff wait', async () => {
    const { pty, service, task, worker, written, renderScreen } = await createHarness()
    await renderScreen(BUSY_SCREEN)

    const handoff = pty.submitPrompt(worker.id, 'handoff prompt', {
      strictReady: true,
      readyTimeoutMs: 3000,
    })
    const handoffRejected = expect(handoff).rejects.toThrow('新会话启动超时')
    await vi.advanceTimersByTimeAsync(500)

    const humanPending = service.send({
      task_id: task.id,
      from_node_id: null,
      kind: 'user',
      targets: [worker.id],
      body: 'human during handoff',
    })
    // The handoff is never preempted into the deferred queue; it fails on its own strict timeout,
    // after which the human send delivers without ever having been dropped.
    await vi.advanceTimersByTimeAsync(4000)
    await handoffRejected
    expect((await humanPending)[0]).toMatchObject({ delivery: 'delivered' })
    expect(queuedOrFlushing(pty, worker.id)).toBe(0)
    expect(written.some((chunk) => chunk.includes('handoff prompt'))).toBe(false)
  })

  it('fails a human Chat message while the user is composing, and still queues agent sends until composing ends', async () => {
    const { pty, service, task, root, worker, written, renderScreen } = await createHarness()
    await renderScreen(IDLE_SCREEN)
    pty.setUserComposing(worker.id, true)

    const human = await service.send({
      task_id: task.id,
      from_node_id: null,
      kind: 'user',
      targets: [worker.id],
      body: '等你打完字',
    })
    expect(human[0]).toMatchObject({ delivery: 'failed', reason: 'user_typing' })
    expect(pty.getDeferredPromptCount(worker.id)).toBe(0)
    expect(written).toEqual([])

    const agent = await service.send({
      task_id: task.id,
      from_node_id: root.id,
      kind: 'send',
      targets: [worker.id],
      body: 'agent waits for IME',
    })
    expect(agent[0]).toMatchObject({ delivery: 'queued', reason: 'user_typing' })
    expect(written).toEqual([])

    pty.setUserComposing(worker.id, false)
    await vi.advanceTimersByTimeAsync(1500)
    expect(written[0]).toContain('agent waits for IME')
    expect(written[1]).toBe('\r')
  })

  it('releases stuck composing via watchdog when compositionend never arrives', async () => {
    const { pty, service, task, root, worker, written, renderScreen } = await createHarness()
    await renderScreen(IDLE_SCREEN)
    pty.setUserComposing(worker.id, true)

    const result = await service.send({
      task_id: task.id,
      from_node_id: root.id,
      kind: 'send',
      targets: [worker.id],
      body: '失焦后仍应送达',
    })
    expect(result[0]?.delivery).toBe('queued')

    await vi.advanceTimersByTimeAsync(USER_COMPOSING_TIMEOUT_MS - 1000)
    expect(written).toEqual([])

    await vi.advanceTimersByTimeAsync(2500)
    expect(written[0]).toContain('失焦后仍应送达')
    expect(written[1]).toBe('\r')
    expect(pty.isUserTyping(worker.id)).toBe(false)
  })

  it('refreshes the composing watchdog on repeated composing=true and cancels it on false', async () => {
    const { pty, service, task, root, worker, written, renderScreen } = await createHarness()
    await renderScreen(IDLE_SCREEN)
    pty.setUserComposing(worker.id, true)

    const result = await service.send({
      task_id: task.id,
      from_node_id: root.id,
      kind: 'send',
      targets: [worker.id],
      body: '长组词不提前打断',
    })
    expect(result[0]?.delivery).toBe('queued')

    await vi.advanceTimersByTimeAsync(USER_COMPOSING_TIMEOUT_MS - 30_000)
    pty.setUserComposing(worker.id, true)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(written).toEqual([])

    pty.setUserComposing(worker.id, false)
    expect(pty.liveNodes.get(worker.id)?.composingTimer).toBeNull()
    await vi.advanceTimersByTimeAsync(1500)
    expect(written[0]).toContain('长组词不提前打断')
    expect(written[1]).toBe('\r')

    written.length = 0
    await vi.advanceTimersByTimeAsync(USER_COMPOSING_TIMEOUT_MS + 1000)
    expect(written).toEqual([])
  })

  it('clears the composing watchdog on draft submit and stop, and keeps it across interrupt until composing ends', async () => {
    const { pty, worker, renderScreen } = await createHarness()
    await renderScreen(IDLE_SCREEN)

    pty.setUserComposing(worker.id, true)
    expect(pty.liveNodes.get(worker.id)?.composingTimer).not.toBeNull()
    pty.writeInput(worker.id, '\r')
    expect(pty.liveNodes.get(worker.id)?.composingTimer).toBeNull()

    // Interrupt delivers urgently without clobbering an active IME composition; the renderer's
    // compositionend/focusout (or the 120s watchdog) clears it.
    pty.setUserComposing(worker.id, true)
    const interrupting = pty.interrupt(worker.id)
    await vi.advanceTimersByTimeAsync(500)
    await interrupting
    expect(pty.liveNodes.get(worker.id)?.userComposing).toBe(true)
    expect(pty.liveNodes.get(worker.id)?.composingTimer).not.toBeNull()
    pty.setUserComposing(worker.id, false)
    expect(pty.liveNodes.get(worker.id)?.composingTimer).toBeNull()

    pty.setUserComposing(worker.id, true)
    const stopping = pty.stop(worker.id)
    await vi.advanceTimersByTimeAsync(500)
    await stopping
    expect(pty.liveNodes.get(worker.id)).toBeUndefined()
  })

  it('does not stay stuck in userTyping when an emptied draft is followed by composing', async () => {
    const { pty, service, task, root, worker, written, renderScreen } = await createHarness()
    await renderScreen(IDLE_SCREEN)
    pty.writeInput(worker.id, 'a')
    pty.writeInput(worker.id, '\x7f')
    written.length = 0
    expect(pty.liveNodes.get(worker.id)?.userTyping).toBe(true)
    expect(pty.liveNodes.get(worker.id)?.userDraftChars).toBe(0)

    pty.setUserComposing(worker.id, true)
    const result = await service.send({
      task_id: task.id,
      from_node_id: root.id,
      kind: 'send',
      targets: [worker.id],
      body: '删空草稿后组词也不卡死',
    })
    expect(result[0]?.delivery).toBe('queued')

    pty.setUserComposing(worker.id, false)
    await vi.advanceTimersByTimeAsync(3000)
    expect(pty.isUserTyping(worker.id)).toBe(false)
    expect(written[0]).toContain('删空草稿后组词也不卡死')
    expect(written[1]).toBe('\r')
  })

  it('keeps IME composing state across an urgent interrupt send so queued messages wait for compositionend', async () => {
    const { pty, service, task, root, worker, written, renderScreen } = await createHarness()
    await renderScreen(BUSY_SCREEN)
    pty.setUserComposing(worker.id, true)

    const queued = await service.send({
      task_id: task.id,
      from_node_id: root.id,
      kind: 'send',
      targets: [worker.id],
      body: '等组词结束',
    })
    expect(queued[0]?.delivery).toBe('queued')

    const urgent = service.send({
      task_id: task.id,
      from_node_id: null,
      kind: 'user',
      targets: [worker.id],
      body: '紧急纠偏',
      interrupt: true,
    })
    await vi.advanceTimersByTimeAsync(400)
    await renderScreen(IDLE_SCREEN)
    await vi.advanceTimersByTimeAsync(1500)
    expect((await urgent)[0]?.delivery).toBe('delivered')

    const live = pty.liveNodes.get(worker.id)
    expect(live?.userComposing).toBe(true)
    expect(live?.composingTimer).not.toBeNull()
    expect(written.some((chunk) => chunk.includes('等组词结束'))).toBe(false)

    pty.setUserComposing(worker.id, false)
    await vi.advanceTimersByTimeAsync(1500)
    expect(written.some((chunk) => chunk.includes('等组词结束'))).toBe(true)
  })

  it('fails a human urgent Chat send fast on an unsent PTY draft, keeping the draft intact', async () => {
    const { db, pty, service, task, worker, written, renderScreen } = await createHarness()
    await renderScreen(IDLE_SCREEN)
    pty.writeInput(worker.id, '/mod')
    expect(pty.liveNodes.get(worker.id)?.draftSlashCommand).toBe(true)

    await renderScreen(TRUST_SCREEN)
    written.length = 0
    const blocked = await service.send({
      task_id: task.id,
      from_node_id: null,
      kind: 'user',
      targets: [worker.id],
      body: '被草稿挡住',
      interrupt: true,
    })
    expect(blocked[0]).toMatchObject({
      delivery: 'failed',
      reason: 'user_typing',
      interrupt: 'blocked',
    })
    expect(written).toEqual([])
    expect(pty.liveNodes.get(worker.id)?.promptDraft).toBe('/mod')
    expect(pty.liveNodes.get(worker.id)?.draftSlashCommand).toBe(true)
    expect(pty.getDeferredPromptCount(worker.id)).toBe(0)
    expect(db.listMessages(task.id, worker.id)[0]?.delivery).toBe('failed')

    // Nothing is queued behind the draft, so clearing it later must not flush the rejected send.
    await renderScreen(IDLE_SCREEN)
    pty.writeInput(worker.id, '\u0003')
    await vi.advanceTimersByTimeAsync(5000)
    expect(written.some((chunk) => chunk.includes('被草稿挡住'))).toBe(false)
  })

  it('still queues an agent urgent send behind a draft and dialog, and flushes it once cleared', async () => {
    const { pty, service, task, root, worker, written, renderScreen } = await createHarness()
    await renderScreen(IDLE_SCREEN)
    pty.writeInput(worker.id, '/mod')
    expect(pty.liveNodes.get(worker.id)?.draftSlashCommand).toBe(true)

    await renderScreen(TRUST_SCREEN)
    written.length = 0
    const blocked = await service.send({
      task_id: task.id,
      from_node_id: root.id,
      kind: 'send',
      targets: [worker.id],
      body: '被弹窗挡住',
      interrupt: true,
    })
    expect(blocked[0]).toMatchObject({
      delivery: 'queued',
      reason: 'user_typing',
      interrupt: 'queued',
    })
    expect(written).toEqual([])
    expect(pty.liveNodes.get(worker.id)?.promptDraft).toBe('/mod')
    expect(pty.liveNodes.get(worker.id)?.draftSlashCommand).toBe(true)
    expect(pty.getDeferredPromptCount(worker.id)).toBe(1)

    // Dialog resolved; once the user clears their draft, the queued urgent message flushes.
    await renderScreen(IDLE_SCREEN)
    pty.writeInput(worker.id, '\u0003')
    await vi.advanceTimersByTimeAsync(2500)
    expect(written.some((chunk) => chunk.includes('被弹窗挡住'))).toBe(true)
  })

  it('queues interrupt --message with a reason and keeps the edited draft until the user clears it', async () => {
    const { db, pty, service, task, root, worker, written, renderScreen } = await createHarness()
    await renderScreen(IDLE_SCREEN)
    pty.writeInput(worker.id, '/mod')
    expect(pty.liveNodes.get(worker.id)?.draftSlashCommand).toBe(true)
    expect(pty.liveNodes.get(worker.id)?.userTyping).toBe(true)
    pty.setUserComposing(worker.id, true)
    written.length = 0

    const urgent = service.interrupt(task.id, worker.id, '紧急纠偏', root.id)
    await vi.advanceTimersByTimeAsync(1500)
    expect((await urgent)[0]).toMatchObject({
      delivery: 'queued',
      interrupt: 'queued',
      reason: 'user_typing',
    })
    expect(written).toEqual([])
    expect(pty.liveNodes.get(worker.id)?.userComposing).toBe(true)
    expect(db.listMessages(task.id, worker.id)[0]?.delivery).toBe('pending')
    pty.setUserComposing(worker.id, false)
    pty.writeInput(worker.id, 'el')
    await vi.advanceTimersByTimeAsync(1200)
    expect(written).toEqual(['el'])
    expect(pty.liveNodes.get(worker.id)?.promptDraft).toBe('/model')
    expect(pty.liveNodes.get(worker.id)?.draftSlashCommand).toBe(true)

    pty.writeInput(worker.id, '\x15')
    await vi.advanceTimersByTimeAsync(4000)
    expect(written).toEqual(['el', '\x15', expect.stringContaining('紧急纠偏'), '\r'])
    expect(db.listMessages(task.id, worker.id)[0]?.delivery).toBe('delivered')
    expect(pty.liveNodes.get(worker.id)?.draftSlashCommand).toBe(false)
    expect(pty.liveNodes.get(worker.id)?.userTyping).toBe(false)
    expect(pty.liveNodes.get(worker.id)?.promptDraft).toBe('')
  })

  it('fails a draft-blocked urgent send on stop and cannot replay it to a replacement PTY', async () => {
    const { db, pty, service, task, root, worker, written, renderScreen } = await createHarness()
    pty.writeInput(worker.id, 'my unsent text')
    const urgent = service.interrupt(task.id, worker.id, 'old urgent delivery', root.id)
    await vi.advanceTimersByTimeAsync(1200)
    expect((await urgent)[0]).toMatchObject({ delivery: 'queued', reason: 'user_typing' })
    expect(written).toEqual(['my unsent text'])
    await pty.stop(worker.id)
    expect(db.listMessages(task.id, worker.id)[0]?.delivery).toBe('failed')
    await pty.start(worker.id)
    await renderScreen(IDLE_SCREEN)
    await vi.advanceTimersByTimeAsync(2000)
    pty.writeInput(worker.id, '\x15')
    await vi.advanceTimersByTimeAsync(2000)
    expect(pty.getDeferredPromptCount(worker.id)).toBe(0)
    expect(written.every((chunk) => !chunk.includes('old urgent delivery'))).toBe(true)
  })

  it('fails a human Chat message while the user has an in-progress draft in that terminal, leaving the draft untouched', async () => {
    const { db, pty, service, task, worker, written, renderScreen } = await createHarness()
    await renderScreen(IDLE_SCREEN)
    pty.writeInput(worker.id, 'git status')

    const result = await service.send({
      task_id: task.id,
      from_node_id: null,
      kind: 'user',
      targets: [worker.id],
      body: '不要覆盖我的草稿',
    })
    expect(result[0]).toMatchObject({ delivery: 'failed', reason: 'user_typing' })
    expect(written).toEqual(['git status'])
    expect(pty.getDeferredPromptCount(worker.id)).toBe(0)
    expect(pty.liveNodes.get(worker.id)?.promptDraft).toBe('git status')
    expect(db.listMessages(task.id, worker.id).at(-1)?.delivery).toBe('failed')

    await vi.advanceTimersByTimeAsync(5000)
    expect(written).toEqual(['git status'])

    pty.writeInput(worker.id, '\r')
    await renderScreen(IDLE_SCREEN)
    written.length = 0
    const retryPending = service.send({
      task_id: task.id,
      from_node_id: null,
      kind: 'user',
      targets: [worker.id],
      body: '不要覆盖我的草稿',
    })
    await vi.advanceTimersByTimeAsync(800)
    const retry = await retryPending
    expect(retry[0]).toMatchObject({ delivery: 'delivered' })
    expect(written).toEqual(['\x1b[200~不要覆盖我的草稿\x1b[201~', '\r'])
  })

  it('fails a human Chat send with user_typing (not a recovery timeout) when a draft exists while starting', async () => {
    const { pty, service, task, worker, written, renderScreen } = await createHarness('starting')
    // A non-empty boxed composer matches no prompt_ready rule, so the recovery readiness wait
    // ends on `timeout` even though the CLI booted fine; the draft guard must still surface user_typing.
    await renderScreen(
      [
        '╭────────────────────────╮',
        '│ > boot draft           │',
        '╰────────────────────────╯',
      ].join('\r\n')
    )
    expect(pty.liveNodes.get(worker.id)?.status).toBe('starting')
    pty.writeInput(worker.id, 'boot draft')

    const pending = service.send({
      task_id: task.id,
      from_node_id: null,
      kind: 'user',
      targets: [worker.id],
      body: 'starting draft send',
    })
    await vi.advanceTimersByTimeAsync(26_000)
    expect((await pending)[0]).toMatchObject({ delivery: 'failed', reason: 'user_typing' })
    expect(pty.getDeferredPromptCount(worker.id)).toBe(0)
    expect(written).toEqual(['boot draft'])
  })

  it('fails a human Chat send with user_typing when the user starts typing in the PTY while starting', async () => {
    const { pty, service, task, worker, written, renderScreen } = await createHarness('starting')
    const pending = service.send({
      task_id: task.id,
      from_node_id: null,
      kind: 'user',
      targets: [worker.id],
      body: 'raced with typing',
    })
    await vi.advanceTimersByTimeAsync(200)
    pty.writeInput(worker.id, 'typed mid-boot')
    await renderScreen(IDLE_SCREEN)
    await vi.advanceTimersByTimeAsync(5000)

    expect((await pending)[0]).toMatchObject({ delivery: 'failed', reason: 'user_typing' })
    expect(pty.getDeferredPromptCount(worker.id)).toBe(0)
    expect(written).toEqual(['typed mid-boot'])
  })

  it('delivers a human Chat send that arrives while starting once the CLI becomes ready', async () => {
    const { pty, service, task, worker, written, renderScreen } = await createHarness('starting')
    const pending = service.send({
      task_id: task.id,
      from_node_id: null,
      kind: 'user',
      targets: [worker.id],
      body: 'after boot',
    })
    await vi.advanceTimersByTimeAsync(500)
    expect(written).toEqual([])

    await renderScreen(IDLE_SCREEN)
    await vi.advanceTimersByTimeAsync(3000)
    expect((await pending)[0]).toMatchObject({ delivery: 'delivered' })
    expect(written).toEqual(['\x1b[200~after boot\x1b[201~', '\r'])
    expect(pty.getDeferredPromptCount(worker.id)).toBe(0)
  })

  it('keeps agent-to-agent sends waiting for prompt readiness, wrapped in an envelope, and increments unread', async () => {
    const { db, service, task, root, worker, written, renderScreen } = await createHarness()
    await renderScreen(BUSY_SCREEN)

    const pending = service.send({
      task_id: task.id,
      from_node_id: root.id,
      targets: [worker.id],
      kind: 'send',
      body: '请汇报当前进度',
    })
    await vi.advanceTimersByTimeAsync(2000)
    expect(written).toEqual([])

    await renderScreen(IDLE_SCREEN)
    // Agent sends check paste ownership ~600ms after Enter before resolving.
    await vi.advanceTimersByTimeAsync(2000)
    const result = await pending

    expect(result[0]?.delivery).toBe('delivered')
    expect(written).toHaveLength(2)
    expect(written[0]?.startsWith('\x1b[200~<studio-message ')).toBe(true)
    expect(written[0]).toContain('请汇报当前进度')
    expect(written[1]).toBe('\r')
    expect(db.getNode(worker.id)?.unread_count).toBe(1)

    const systemPending = service.send({
      task_id: task.id,
      from_node_id: null,
      kind: 'system',
      targets: [worker.id],
      body: '[Agent Studio 交互待处理]',
    })
    await vi.advanceTimersByTimeAsync(2000)
    await systemPending
    expect(db.getNode(worker.id)?.unread_count).toBe(2)
  })
})
