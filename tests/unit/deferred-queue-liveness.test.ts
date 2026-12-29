import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { createEventBroadcaster } from '../../src/kernel/index.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { PtyProcessSupervisor } from '../../src/kernel/pty-process.ts'
import { QUIET_SETTLE_MS } from '../../src/kernel/pty-types.ts'
import type { ControlServerHandle } from '../../src/kernel/server.ts'
import { StudioService } from '../../src/kernel/service.ts'
import type { StudioEvent } from '../../src/shared/types.ts'

const RULE = '─'.repeat(80)
const claudeScreen = (composer: string) =>
  [
    '✻ Cooked for 1m 20s · done 6:16 PM',
    '',
    RULE,
    composer,
    RULE,
    '⏵⏵ bypass permissions on (shift+tab to cycle)   ✘ Auto-update failed · Run claude doctor',
    '2% until auto-compact',
  ].join('\r\n')

const EMPTY_SCREEN = claudeScreen('❯ ')

const dirs: string[] = []
const dbs: StudioDb[] = []
const managers: PtyManager[] = []

const createHarness = async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'studio-queue-liveness-'))
  dirs.push(rootDir)
  vi.stubEnv('HOME', rootDir)
  vi.stubEnv('USERPROFILE', rootDir)
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(rootDir, 'claude'))
  const db = new StudioDb(':memory:')
  dbs.push(db)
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
      broadcast: (_event: StudioEvent) => {},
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

  const project = service.createProject({ name: 'liveness', root_dir: rootDir })
  const { task, root } = await service.createTask({
    project_id: project.id,
    name: 'queue-liveness',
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
  await renderScreen(EMPTY_SCREEN)
  await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS)
  return { db, pty, service, task, root, worker, written, renderScreen }
}

