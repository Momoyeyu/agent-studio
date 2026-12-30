import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dispatchRpc } from '../../src/kernel/control-rpc.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { getUserMessage, listUnconfirmedUserMessages } from '../../src/kernel/db-user-messages.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { PtyProcessSupervisor } from '../../src/kernel/pty-process.ts'
import { QUIET_SETTLE_MS } from '../../src/kernel/pty-types.ts'
import { StudioService } from '../../src/kernel/service.ts'
import type { SteerQueuedResult } from '../../src/shared/interrupt.ts'
import type { StudioEvent } from '../../src/shared/types.ts'

const BUSY_SCREEN = '✶ Thinking…\r\n❯ \r\n  esc to interrupt'
const IDLE_SCREEN = '❯ '
const MASTER = { isMaster: true, node: null }

const dirs: string[] = []
const dbs: StudioDb[] = []
const managers: PtyManager[] = []

const pastedBodies = (written: string[]): string[] =>
  written
    .filter((chunk) => chunk.startsWith('\x1b[200~'))
    .map((chunk) => chunk.replace('\x1b[200~', '').replace('\x1b[201~', ''))

const countBody = (written: string[], body: string): number =>
  written.filter((chunk) => chunk.includes(body)).length

// PTY writes await internal paste/settle timers, so every in-flight promise needs fake time to move.
const settle = async <T>(promise: Promise<T>, ms = 2000): Promise<T> => {
  promise.catch(() => {})
  await vi.advanceTimersByTimeAsync(ms)
  return promise
}

const createHarness = async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'studio-steer-queued-'))
  dirs.push(rootDir)
  vi.stubEnv('HOME', rootDir)
  vi.stubEnv('USERPROFILE', rootDir)
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(rootDir, 'claude'))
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

  const project = service.createProject({ name: 'steer', root_dir: rootDir })
  const { task, root } = await service.createTask({
    project_id: project.id,
    name: 'steer-queued',
    preset_id: 'claude',
  })
  const worker = await service.recruit(
    { task_id: task.id, parent_id: root.id, name: 'worker', preset_id: 'claude', start: false },
    root.id
  )
  await pty.start(worker.id)

  const paintScreen = (screen: string) => emitData(`\x1b[2J\x1b[H\x1b[?2004h${screen}`)
  const renderScreen = async (screen: string) => {
    paintScreen(screen)
    await vi.advanceTimersByTimeAsync(40)
  }
  await renderScreen(IDLE_SCREEN)
  await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS)
  written.length = 0

  const events: StudioEvent[] = []
  const deps = { service, broadcast: (event: StudioEvent) => events.push(event) }
  const steer = (body: Record<string, unknown>): Promise<SteerQueuedResult> =>
    dispatchRpc('message.steerQueued', body, MASTER, deps) as Promise<SteerQueuedResult>

  /**
   * Parks `bodies[0..n-2]` in `deferredPrompts` as `preempted` direct user prompts.
   * A strictReady handoff-style submit holds the writer lock without ever re-queuing itself, so
   * every direct send enqueues behind it and each newer one preempts its predecessor's epoch.
   * Leaves ~400ms before the 800ms auto-flush timer fires.
   */
  const queuePreemptedPrompts = async (bodies: string[]) => {
    await renderScreen(BUSY_SCREEN)
    const holder = pty.submitPrompt(worker.id, 'strict holder', {
      strictReady: true,
      readyTimeoutMs: 1000,
    })
    const holderRejected = expect(holder).rejects.toThrow('新会话启动超时')
    await vi.advanceTimersByTimeAsync(150)
    const pending = bodies.map((body) =>
      service.send({
        task_id: task.id,
        from_node_id: null,
        kind: 'user',
        targets: [worker.id],
        body,
      })
    )
    // Holder times out at +1000ms, preempted sends re-queue immediately, the last send clears
    // waitForPasteAck by ~+1360ms, and the deferred auto-flush is not due until +1800ms.
    await vi.advanceTimersByTimeAsync(1300)
    await holderRejected
    const results = await Promise.all(pending)
    const queued = results.slice(0, -1).map((result, index) => {
      expect(result[0]).toMatchObject({ delivery: 'queued', reason: 'preempted' })
      return { id: String(result[0]?.message_id ?? ''), body: bodies[index] ?? '' }
    })
    expect(results.at(-1)?.[0]).toMatchObject({ delivery: 'delivered' })
    expect(queued.every((item) => item.id.length > 0)).toBe(true)
    return queued
  }

  return {
    db,
    pty,
    service,
    task,
    root,
    worker,
    written,
    events,
    deps,
    steer,
    paintScreen,
    renderScreen,
    queuePreemptedPrompts,
  }
}

