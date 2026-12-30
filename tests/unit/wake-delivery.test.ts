import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import {
  ensureNodeSessionSegment,
  listSessionSegments,
} from '../../src/kernel/db-session-segments.ts'
import { PtyLifecycle } from '../../src/kernel/pty-lifecycle.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import type { LiveNode } from '../../src/kernel/pty-types.ts'
import { StudioRpcError } from '../../src/kernel/rpc-error.ts'
import {
  DisconnectRecovery,
  WakeDelivery,
  type WakeDeliveryDeps,
} from '../../src/kernel/wake-delivery.ts'
import type { AgentNode, MessageKind, NodeStatus } from '../../src/shared/types.ts'

const SID_WORKER = '11111111-1111-4111-8111-111111111111'
const SID_SHARED = '22222222-2222-4222-8222-222222222222'
const dbs: StudioDb[] = []

afterEach(() => {
  vi.useRealTimers()
  for (const db of dbs.splice(0)) db.close()
})

const deferred = <T>() => {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const newDb = (): StudioDb => {
  const db = new StudioDb(':memory:')
  dbs.push(db)
  return db
}

const nodeInput = (
  id: string,
  name: string,
  parentId: string | null,
  status: NodeStatus,
  sessionId: string | null = null
) => ({
  id,
  task_id: 't-1',
  parent_id: parentId,
  name,
  role: (parentId ? 'worker' : 'leader') as AgentNode['role'],
  emoji: null,
  preset_id: 'claude',
  model: null,
  mode: 'default' as const,
  startup_command: null,
  cwd: '/tmp/wake-delivery-test',
  status,
  session_id: sessionId,
  last_active_at: 1000,
  exit_code: null,
})

const addNode = (
  db: StudioDb,
  id: string,
  name: string,
  parentId: string | null,
  status: NodeStatus,
  sessionId: string | null = null
): AgentNode => db.createNode(nodeInput(id, name, parentId, status, sessionId)).node

const seed = (db: StudioDb) => {
  const project = db.createProject({ name: 'wake', root_dir: '/tmp/wake-delivery-test' })
  const leader: AgentNode = {
    ...nodeInput('n-leader', 'leader', null, 'idle'),
    sort_order: 0,
    unread_count: 0,
    created_at: 1000,
    updated_at: 1000,
  }
  db.insertTaskWithRoot(
    {
      id: 't-1',
      project_id: project.id,
      name: 'wake-task',
      root_node_id: leader.id,
      created_at: 1000,
      updated_at: 1000,
    },
    leader,
    'token'
  )
  const worker = addNode(db, 'n-worker', 'worker', leader.id, 'stopped', SID_WORKER)
  ensureNodeSessionSegment(db.db, worker, 1000)
  return { leader, worker }
}

const makePty = (db: StudioDb) => {
  const live = new Map<string, Pick<LiveNode, 'status' | 'incarnation'>>()
  const statusAtStart: Array<NodeStatus | undefined> = []
  const pty: WakeDeliveryDeps['pty'] = {
    liveNodes: live,
    isLive: (id) => live.has(id),
    start: vi.fn(async (id: string) => {
      statusAtStart.push(db.getNode(id)?.status)
      live.set(id, { status: 'idle', incarnation: 1 })
    }),
    submitPrompt: vi.fn(async (_id: string, _text: string, options) => {
      options?.onDelivered?.()
      return 'delivered' as const
    }),
    writeInput: vi.fn(),
    appendNotice: vi.fn(),
    isUserTyping: vi.fn(() => false),
    waitUntilReadyForRecovery: vi.fn(async () => ({ ready: true, incarnation: 1 })),
  }
  return { pty, live, statusAtStart }
}

const makeDelivery = (db: StudioDb, pty = makePty(db).pty) => {
  const emitNodes = vi.fn()
  const onSessionIssue = vi.fn()
  const onInputRejected = vi.fn()
  const delivery = new WakeDelivery({ db, pty, emitNodes, onSessionIssue, onInputRejected })
  return { delivery, pty, emitNodes, onSessionIssue, onInputRejected }
}

const sendVia = (
  db: StudioDb,
  delivery: WakeDelivery,
  target: AgentNode,
  fromNode: AgentNode | null,
  kind: MessageKind,
  body = 'hello'
) => {
  const msg = db.insertMessage({
    task_id: target.task_id,
    from_node_id: fromNode?.id ?? null,
    to_node_id: target.id,
    kind,
    body,
  })
  return delivery.deliverMessage({ target, messageId: msg.id, payload: body, fromNode, kind })
}

describe('WakeDelivery on-demand lifecycle', () => {
  it('coalesces concurrent agent wakes, activates before spawn, waits for readiness, and delivers once per message', async () => {
    vi.useFakeTimers()
    const db = newDb()
    const { leader, worker } = seed(db)
    const startGate = deferred<void>()
    const readyGate = deferred<{ ready: boolean; incarnation: number }>()
    const { pty, live, statusAtStart } = makePty(db)
    pty.start = vi.fn(async (id: string) => {
      statusAtStart.push(db.getNode(id)?.status)
      await startGate.promise
      live.set(id, { status: 'idle', incarnation: 1 })
    })
    pty.waitUntilReadyForRecovery = vi.fn(() => readyGate.promise)
    const { delivery } = makeDelivery(db, pty)

    const first = sendVia(db, delivery, worker, leader, 'send', 'one')
    const second = sendVia(db, delivery, worker, leader, 'send', 'two')
    await vi.advanceTimersByTimeAsync(0)
    expect(pty.start).toHaveBeenCalledTimes(1)
    expect(statusAtStart).toEqual(['starting'])

    startGate.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(pty.waitUntilReadyForRecovery).toHaveBeenCalledTimes(1)
    expect(pty.submitPrompt).not.toHaveBeenCalled()

    readyGate.resolve({ ready: true, incarnation: 1 })
    await expect(first).resolves.toMatchObject({ delivery: 'delivered' })
    await expect(second).resolves.toMatchObject({ delivery: 'delivered' })
    expect(pty.submitPrompt).toHaveBeenCalledTimes(2)
    expect(db.getNode(worker.id)?.user_stopped).toBe(0)
  })

  it.each([
    'selection',
    'chat',
  ])('shares the spawn but not the readiness policy, %s first', async (first) => {
    const db = newDb()
    const { worker } = seed(db)
    const { pty, live } = makePty(db)
    const { delivery } = makeDelivery(db, pty)
    const start = deferred<void>()
    const ready = deferred<{ ready: false; incarnation: number; reason: 'interaction' }>()
    vi.mocked(pty.start).mockImplementation(async (id) => {
      await start.promise
      live.set(id, { status: 'starting', incarnation: 1 })
    })
    vi.mocked(pty.waitUntilReadyForRecovery).mockReturnValue(ready.promise)
    const select = () => delivery.wake(worker.id, { allowSessionIssue: true, waitReady: false })
    const send = () => sendVia(db, delivery, worker, null, 'user')
    const selected = first === 'selection' ? select() : null
    const chat = send()
    const selection = selected ?? select()
    start.resolve()
    await expect(selection).resolves.toEqual({ ok: true })
    expect(pty.start).toHaveBeenCalledTimes(1)
    expect(pty.waitUntilReadyForRecovery).toHaveBeenCalledTimes(1)
    expect(pty.submitPrompt).not.toHaveBeenCalled()
    expect(delivery.isWaking(worker.id)).toBe(true)
    ready.resolve({ ready: false, incarnation: 1, reason: 'interaction' })
    await expect(chat).resolves.toMatchObject({ delivery: 'failed', reason: 'interaction' })
    expect(db.listMessages(worker.task_id, worker.id)[0]?.delivery).toBe('failed')
    expect(pty.submitPrompt).not.toHaveBeenCalled()
    expect(delivery.isWaking(worker.id)).toBe(false)
  })

  it('waits for a selected node still starting and never submits to a replacement PTY', async () => {
    const db = newDb()
    const { worker } = seed(db)
    const { pty, live } = makePty(db)
    const { delivery } = makeDelivery(db, pty)
    live.set(worker.id, { status: 'starting', incarnation: 1 })
    vi.mocked(pty.waitUntilReadyForRecovery).mockImplementation(async () => {
      live.set(worker.id, { status: 'idle', incarnation: 2 })
      return { ready: true, incarnation: 1 }
    })
    const result = await sendVia(db, delivery, worker, null, 'user')
    expect(result).toMatchObject({ delivery: 'failed', reason: 'stopped' })
    expect(pty.start).not.toHaveBeenCalled()
    expect(pty.submitPrompt).not.toHaveBeenCalled()
  })

  it.each(['chat', 'input'])('rechecks PTY ownership just before %s is written', async (kind) => {
    const db = newDb()
    const { worker } = seed(db)
    const { pty, live } = makePty(db)
    const { delivery } = makeDelivery(db, pty)
    const checking = deferred<void>()
    const ready = deferred<{ ready: boolean; incarnation: number }>()
    vi.mocked(pty.waitUntilReadyForRecovery).mockImplementation(() => {
      checking.resolve()
      return ready.promise
    })
    const pending =
      kind === 'chat'
        ? sendVia(db, delivery, worker, null, 'user')
        : delivery.sendTerminalInput(worker.id, 'pending input')
    await checking.promise
    ready.resolve({ ready: true, incarnation: 1 })
    queueMicrotask(() => live.set(worker.id, { status: 'idle', incarnation: 2 }))
    if (kind === 'chat') {
      await expect(pending).resolves.toMatchObject({ delivery: 'failed', reason: 'stopped' })
      expect(db.listMessages(worker.task_id, worker.id)[0]?.delivery).toBe('failed')
    } else {
      await expect(pending).rejects.toThrow()
    }
    expect(pty.writeInput).not.toHaveBeenCalled()
    expect(pty.submitPrompt).not.toHaveBeenCalled()
    expect(delivery.isWaking(worker.id)).toBe(false)
  })

  it('ignores legacy user_stopped=1 rows and wakes for both agent and human sends', async () => {
    const db = newDb()
    const { leader, worker } = seed(db)
    db.updateNode(worker.id, { user_stopped: 1 })
    const { delivery, pty } = makeDelivery(db)

    const agent = await sendVia(db, delivery, db.getNode(worker.id) ?? worker, leader, 'send')
    expect(agent).toMatchObject({ delivery: 'delivered' })
    expect(pty.start).toHaveBeenCalledTimes(1)

    const human = await sendVia(db, delivery, db.getNode(worker.id) ?? worker, null, 'user')
    expect(human).toMatchObject({ delivery: 'delivered' })
    expect(pty.start).toHaveBeenCalledTimes(1)
    expect(pty.submitPrompt).toHaveBeenCalledTimes(2)
  })

  it('returns failed with the real reason on spawn error or readiness timeout without submitting', async () => {
    const db = newDb()
    const { leader, worker } = seed(db)
    const { pty } = makePty(db)
    pty.start = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:9000')
    })
    const { delivery } = makeDelivery(db, pty)
    const spawnFail = await sendVia(db, delivery, worker, leader, 'send')
    expect(spawnFail).toMatchObject({
      delivery: 'failed',
      reason: 'connect ECONNREFUSED 127.0.0.1:9000',
    })
    expect(pty.submitPrompt).not.toHaveBeenCalled()

    const { pty: pty2 } = makePty(db)
    pty2.waitUntilReadyForRecovery = vi.fn(async () => ({
      ready: false,
      reason: 'timeout' as const,
      incarnation: 1,
    }))
    const slow = makeDelivery(db, pty2).delivery
    const timeout = await sendVia(db, slow, worker, leader, 'send')
    expect(timeout).toMatchObject({ delivery: 'failed', reason: 'timeout' })
    expect(pty2.submitPrompt).not.toHaveBeenCalled()
    const messages = db.listMessages('t-1', worker.id)
    expect(messages.every((m) => m.delivery === 'failed')).toBe(true)
  })

  it('hands a live starting node to submitPrompt when readiness ends on user input or a draft-hidden prompt', async () => {
    const db = newDb()
    const { worker } = seed(db)

    const typedDuringWait = makePty(db)
    typedDuringWait.live.set(worker.id, { status: 'starting', incarnation: 1 })
    typedDuringWait.pty.waitUntilReadyForRecovery = vi.fn(async () => ({
      ready: false,
      reason: 'user_input' as const,
      incarnation: 1,
    }))
    const typedResult = await sendVia(
      db,
      makeDelivery(db, typedDuringWait.pty).delivery,
      worker,
      null,
      'user'
    )
    expect(typedResult).toMatchObject({ delivery: 'delivered' })
    expect(typedDuringWait.pty.submitPrompt).toHaveBeenCalledTimes(1)

    const draftHiddenPrompt = makePty(db)
    draftHiddenPrompt.live.set(worker.id, { status: 'starting', incarnation: 1 })
    draftHiddenPrompt.pty.waitUntilReadyForRecovery = vi.fn(async () => ({
      ready: false,
      reason: 'timeout' as const,
      incarnation: 1,
    }))
    draftHiddenPrompt.pty.isUserTyping = vi.fn(() => true)
    draftHiddenPrompt.pty.submitPrompt = vi.fn(async () => {
      throw new StudioRpcError('终端有未发送的输入，请先发送或清空终端草稿', {
        code: 'user_typing',
      })
    })
    const draftResult = await sendVia(
      db,
      makeDelivery(db, draftHiddenPrompt.pty).delivery,
      worker,
      null,
      'user'
    )
    expect(draftResult).toMatchObject({ delivery: 'failed', reason: 'user_typing' })
    expect(draftHiddenPrompt.pty.submitPrompt).toHaveBeenCalledTimes(1)
    expect(db.listMessages('t-1', worker.id).at(-1)?.delivery).toBe('failed')
  })

  it('still fails a cold wake on user_input because no live node owns the draft', async () => {
    const db = newDb()
    const { worker } = seed(db)
    const { pty, live } = makePty(db)
    pty.waitUntilReadyForRecovery = vi.fn(async () => {
      live.delete(worker.id)
      return { ready: false, reason: 'user_input' as const, incarnation: 1 }
    })
    const result = await sendVia(db, makeDelivery(db, pty).delivery, worker, null, 'user')
    expect(result).toMatchObject({ delivery: 'failed', reason: 'user_input' })
    expect(pty.submitPrompt).not.toHaveBeenCalled()
  })

  it('CUA sleep preserves session_id, open segment, and user_stopped=0', async () => {
    const db = newDb()
    const { worker } = seed(db)
    const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))

    await pty.stop(worker.id)
    const node = db.getNode(worker.id)
    expect(node).toMatchObject({ status: 'stopped', user_stopped: 0, session_id: SID_WORKER })
    expect(listSessionSegments(db.db, worker.id).some((s) => s.ended_at === null)).toBe(true)
  })

  it('CUA wake sets starting first so owner conflicts block spawn transactionally', async () => {
    const db = newDb()
    const { leader } = seed(db)
    const peer = addNode(db, 'n-peer', 'peer', leader.id, 'idle', SID_SHARED)
    ensureNodeSessionSegment(db.db, peer, 500)
    const contender = addNode(db, 'n-contender', 'contender', leader.id, 'stopped', null)
    ensureNodeSessionSegment(db.db, contender, 900)
    db.prepare('UPDATE nodes SET session_id = ? WHERE id = ?').run(SID_SHARED, contender.id)

    const { delivery, pty, onSessionIssue } = makeDelivery(db)
    const result = await sendVia(
      db,
      delivery,
      db.getNode(contender.id) ?? contender,
      leader,
      'send'
    )
    expect(result).toMatchObject({ delivery: 'failed', reason: 'session_issue:owner_conflict' })
    expect(pty.start).not.toHaveBeenCalled()
    expect(onSessionIssue).toHaveBeenCalledWith(contender.id, 'owner_conflict', 'peer')
    expect(db.getNode(contender.id)).toMatchObject({
      status: 'stopped',
      session_issue: 'owner_conflict',
    })
  })

  it('buffers exactly 4096 UTF-8 bytes FIFO during wake and clears with a notice on failure', async () => {
    const db = newDb()
    const { worker } = seed(db)
    const readyGate = deferred<{ ready: boolean; incarnation: number }>()
    const { pty } = makePty(db)
    pty.waitUntilReadyForRecovery = vi.fn(() => readyGate.promise)
    const { delivery } = makeDelivery(db, pty)

    const pending = [
      delivery.sendTerminalInput(worker.id, '测'.repeat(1365)),
      delivery.sendTerminalInput(worker.id, '\r'),
    ]
    await Promise.resolve()
    expect(pty.writeInput).not.toHaveBeenCalled()
    readyGate.resolve({ ready: true, incarnation: 1 })
    await Promise.all(pending)
    expect(pty.writeInput).toHaveBeenCalledTimes(2)
    expect(pty.writeInput).toHaveBeenNthCalledWith(1, worker.id, '测'.repeat(1365))
    expect(pty.writeInput).toHaveBeenNthCalledWith(2, worker.id, '\r')

    pty.writeInput = vi.fn()
    db.updateNode(worker.id, { session_issue: 'missing_transcript' })
    const failing = makeDelivery(db, { ...pty, isLive: () => false }).delivery
    await expect(failing.sendTerminalInput(worker.id, 'keystroke')).rejects.toThrow(
      'session_issue:missing_transcript'
    )
    expect(pty.writeInput).not.toHaveBeenCalled()
    expect(pty.appendNotice).toHaveBeenCalledWith(
      expect.objectContaining({ id: worker.id }),
      expect.stringContaining('session_issue:missing_transcript')
    )
  })

  it.each([
    'x'.repeat(4096),
    '界'.repeat(1366),
    `\x1b[200~${'x'.repeat(8192)}\x1b[201~`,
  ])('rejects the whole overflowing wake batch, including trailing Enter, case %#', async (paste) => {
    const db = newDb()
    const { worker } = seed(db)
    const { delivery, pty, onInputRejected } = makeDelivery(db)
    const selection = delivery.wake(worker.id, { allowSessionIssue: true, waitReady: false })
    const writes = [paste, '\r'].map((chunk) => delivery.sendTerminalInput(worker.id, chunk))
    const results = await Promise.allSettled(writes)
    await selection
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected'])
    expect(pty.writeInput).not.toHaveBeenCalled()
    expect(pty.appendNotice).toHaveBeenCalledTimes(1)
    expect(onInputRejected).toHaveBeenCalledExactlyOnceWith(
      worker.id,
      '唤醒期间输入超过 4096 字节，未发送本次输入'
    )
    expect(pty.appendNotice).toHaveBeenCalledWith(
      expect.objectContaining({ id: worker.id }),
      expect.stringMatching(/4096.*未发送/)
    )
    expect(delivery.isWaking(worker.id)).toBe(false)
    await delivery.sendTerminalInput(worker.id, 'new')
    expect(pty.writeInput).toHaveBeenCalledExactlyOnceWith(worker.id, 'new')
  })

  it('never drains a replacement batch when the previous wake settles late', async () => {
    vi.useFakeTimers()
    const db = newDb()
    const { worker } = seed(db)
    const { pty, live } = makePty(db)
    const { delivery } = makeDelivery(db, pty)
    const first = deferred<{ ready: boolean; incarnation: number }>()
    const second = deferred<{ ready: boolean; incarnation: number }>()
    vi.mocked(pty.waitUntilReadyForRecovery)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    const previous = delivery.sendTerminalInput(worker.id, 'old')
    await vi.advanceTimersByTimeAsync(0)
    delivery.cancel(worker.id)
    live.delete(worker.id)
    vi.mocked(pty.start).mockImplementationOnce(async (id) => {
      live.set(id, { status: 'idle', incarnation: 2 })
    })
    const next = delivery.sendTerminalInput(worker.id, 'new')
    await vi.advanceTimersByTimeAsync(0)
    first.resolve({ ready: true, incarnation: 1 })
    await expect(previous).rejects.toThrow('未发送')
    expect(pty.writeInput).not.toHaveBeenCalled()
    expect(pty.appendNotice).not.toHaveBeenCalled()
    second.resolve({ ready: true, incarnation: 2 })
    await expect(next).resolves.toEqual({ ok: true })
    expect(pty.writeInput).toHaveBeenCalledExactlyOnceWith(worker.id, 'new')
  })

  it('blocks terminal input on spawn_fault nodes, keeps the issue, and writes a clear unsent notice', async () => {
    const db = newDb()
    const { worker } = seed(db)
    const detail =
      'API Error: connect ECONNREFUSED 127.0.0.1:18765\nCheck that the local daemon is running.'
    db.updateNode(worker.id, { session_issue: 'spawn_fault', session_issue_detail: detail })
    const { pty } = makePty(db)
    const { delivery } = makeDelivery(db, pty)

    await expect(delivery.sendTerminalInput(worker.id, 'echo RC\r')).rejects.toThrow(
      'session_issue:spawn_fault'
    )
    expect(pty.start).not.toHaveBeenCalled()
    expect(pty.writeInput).not.toHaveBeenCalled()
    expect(pty.submitPrompt).not.toHaveBeenCalled()
    expect(db.getNode(worker.id)).toMatchObject({
      status: 'stopped',
      session_issue: 'spawn_fault',
      session_issue_detail: detail,
    })
    expect(pty.appendNotice).toHaveBeenCalledWith(
      expect.objectContaining({ id: worker.id }),
      expect.stringMatching(/唤醒失败：.*session_issue:spawn_fault.*未发送本次输入/)
    )
    expect(pty.appendNotice).toHaveBeenCalledWith(
      expect.objectContaining({ id: worker.id }),
      expect.stringContaining('重试启动')
    )
  })

  it('points owner_conflict terminal notices to 解除占用并恢复 while missing_transcript keeps 重试恢复', async () => {
    for (const issue of ['owner_conflict', 'missing_transcript'] as const) {
      const db = newDb()
      const { worker } = seed(db)
      db.updateNode(worker.id, { session_issue: issue, session_issue_detail: 'detail' })
      const { delivery, pty } = makeDelivery(db)
      await expect(delivery.sendTerminalInput(worker.id, 'echo hi\r')).rejects.toThrow(
        `session_issue:${issue}`
      )
      const notice = String(vi.mocked(pty.appendNotice).mock.calls[0]?.[1] ?? '')
      expect(notice).toContain('以新会话启动')
      if (issue === 'owner_conflict') {
        expect(notice).toContain('解除占用并恢复')
        expect(notice).not.toContain('重试恢复')
      } else {
        expect(notice).toContain('重试恢复')
      }
    }
  })

  it('blocks human and agent chat messages on every session_issue without starting or clearing it', async () => {
    const issues = ['spawn_fault', 'missing_transcript', 'owner_conflict'] as const
    for (const issue of issues) {
      const db = newDb()
      const { leader, worker } = seed(db)
      db.updateNode(worker.id, { session_issue: issue, session_issue_detail: `detail-${issue}` })
      const { delivery, pty } = makeDelivery(db)
      const target = db.getNode(worker.id) ?? worker

      const human = await sendVia(db, delivery, target, null, 'user', 'hello from user')
      expect(human, `human on ${issue}`).toMatchObject({
        delivery: 'failed',
        reason: `session_issue:${issue}`,
      })
      const agent = await sendVia(db, delivery, target, leader, 'send', 'hello from agent')
      expect(agent, `agent on ${issue}`).toMatchObject({
        delivery: 'failed',
        reason: `session_issue:${issue}`,
      })
      expect(pty.start).not.toHaveBeenCalled()
      expect(pty.submitPrompt).not.toHaveBeenCalled()
      expect(db.getNode(worker.id), `issue ${issue}`).toMatchObject({
        status: 'stopped',
        session_issue: issue,
        session_issue_detail: `detail-${issue}`,
      })
      expect(db.listMessages('t-1', worker.id).every((m) => m.delivery === 'failed')).toBe(true)
    }
  })

  it.each([
    true,
    false,
  ])('fails a pasted but unsubmitted message, interrupt=%s', async (interrupt) => {
    const db = newDb()
    const { leader, worker } = seed(db)
    const { pty, live } = makePty(db)
    live.set(worker.id, { status: 'running', incarnation: 1 })
    const { delivery, onInputRejected } = makeDelivery(db, pty)
    const record = vi.spyOn(db, 'setMessageDelivery')
    vi.mocked(pty.submitPrompt).mockImplementationOnce(async (_id, _text, options) => {
      options?.onOutcome?.({
        delivery: 'queued',
        reason: 'pasted_before_blocker',
        written: true,
      })
      options?.onFailed?.({ code: 'pasted_before_blocker' })
      return 'queued'
    })
    const message = db.insertMessage({
      task_id: worker.task_id,
      from_node_id: interrupt ? leader.id : null,
      to_node_id: worker.id,
      kind: interrupt ? 'send' : 'user',
      body: 'check terminal',
    })
    const result = await delivery.deliverMessage({
      target: worker,
      messageId: message.id,
      fromNode: interrupt ? leader : null,
      kind: message.kind,
      payload: message.body,
      interrupt,
    })
    expect(result).toMatchObject({ delivery: 'failed', reason: 'pasted_before_blocker' })
    expect(result.interrupt).toBe(interrupt ? 'blocked' : undefined)
    expect(db.listMessages(worker.task_id, worker.id)[0]).toMatchObject({
      delivery: 'failed',
      delivered_at: null,
    })
    expect(pty.submitPrompt).toHaveBeenCalledOnce()
    expect(record).toHaveBeenCalledExactlyOnceWith(message.id, 'failed', 'pasted_before_blocker')
    expect(onInputRejected).not.toHaveBeenCalled()
  })

  it('surfaces a late partial paste once the request has already returned queued', async () => {
    const db = newDb()
    const { worker } = seed(db)
    const { delivery, pty, onInputRejected } = makeDelivery(db)
    vi.mocked(pty.submitPrompt).mockResolvedValueOnce('queued')
    const result = await sendVia(db, delivery, worker, null, 'user')
    expect(result.delivery).toBe('queued')
    expect(onInputRejected).not.toHaveBeenCalled()
    const callbacks = vi.mocked(pty.submitPrompt).mock.calls[0]?.[2]
    callbacks?.onFailed?.({ code: 'pasted_before_blocker' })
    expect(onInputRejected).toHaveBeenCalledExactlyOnceWith(worker.id, '已贴未提交，请检查终端')
    expect(db.listMessages(worker.task_id, worker.id)[0]?.delivery).toBe('failed')
  })

  it('maps interrupt outcomes truthfully and keeps DB delivery consistent for still_busy vs deferred', async () => {
    const db = newDb()
    const { leader, worker } = seed(db)
    const { pty, live } = makePty(db)
    live.set(worker.id, { status: 'idle', incarnation: 1 })
    const { delivery } = makeDelivery(db, pty)
    const target = db.getNode(worker.id) ?? worker

    const sendInterrupt = (body: string, autoStart?: boolean) => {
      const msg = db.insertMessage({
        task_id: target.task_id,
        from_node_id: leader.id,
        to_node_id: target.id,
        kind: 'send',
        body,
      })
      return delivery
        .deliverMessage({
          target,
          messageId: msg.id,
          payload: body,
          fromNode: leader,
          kind: 'send',
          interrupt: true,
          autoStart,
        })
        .then((res) => ({ res, msgId: msg.id }))
    }

    vi.mocked(pty.submitPrompt).mockImplementationOnce(async (_id, _text, options) => {
      options?.onOutcome?.({ delivery: 'delivered', action: 'steered', written: true })
      return 'delivered'
    })
    const steered = await sendInterrupt('steer me')
    expect(steered.res).toMatchObject({ delivery: 'delivered', interrupt: 'steered' })
    expect(db.listMessages('t-1', worker.id).find((m) => m.id === steered.msgId)?.delivery).toBe(
      'delivered'
    )

    vi.mocked(pty.submitPrompt).mockImplementationOnce(async (_id, _text, options) => {
      options?.onOutcome?.({
        delivery: 'queued',
        action: 'submitted',
        reason: 'still_busy',
        written: true,
      })
      return 'queued'
    })
    const stillBusy = await sendInterrupt('still busy')
    expect(stillBusy.res).toMatchObject({
      delivery: 'queued',
      reason: 'still_busy',
      interrupt: 'queued',
    })
    expect(db.listMessages('t-1', worker.id).find((m) => m.id === stillBusy.msgId)?.delivery).toBe(
      'delivered'
    )

    vi.mocked(pty.submitPrompt).mockImplementationOnce(async (_id, _text, options) => {
      options?.onOutcome?.({
        delivery: 'queued',
        action: 'blocked',
        reason: 'interaction_blocked',
        written: false,
      })
      return 'queued'
    })
    const blocked = await sendInterrupt('blocked')
    expect(blocked.res).toMatchObject({
      delivery: 'queued',
      reason: 'interaction_blocked',
      interrupt: 'queued',
    })
    expect(db.listMessages('t-1', worker.id).find((m) => m.id === blocked.msgId)?.delivery).toBe(
      'pending'
    )

    live.delete(worker.id)
    const notRunning = await sendInterrupt('stopped', false)
    expect(notRunning.res).toMatchObject({
      delivery: 'failed',
      reason: 'node_not_running',
      interrupt: 'not_running',
    })
    expect(db.listMessages('t-1', worker.id).find((m) => m.id === notRunning.msgId)?.delivery).toBe(
      'failed'
    )
    expect(pty.start).not.toHaveBeenCalled()
  })
})