describe('deferred prompt liveness on an idle, empty composer', () => {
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

  it('delivers an agent send after Cmd+Left + typing + deleting back to an empty composer', async () => {
    const { pty, service, task, root, worker, written, renderScreen } = await createHarness()
    // xterm.js maps Cmd+Left to Ctrl+A (\x01), which drops cursor tracking; deleting the draft
    // afterwards must not leave `userTyping` latched forever on a visibly empty composer.
    pty.writeInput(worker.id, '\x01')
    pty.writeInput(worker.id, '跑呗')
    pty.writeInput(worker.id, '\x7f')
    pty.writeInput(worker.id, '\x7f')
    await renderScreen(EMPTY_SCREEN)
    written.length = 0

    const result = await service.send({
      task_id: task.id,
      from_node_id: root.id,
      kind: 'send',
      targets: [worker.id],
      body: 'should not wedge',
    })
    expect(result[0]?.delivery).toBe('queued')

    await vi.advanceTimersByTimeAsync(5000)
    expect(pty.isUserTyping(worker.id)).toBe(false)
    expect(written.some((chunk) => chunk.includes('should not wedge'))).toBe(true)
    expect(pty.getDeferredPromptCount(worker.id)).toBe(0)
  })

  it('delivers an agent send after history Up then Down returns the composer to empty', async () => {
    const { pty, service, task, root, worker, written, renderScreen } = await createHarness()
    pty.writeInput(worker.id, '\x1b[A')
    await renderScreen(claudeScreen('❯ previous prompt'))
    pty.writeInput(worker.id, '\x1b[B')
    await renderScreen(EMPTY_SCREEN)
    written.length = 0

    const result = await service.send({
      task_id: task.id,
      from_node_id: root.id,
      kind: 'send',
      targets: [worker.id],
      body: 'history navigation must not wedge',
    })
    expect(result[0]?.delivery).toBe('queued')

    await vi.advanceTimersByTimeAsync(5000)
    expect(pty.isUserTyping(worker.id)).toBe(false)
    expect(written.some((chunk) => chunk.includes('history navigation must not wedge'))).toBe(true)
    expect(pty.getDeferredPromptCount(worker.id)).toBe(0)
  })

  it('delivers a human Chat send after history Up then Down returns the composer to empty', async () => {
    const { pty, service, task, worker, written, renderScreen } = await createHarness()
    pty.writeInput(worker.id, '\x1b[A')
    await renderScreen(claudeScreen('❯ previous prompt'))
    pty.writeInput(worker.id, '\x1b[B')
    await renderScreen(EMPTY_SCREEN)
    await vi.advanceTimersByTimeAsync(3000)
    written.length = 0

    const pending = service.send({
      task_id: task.id,
      from_node_id: null,
      kind: 'user',
      targets: [worker.id],
      body: '跑呗',
    })
    await vi.advanceTimersByTimeAsync(1000)
    expect((await pending)[0]).toMatchObject({ delivery: 'delivered' })
    expect(written).toEqual(['\x1b[200~跑呗\x1b[201~', '\r'])
  })

  it('still protects a real recalled history draft and a real edited draft after Cmd+Left', async () => {
    const { pty, service, task, root, worker, written, renderScreen } = await createHarness()
    pty.writeInput(worker.id, '\x1b[A')
    await renderScreen(claudeScreen('❯ previous prompt'))
    await vi.advanceTimersByTimeAsync(5000)
    written.length = 0

    const human = await service.send({
      task_id: task.id,
      from_node_id: null,
      kind: 'user',
      targets: [worker.id],
      body: 'must not clobber recalled history',
    })
    expect(human[0]).toMatchObject({ delivery: 'failed', reason: 'user_typing' })

    const agent = await service.send({
      task_id: task.id,
      from_node_id: root.id,
      kind: 'send',
      targets: [worker.id],
      body: 'waits for recalled history',
    })
    expect(agent[0]).toMatchObject({ delivery: 'queued', reason: 'user_typing' })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(written).toEqual([])
    expect(pty.getDeferredPromptCount(worker.id)).toBe(1)

    // Clearing the recalled draft flushes the queued agent send.
    pty.writeInput(worker.id, '\x15')
    await renderScreen(EMPTY_SCREEN)
    await vi.advanceTimersByTimeAsync(2500)
    expect(written.some((chunk) => chunk.includes('waits for recalled history'))).toBe(true)
  })

  it('releases a tracked draft deleted with Option+Backspace so Chat sends are not wedged', async () => {
    const { pty, service, task, worker, written, renderScreen } = await createHarness()
    // macOS Option+Backspace sends ESC DEL, deleting a whole word in the CLI; the tracker cannot
    // count that span, so it must re-sync against the visibly empty composer.
    pty.writeInput(worker.id, 'hello world')
    pty.writeInput(worker.id, '\u001b\u007f')
    pty.writeInput(worker.id, '\u001b\u007f')
    await renderScreen(EMPTY_SCREEN)
    await vi.advanceTimersByTimeAsync(3000)
    written.length = 0

    expect(pty.isUserTyping(worker.id)).toBe(false)
    const pending = service.send({
      task_id: task.id,
      from_node_id: null,
      kind: 'user',
      targets: [worker.id],
      body: 'after option backspace',
    })
    await vi.advanceTimersByTimeAsync(1000)
    expect((await pending)[0]).toMatchObject({ delivery: 'delivered' })
    expect(written).toEqual(['\x1b[200~after option backspace\x1b[201~', '\r'])
  })

  it('keeps draft protection when Option+Backspace leaves remaining text in the composer', async () => {
    const { pty, service, task, worker, written, renderScreen } = await createHarness()
    pty.writeInput(worker.id, 'hello world')
    pty.writeInput(worker.id, '\u001b\u007f')
    await renderScreen(claudeScreen('❯ hello '))
    await vi.advanceTimersByTimeAsync(3000)
    written.length = 0

    expect(pty.isUserTyping(worker.id)).toBe(true)
    const result = await service.send({
      task_id: task.id,
      from_node_id: null,
      kind: 'user',
      targets: [worker.id],
      body: 'must not clobber remaining draft',
    })
    expect(result[0]).toMatchObject({ delivery: 'failed', reason: 'user_typing' })
    expect(written).toEqual([])
  })

  it('keeps a retry timer armed for every queued prompt so no defer path can wedge forever', async () => {
    const { pty, service, task, root, worker, written } = await createHarness()
    const live = pty.liveNodes.get(worker.id)!
    live.hasUnsubmittedPaste = true

    const result = await service.send({
      task_id: task.id,
      from_node_id: root.id,
      kind: 'send',
      targets: [worker.id],
      body: 'queued behind protected input',
    })
    expect(result[0]?.delivery).toBe('queued')
    expect(pty.getDeferredPromptCount(worker.id)).toBe(1)
    expect(live.flushTimer).not.toBeNull()

    // Even if the blocking state clears without any tracker/keys hook firing, the queue recovers.
    live.hasUnsubmittedPaste = false
    await vi.advanceTimersByTimeAsync(4000)
    expect(written.some((chunk) => chunk.includes('queued behind protected input'))).toBe(true)
    expect(pty.getDeferredPromptCount(worker.id)).toBe(0)
  })
})