describe('message.steerQueued — atomic promote-to-steer (#12)', () => {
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

  it('(i) promotes a preempted queued prompt to steer exactly once with no unconfirmed card', async () => {
    const h = await createHarness()
    const [queued] = await h.queuePreemptedPrompts(['promote me', 'jump ahead'])
    const target = queued!
    expect(getUserMessage(h.db, target.id)?.delivery).toBe('pending')
    expect(countBody(h.written, target.body)).toBe(0)

    await h.renderScreen(IDLE_SCREEN)
    const result = await settle(h.steer({ messageId: target.id }))

    expect(result).toMatchObject({
      message_id: target.id,
      node_id: h.worker.id,
      status: 'steered',
      delivery: 'delivered',
      interrupt: 'already_idle',
    })
    // Let any stray auto-flush timer fire: the claimed entry must never be delivered a second time.
    await vi.advanceTimersByTimeAsync(10_000)

    const live = h.pty.liveNodes.get(h.worker.id)
    expect(countBody(h.written, target.body)).toBe(1)
    expect(live?.deferredPrompts.some((item) => item.messageId === target.id)).toBe(false)
    expect(live?.deferredPrompts).toHaveLength(0)
    expect(live?.flushTimer).toBeNull()
    expect(getUserMessage(h.db, target.id)?.delivery).toBe('unconfirmed')
    expect(listUnconfirmedUserMessages(h.db, { nodeId: h.worker.id })).toEqual([])
    expect(h.events).toContainEqual({
      type: 'messages',
      task_id: h.task.id,
      node_id: h.worker.id,
    })
  })

  it('(ii) racing auto-flush that already shifted the entry delivers exactly once', async () => {
    const h = await createHarness()
    const [queued] = await h.queuePreemptedPrompts(['race me', 'jump ahead'])
    const target = queued!
    const live = h.pty.liveNodes.get(h.worker.id)!

    // Hold the exact per-node writer lock so the auto-flush shifts `target` out of
    // `deferredPrompts` and then parks inside `writer.enqueue` ahead of the steer claim.
    let releaseLock = () => {}
    const held = new Promise<void>((resolve) => {
      releaseLock = resolve
    })
    const gate = live.writer.enqueue(() => held)
    await vi.advanceTimersByTimeAsync(1000)

    expect(live.deferredPrompts).toHaveLength(0)
    expect(live.activeDeferred?.messageId).toBe(target.id)
    expect(countBody(h.written, target.body)).toBe(0)

    const promoted = h.steer({ message_id: target.id })
    releaseLock()
    await gate
    await vi.advanceTimersByTimeAsync(10_000)
    const result = await promoted

    // The flush owned the writer lock first, so it delivered; steer must report, never re-send.
    expect(result).toMatchObject({
      message_id: target.id,
      node_id: h.worker.id,
      status: 'already_delivering',
    })
    expect(countBody(h.written, target.body)).toBe(1)
    expect(getUserMessage(h.db, target.id)?.delivery).toBe('unconfirmed')
    expect(listUnconfirmedUserMessages(h.db, { nodeId: h.worker.id })).toEqual([])
  })

  it('(iii) promoting the middle of a multi-item queue delivers it once and keeps #1/#3 order', async () => {
    const h = await createHarness()
    const queued = await h.queuePreemptedPrompts(['first', 'second', 'third', 'fourth'])
    const [first, second, third] = queued
    expect(h.pty.liveNodes.get(h.worker.id)?.deferredPrompts.map((item) => item.messageId)).toEqual(
      [first!.id, second!.id, third!.id]
    )

    await h.renderScreen(IDLE_SCREEN)
    const promoted = h.steer({ messageId: second!.id })
    // Flush is still ~300ms out, so this observes the queue right after the claim splices #2.
    await vi.advanceTimersByTimeAsync(0)
    expect(h.pty.liveNodes.get(h.worker.id)?.deferredPrompts.map((item) => item.messageId)).toEqual(
      [first!.id, third!.id]
    )
    const result = await settle(promoted, 3000)
    expect(result).toMatchObject({
      message_id: second!.id,
      status: 'steered',
      delivery: 'delivered',
    })

    await vi.advanceTimersByTimeAsync(10_000)

    expect(pastedBodies(h.written)).toEqual(['fourth', 'second', 'first', 'third'])
    expect(countBody(h.written, 'second')).toBe(1)
    expect(h.pty.liveNodes.get(h.worker.id)?.deferredPrompts).toHaveLength(0)
    for (const item of queued) {
      expect(getUserMessage(h.db, item.id)?.delivery).toBe('unconfirmed')
    }
  })

  it('(iv) repeated and concurrent steerQueued calls deliver at most once', async () => {
    const h = await createHarness()
    const [queued] = await h.queuePreemptedPrompts(['only once', 'jump ahead'])
    const target = queued!

    await h.renderScreen(IDLE_SCREEN)
    const first = h.steer({ messageId: target.id })
    const second = h.steer({ message_id: target.id })
    await vi.advanceTimersByTimeAsync(2000)
    const [a, b] = await Promise.all([first, second])
    const c = await settle(h.steer({ messageId: target.id }))
    await vi.advanceTimersByTimeAsync(10_000)

    expect([a.status, b.status, c.status].filter((s) => s === 'steered')).toHaveLength(1)
    expect([a.status, b.status, c.status].filter((s) => s === 'already_delivering')).toHaveLength(2)
    expect(countBody(h.written, target.body)).toBe(1)
    expect(getUserMessage(h.db, target.id)?.delivery).toBe('unconfirmed')
  })

  it('(v) returns not_queued for unknown, non-user, and failed rows without writing', async () => {
    const h = await createHarness()
    const before = h.written.length

    const unknown = await h.steer({ messageId: 'm-unknown' })
    expect(unknown).toEqual({ message_id: 'm-unknown', node_id: '', status: 'not_queued' })

    const agentMsg = h.db.insertMessage({
      task_id: h.task.id,
      from_node_id: h.root.id,
      to_node_id: h.worker.id,
      kind: 'send',
      body: 'agent to worker',
    })
    expect(await h.steer({ messageId: agentMsg.id })).toEqual({
      message_id: agentMsg.id,
      node_id: '',
      status: 'not_queued',
    })

    const systemMsg = h.db.insertMessage({
      task_id: h.task.id,
      from_node_id: null,
      to_node_id: h.worker.id,
      kind: 'system',
      body: 'system notice',
    })
    expect(await h.steer({ messageId: systemMsg.id })).toMatchObject({ status: 'not_queued' })

    const failedMsg = h.db.insertMessage({
      task_id: h.task.id,
      from_node_id: null,
      to_node_id: h.worker.id,
      kind: 'user',
      body: 'previously lost prompt',
    })
    h.db.setMessageDelivery(failedMsg.id, 'failed', 'not_in_session_log')
    expect(await h.steer({ message_id: failedMsg.id })).toEqual({
      message_id: failedMsg.id,
      node_id: h.worker.id,
      status: 'not_queued',
    })
    // #9's unconfirmed card owns resend for failed rows; steer must leave it untouched.
    expect(listUnconfirmedUserMessages(h.db, { nodeId: h.worker.id })).toMatchObject([
      { message_id: failedMsg.id, reason: 'not_in_session_log' },
    ])

    await expect(
      dispatchRpc(
        'message.steerQueued',
        { messageId: failedMsg.id },
        { isMaster: false, node: h.root },
        h.deps
      )
    ).rejects.toThrow()
    expect(h.written.length).toBe(before)
  })

  it('auto-starts a stopped node for a pending prompt and reports steered', async () => {
    const h = await createHarness()
    const sleeper = await h.service.recruit(
      {
        task_id: h.task.id,
        parent_id: h.root.id,
        name: 'sleeper',
        preset_id: 'claude',
        start: false,
      },
      h.root.id
    )
    const row = h.db.insertMessage({
      task_id: h.task.id,
      from_node_id: null,
      to_node_id: sleeper.id,
      kind: 'user',
      body: 'wake and steer',
    })
    expect(h.pty.isLive(sleeper.id)).toBe(false)

    const promoted = h.steer({ messageId: row.id })
    await vi.advanceTimersByTimeAsync(100)
    h.paintScreen(IDLE_SCREEN)
    await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS + 1000)
    const result = await promoted

    expect(result).toMatchObject({
      message_id: row.id,
      node_id: sleeper.id,
      status: 'steered',
      delivery: 'delivered',
    })
    expect(countBody(h.written, 'wake and steer')).toBe(1)
    expect(getUserMessage(h.db, row.id)?.delivery).toBe('unconfirmed')
  })

  it('concurrent steer calls on a stopped node deliver the pending prompt only once', async () => {
    const h = await createHarness()
    const sleeper = await h.service.recruit(
      {
        task_id: h.task.id,
        parent_id: h.root.id,
        name: 'sleeper',
        preset_id: 'claude',
        start: false,
      },
      h.root.id
    )
    const row = h.db.insertMessage({
      task_id: h.task.id,
      from_node_id: null,
      to_node_id: sleeper.id,
      kind: 'user',
      body: 'double zap while stopped',
    })
    expect(h.pty.isLive(sleeper.id)).toBe(false)

    // A stopped node has no deferred queue to claim from, so only the synchronous in-flight
    // guard keeps the second call from auto-starting and writing the same prompt again.
    const first = h.steer({ messageId: row.id })
    const second = h.steer({ message_id: row.id })
    await vi.advanceTimersByTimeAsync(100)
    h.paintScreen(IDLE_SCREEN)
    await vi.advanceTimersByTimeAsync(QUIET_SETTLE_MS + 1000)
    const results = await Promise.all([first, second])

    expect(results.map((r) => r.status).sort()).toEqual(['already_delivering', 'steered'])
    expect(countBody(h.written, 'double zap while stopped')).toBe(1)
    expect(getUserMessage(h.db, row.id)?.delivery).toBe('unconfirmed')
  })
})