describe('DisconnectRecovery', () => {
  const setupRecovery = () => {
    const db = newDb()
    const { worker } = seed(db)
    db.updateNode(worker.id, { status: 'running' })
    const liveNode = {
      nodeId: worker.id,
      status: 'running',
      userStopped: false,
      userComposing: false,
      userTyping: false,
      userDraftChars: 0,
      promptDraft: '',
    } as LiveNode
    const liveNodes = new Map<string, LiveNode>([[worker.id, liveNode]])
    const lifecycle = new PtyLifecycle()
    const statuses: Array<NodeStatus | undefined> = []
    const manager = {
      stop: vi.fn(async () => {
        const current = liveNodes.get(worker.id)
        if (current) recovery.release(current)
        liveNodes.delete(worker.id)
        db.updateNode(worker.id, { status: 'stopped' })
      }),
      start: vi.fn(async () => {
        statuses.push(db.getNode(worker.id)?.status)
        const next = { ...liveNode, status: 'running' } as LiveNode
        liveNodes.set(worker.id, next)
        recovery.attach(next)
        db.updateNode(worker.id, { status: 'running' })
      }),
    }
    const recovery = new DisconnectRecovery({ db, liveNodes, lifecycle, manager })
    const setStatus = recovery.wrapSetStatus((id, status) => {
      const current = liveNodes.get(id)
      if (current) current.status = status
      db.updateNode(id, { status })
    })
    recovery.attach(liveNode)
    return { db, worker, liveNode, liveNodes, lifecycle, manager, recovery, setStatus, statuses }
  }

  const flushRestart = async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  }

  it('restarts preserving session_id when idle after mid-response disconnect with no draft', async () => {
    const { db, worker, manager, recovery, setStatus, statuses } = setupRecovery()
    recovery.noteOutput(worker.id, 'stream disconnected unexpectedly')
    setStatus(worker.id, 'idle')
    await Promise.resolve()
    await Promise.resolve()
    expect(manager.stop).toHaveBeenCalledTimes(1)
    expect(manager.start).toHaveBeenCalledTimes(1)
    expect(statuses).toEqual(['starting'])
    expect(db.getNode(worker.id)?.session_id).toBe(SID_WORKER)
    expect(db.listMessages('t-1', 'n-leader')).toHaveLength(0)
  })

  it('notifies parent with restart guidance instead of stealing focus when a draft is active', async () => {
    const { db, worker, liveNode, manager, recovery, setStatus } = setupRecovery()
    liveNode.promptDraft = 'half typed'
    recovery.noteOutput(worker.id, 'read ECONNRESET')
    setStatus(worker.id, 'idle')
    await Promise.resolve()
    expect(manager.stop).not.toHaveBeenCalled()
    expect(manager.start).not.toHaveBeenCalled()
    const notices = db.listMessages('t-1', 'n-leader')
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ kind: 'system' })
    expect(notices[0]?.body).toContain('studio restart @worker')
    expect(db.getNode('n-leader')?.unread_count).toBe(1)
  })

  it('never auto-restarts when spawn_fault circuit breaker or session_issue blocks recovery', async () => {
    const fused = setupRecovery()
    fused.lifecycle.markSpawnFault(fused.worker.id)
    fused.recovery.noteOutput(fused.worker.id, 'socket hang up')
    fused.setStatus(fused.worker.id, 'idle')
    await Promise.resolve()
    expect(fused.manager.stop).not.toHaveBeenCalled()
    expect(fused.manager.start).not.toHaveBeenCalled()

    const issued = setupRecovery()
    issued.db.updateNode(issued.worker.id, { session_issue: 'missing_transcript' })
    issued.recovery.noteOutput(issued.worker.id, 'socket hang up')
    issued.setStatus(issued.worker.id, 'idle')
    await Promise.resolve()
    expect(issued.manager.stop).not.toHaveBeenCalled()
    expect(issued.manager.start).not.toHaveBeenCalled()
  })

  it('ignores release from a stale live entry so late teardown keeps the replacement monitor', async () => {
    const { worker, liveNode, manager, recovery, setStatus } = setupRecovery()
    const stale = { ...liveNode }
    recovery.attach(stale)
    recovery.attach(liveNode)
    recovery.release(stale)
    recovery.noteOutput(worker.id, 'stream disconnected unexpectedly')
    setStatus(worker.id, 'idle')
    await Promise.resolve()
    await Promise.resolve()
    expect(manager.stop).toHaveBeenCalledTimes(1)
    expect(manager.start).toHaveBeenCalledTimes(1)
  })

  it('① keeps the 60s cooldown across stop→start monitor recreation and blocks a 3rd spawn', async () => {
    vi.useFakeTimers()
    const { db, worker, liveNode, liveNodes, manager, recovery, setStatus } = setupRecovery()
    recovery.noteOutput(worker.id, 'stream disconnected unexpectedly')
    setStatus(worker.id, 'idle')
    await flushRestart()
    expect(manager.stop).toHaveBeenCalledTimes(1)
    expect(manager.start).toHaveBeenCalledTimes(1)
    expect(recovery.shouldRecoverOnIdle(worker.id)).toBe(false)

    vi.advanceTimersByTime(800)
    expect(liveNodes.get(worker.id)).not.toBe(liveNode)
    recovery.noteOutput(worker.id, 'stream disconnected unexpectedly')
    setStatus(worker.id, 'idle')
    await flushRestart()
    expect(manager.stop).toHaveBeenCalledTimes(1)
    expect(manager.start).toHaveBeenCalledTimes(1)
    expect(db.getNode(worker.id)?.status).toBe('idle')
  })

  it('② allows auto-restart again once the 60s cooldown elapses across incarnations', async () => {
    vi.useFakeTimers()
    const { db, worker, manager, recovery, setStatus } = setupRecovery()
    recovery.noteOutput(worker.id, 'stream disconnected unexpectedly')
    setStatus(worker.id, 'idle')
    await flushRestart()
    expect(manager.start).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(60_001)
    recovery.noteOutput(worker.id, 'stream disconnected unexpectedly')
    setStatus(worker.id, 'idle')
    await flushRestart()
    expect(manager.stop).toHaveBeenCalledTimes(2)
    expect(manager.start).toHaveBeenCalledTimes(2)
    expect(db.getNode(worker.id)?.status).toBe('running')
  })

  it('③ suppresses duplicate notifyParent for an active user draft inside the cooldown', async () => {
    vi.useFakeTimers()
    const { db, worker, liveNode, manager, recovery, setStatus } = setupRecovery()
    liveNode.promptDraft = 'half typed'
    recovery.noteOutput(worker.id, 'read ECONNRESET')
    setStatus(worker.id, 'idle')
    await flushRestart()
    expect(db.listMessages('t-1', 'n-leader')).toHaveLength(1)
    expect(db.getNode('n-leader')?.unread_count).toBe(1)

    vi.advanceTimersByTime(800)
    recovery.noteOutput(worker.id, 'read ECONNRESET')
    setStatus(worker.id, 'running')
    setStatus(worker.id, 'idle')
    await flushRestart()
    expect(manager.start).not.toHaveBeenCalled()
    expect(db.listMessages('t-1', 'n-leader')).toHaveLength(1)
    expect(db.getNode('n-leader')?.unread_count).toBe(1)

    vi.advanceTimersByTime(60_001)
    recovery.noteOutput(worker.id, 'read ECONNRESET')
    setStatus(worker.id, 'running')
    setStatus(worker.id, 'idle')
    await flushRestart()
    expect(db.listMessages('t-1', 'n-leader')).toHaveLength(2)
    expect(db.getNode('n-leader')?.unread_count).toBe(2)
  })
})
