import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { PtyProcessSupervisor } from '../../src/kernel/pty-process.ts'
import { QUIET_SETTLE_MS, USER_COMPOSING_TIMEOUT_MS } from '../../src/kernel/pty-types.ts'
import { StudioService } from '../../src/kernel/service.ts'

const BUSY_SCREEN = '✶ Thinking…\r\n❯ \r\n  esc to interrupt'
const IDLE_SCREEN = '❯ '
const TRUST_SCREEN = [
  'Do you trust the files in this folder?',
  '/workspace/demo',
  '❯ 1. Yes, I trust this folder',
  '  2. No, exit',
  'Enter to confirm · Esc to exit',
].join('\r\n')

const dirs: string[] = []
const dbs: StudioDb[] = []
const managers: PtyManager[] = []

const createHarness = async (initial: 'idle' | 'starting' = 'idle') => {
  const rootDir = mkdtempSync(join(tmpdir(), 'studio-direct-input-'))
  dirs.push(rootDir)
  const db = new StudioDb(':memory:')
  dbs.push(db)
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  managers.push(pty)
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: () => {},
    presets: () => {},
  })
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

  const renderScreen = async (screen: string) => {
    emitData(`\x1b[2J\x1b[H\x1b[?2004h${screen}`)
    await vi.advanceTimersByTimeAsync(40)
  }

  if (initial === 'idle') {
    await renderScreen(IDLE_SCREEN)
    await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS)
  }
  expect(pty.liveNodes.get(worker.id)?.status).toBe(initial)
  return { db, pty, service, task, root, worker, written, renderScreen }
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

  it('queues a human Chat message instead of writing when an interactive confirmation is open', async () => {
    const { db, pty, service, task, worker, written, renderScreen } = await createHarness()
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

    expect(result[0]?.delivery).toBe('queued')
    expect(written).toEqual([])
    expect(pty.getDeferredPromptCount(worker.id)).toBe(1)
    expect(db.getNode(worker.id)?.unread_count).toBe(0)
  })

  it('queues a human Chat message while the user is composing in that terminal, then flushes after composing ends', async () => {
    const { pty, service, task, worker, written, renderScreen } = await createHarness()
    await renderScreen(IDLE_SCREEN)
    pty.setUserComposing(worker.id, true)

    const result = await service.send({
      task_id: task.id,
      from_node_id: null,
      kind: 'user',
      targets: [worker.id],
      body: '等你打完字',
    })
    expect(result[0]?.delivery).toBe('queued')
    expect(written).toEqual([])

    pty.setUserComposing(worker.id, false)
    await vi.advanceTimersByTimeAsync(1500)
    expect(written).toEqual(['\x1b[200~等你打完字\x1b[201~', '\r'])
  })

  it('releases stuck composing via watchdog when compositionend never arrives', async () => {
    const { pty, service, task, worker, written, renderScreen } = await createHarness()
    await renderScreen(IDLE_SCREEN)
    pty.setUserComposing(worker.id, true)

    const result = await service.send({
      task_id: task.id,
      from_node_id: null,
      kind: 'user',
      targets: [worker.id],
      body: '失焦后仍应送达',
    })
    expect(result[0]?.delivery).toBe('queued')

    await vi.advanceTimersByTimeAsync(USER_COMPOSING_TIMEOUT_MS - 1000)
    expect(written).toEqual([])

    await vi.advanceTimersByTimeAsync(2500)
    expect(written).toEqual(['\x1b[200~失焦后仍应送达\x1b[201~', '\r'])
    expect(pty.isUserTyping(worker.id)).toBe(false)
  })

  it('refreshes the composing watchdog on repeated composing=true and cancels it on false', async () => {
    const { pty, service, task, worker, written, renderScreen } = await createHarness()
    await renderScreen(IDLE_SCREEN)
    pty.setUserComposing(worker.id, true)

    const result = await service.send({
      task_id: task.id,
      from_node_id: null,
      kind: 'user',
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
    expect(written).toEqual(['\x1b[200~长组词不提前打断\x1b[201~', '\r'])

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
    const { pty, service, task, worker, written, renderScreen } = await createHarness()
    await renderScreen(IDLE_SCREEN)
    pty.writeInput(worker.id, 'a')
    pty.writeInput(worker.id, '\x7f')
    written.length = 0
    expect(pty.liveNodes.get(worker.id)?.userTyping).toBe(true)
    expect(pty.liveNodes.get(worker.id)?.userDraftChars).toBe(0)

    pty.setUserComposing(worker.id, true)
    const result = await service.send({
      task_id: task.id,
      from_node_id: null,
      kind: 'user',
      targets: [worker.id],
      body: '删空草稿后组词也不卡死',
    })
    expect(result[0]?.delivery).toBe('queued')

    pty.setUserComposing(worker.id, false)
    await vi.advanceTimersByTimeAsync(3000)
    expect(pty.isUserTyping(worker.id)).toBe(false)
    expect(written).toEqual(['\x1b[200~删空草稿后组词也不卡死\x1b[201~', '\r'])
  })

  it('keeps IME composing state across an urgent interrupt send so queued messages wait for compositionend', async () => {
    const { pty, service, task, worker, written, renderScreen } = await createHarness()
    await renderScreen(BUSY_SCREEN)
    pty.setUserComposing(worker.id, true)

    const queued = await service.send({
      task_id: task.id,
      from_node_id: null,
      kind: 'user',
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

  it('keeps the user draft when an urgent send is blocked, and clears slash-draft state after a successful urgent submit', async () => {
    const { pty, service, task, worker, written, renderScreen } = await createHarness()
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
      body: '被弹窗挡住',
      interrupt: true,
    })
    expect(blocked[0]?.delivery).toBe('queued')
    expect(written).toEqual([])
    expect(pty.liveNodes.get(worker.id)?.promptDraft).toBe('/mod')
    expect(pty.liveNodes.get(worker.id)?.draftSlashCommand).toBe(true)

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

  it('queues a human Chat message while the user has an in-progress draft in that terminal', async () => {
    const { pty, service, task, worker, written, renderScreen } = await createHarness()
    await renderScreen(IDLE_SCREEN)
    pty.writeInput(worker.id, 'git status')

    const result = await service.send({
      task_id: task.id,
      from_node_id: null,
      kind: 'user',
      targets: [worker.id],
      body: '不要覆盖我的草稿',
    })
    expect(result[0]?.delivery).toBe('queued')
    expect(written).toEqual(['git status'])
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
    await vi.advanceTimersByTimeAsync(1000)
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
    await vi.advanceTimersByTimeAsync(800)
    await systemPending
    expect(db.getNode(worker.id)?.unread_count).toBe(2)
  })
})
