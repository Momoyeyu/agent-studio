import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readJsonlWindowBackwards } from '../../src/kernel/chat-tailer.ts'
import { dispatchRpc } from '../../src/kernel/control-rpc.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import {
  closeSegment,
  ensureNodeSessionSegment,
  insertSegment,
  latestSegment,
} from '../../src/kernel/db-session-segments.ts'
import { listUnconfirmedUserMessages } from '../../src/kernel/db-user-messages.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import type { LiveNode } from '../../src/kernel/pty-types.ts'
import { StudioService } from '../../src/kernel/service.ts'
import { reconcileUserMessageDelivery } from '../../src/kernel/user-message-reconcile.ts'
import { WakeDelivery, type WakeDeliveryDeps } from '../../src/kernel/wake-delivery.ts'
import type {
  AgentNode,
  ChatSessionSegmentKind,
  MessageDelivery,
  StudioEvent,
} from '../../src/shared/types.ts'

vi.mock('../../src/kernel/chat-tailer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/kernel/chat-tailer.ts')>()
  return { ...actual, readJsonlWindowBackwards: vi.fn(actual.readJsonlWindowBackwards) }
})

const SESSION_ID = '33333333-4444-4555-8666-777777777777'
const SESSION_ID_2 = '44444444-5555-4666-8777-888888888888'
const dbs: StudioDb[] = []
const dirs: string[] = []

afterEach(() => {
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

const makeDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const claudeTurn = (uuid: string, text: string, createdAt: number): string =>
  `${JSON.stringify({
    type: 'user',
    uuid,
    timestamp: new Date(createdAt).toISOString(),
    message: { role: 'user', content: text },
  })}\n`

const seed = (cwd = makeDir('studio-honest-cwd-')) => {
  const claudeConfig = join(makeDir('studio-honest-claude-'), 'config')
  mkdirSync(claudeConfig, { recursive: true })
  const db = new StudioDb(':memory:')
  dbs.push(db)
  db.upsertPreset({
    id: 'test-claude',
    base_preset_id: 'claude',
    display_name: 'Test claude',
    command: 'echo',
    env: { CLAUDE_CONFIG_DIR: claudeConfig },
  })
  const project = db.createProject({ name: 'honest', root_dir: cwd })
  const root: AgentNode = {
    id: 'n-root',
    task_id: 't-honest',
    parent_id: null,
    name: 'root',
    role: 'worker',
    emoji: null,
    preset_id: 'test-claude',
    model: null,
    mode: 'default',
    startup_command: null,
    cwd,
    status: 'idle',
    session_id: SESSION_ID,
    last_active_at: 1000,
    exit_code: null,
    sort_order: 0,
    unread_count: 0,
    created_at: 1000,
    updated_at: 1000,
  }
  db.insertTaskWithRoot(
    {
      id: 't-honest',
      project_id: project.id,
      name: 'honest-task',
      root_node_id: root.id,
      created_at: 1000,
      updated_at: 1000,
    },
    root,
    'token'
  )
  ensureNodeSessionSegment(db.db, root, 1000)
  const slug = cwd.replace(/[^a-zA-Z0-9]/g, '-')
  const claudeTranscriptFor = (sessionId: string) =>
    join(claudeConfig, 'projects', slug, `${sessionId}.jsonl`)
  const transcript = claudeTranscriptFor(SESSION_ID)
  const writeTranscript = (lines: string[], sessionId = SESSION_ID) => {
    const file = claudeTranscriptFor(sessionId)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, lines.join(''))
  }
  const insertUserPrompt = (body: string, delivery: MessageDelivery, createdAt = Date.now()) => {
    const msg = db.insertMessage({
      task_id: root.task_id,
      from_node_id: null,
      to_node_id: root.id,
      kind: 'user',
      body,
    })
    db.setMessageDelivery(msg.id, delivery)
    db.db.prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(createdAt, msg.id)
    return msg.id
  }
  const rowOf = (id: string) => db.listMessages(root.task_id, root.id).find((m) => m.id === id)
  return { db, root, transcript, writeTranscript, insertUserPrompt, rowOf }
}

const kimiTurn = (turnId: string, text: string, createdAt: number): string =>
  `${JSON.stringify({
    type: 'turn.prompt',
    time: createdAt,
    turnId,
    input: [{ type: 'text', text }],
  })}\n`

// Mirrors a `/clear` or handoff rotation: close the open segment and open a new one with its own
// session_id (and optionally a new preset), leaving the old transcript untouched on disk.
const rotateSegment = (
  db: StudioDb,
  node: AgentNode,
  input: { kind: ChatSessionSegmentKind; sessionId: string; at: number; presetId?: string }
) => {
  const current = latestSegment(db.db, node.id)
  if (current) closeSegment(db.db, current, input.at)
  const nextPreset = input.presetId ?? node.preset_id
  if (input.presetId && input.presetId !== node.preset_id) {
    db.updateNode(node.id, { preset_id: input.presetId, session_id: input.sessionId })
  } else {
    db.updateNode(node.id, { session_id: input.sessionId })
  }
  return insertSegment(
    db.db,
    { ...node, preset_id: nextPreset },
    {
      kind: input.kind,
      sessionId: input.sessionId,
      fromPresetId: nextPreset === node.preset_id ? null : node.preset_id,
      startedAt: input.at,
    }
  )
}

const makeDelivery = (db: StudioDb, node: AgentNode) => {
  const live = new Map<string, Pick<LiveNode, 'status' | 'incarnation'>>([
    [node.id, { status: 'idle', incarnation: 1 }],
  ])
  const pty: WakeDeliveryDeps['pty'] = {
    liveNodes: live,
    isLive: (id) => live.has(id),
    start: vi.fn(async () => {}),
    submitPrompt: vi.fn(async (_id, _text, options) => {
      options?.onDelivered?.()
      return 'delivered' as const
    }),
    writeInput: vi.fn(),
    appendNotice: vi.fn(),
    isUserTyping: vi.fn(() => false),
    waitUntilReadyForRecovery: vi.fn(async () => ({ ready: true, incarnation: 1 })),
  }
  const onUserMessageChange = vi.fn()
  const delivery = new WakeDelivery({
    db,
    pty,
    emitNodes: vi.fn(),
    onUserMessageChange,
  })
  return { delivery, pty, live, onUserMessageChange }
}

describe('honest direct user prompt delivery state', () => {
  it('records a verified-write user prompt as unconfirmed, never delivered, while RPC says delivered', async () => {
    const { db, root, rowOf } = seed()
    const { delivery, pty } = makeDelivery(db, root)
    vi.mocked(pty.submitPrompt).mockImplementationOnce(async (_id, _text, options) => {
      options?.onDelivered?.()
      options?.onOutcome?.({ delivery: 'delivered', action: 'submitted', written: true })
      return 'delivered'
    })
    const msg = db.insertMessage({
      task_id: root.task_id,
      from_node_id: null,
      to_node_id: root.id,
      kind: 'user',
      body: 'direct prompt',
    })
    const result = await delivery.deliverMessage({
      target: root,
      messageId: msg.id,
      payload: msg.body,
      fromNode: null,
      kind: 'user',
    })
    expect(result.delivery).toBe('delivered')
    expect(rowOf(msg.id)).toMatchObject({
      delivery: 'unconfirmed',
      delivered_at: null,
      delivery_reason: null,
    })
    expect(listUnconfirmedUserMessages(db, { nodeId: root.id })).toEqual([])
  })

  it('keeps agent sends delivered on verified submit', async () => {
    const { db, root, rowOf } = seed()
    const { delivery } = makeDelivery(db, root)
    const msg = db.insertMessage({
      task_id: root.task_id,
      from_node_id: root.id,
      to_node_id: root.id,
      kind: 'send',
      body: 'agent note',
    })
    await delivery.deliverMessage({
      target: root,
      messageId: msg.id,
      payload: msg.body,
      fromNode: root,
      kind: 'send',
    })
    expect(rowOf(msg.id)?.delivery).toBe('delivered')
  })

  it('does not stamp delivered on still_busy for a direct user prompt, unlike an agent send', async () => {
    const { db, root, rowOf } = seed()
    const { delivery, pty } = makeDelivery(db, root)
    const mockStillBusy = () =>
      vi.mocked(pty.submitPrompt).mockImplementationOnce(async (_id, _text, options) => {
        options?.onOutcome?.({
          delivery: 'queued',
          action: 'submitted',
          reason: 'still_busy',
          written: true,
        })
        return 'queued'
      })

    mockStillBusy()
    const userMsg = db.insertMessage({
      task_id: root.task_id,
      from_node_id: null,
      to_node_id: root.id,
      kind: 'user',
      body: 'busy steer',
    })
    const userResult = await delivery.deliverMessage({
      target: root,
      messageId: userMsg.id,
      payload: userMsg.body,
      fromNode: null,
      kind: 'user',
      interrupt: true,
    })
    expect(userResult).toMatchObject({
      delivery: 'queued',
      reason: 'still_busy',
      interrupt: 'queued',
    })
    expect(rowOf(userMsg.id)).toMatchObject({
      delivery: 'unconfirmed',
      delivered_at: null,
      delivery_reason: 'still_busy',
    })

    mockStillBusy()
    const agentMsg = db.insertMessage({
      task_id: root.task_id,
      from_node_id: root.id,
      to_node_id: root.id,
      kind: 'send',
      body: 'agent busy steer',
    })
    await delivery.deliverMessage({
      target: root,
      messageId: agentMsg.id,
      payload: agentMsg.body,
      fromNode: root,
      kind: 'send',
      interrupt: true,
    })
    expect(rowOf(agentMsg.id)?.delivery).toBe('delivered')
  })

  it('records the failure reason and notifies listeners when a user prompt fails', async () => {
    const { db, root, rowOf } = seed()
    const { delivery, live, onUserMessageChange } = makeDelivery(db, root)
    live.delete(root.id)
    const msg = db.insertMessage({
      task_id: root.task_id,
      from_node_id: null,
      to_node_id: root.id,
      kind: 'user',
      body: 'stopped interrupt',
    })
    const result = await delivery.deliverMessage({
      target: root,
      messageId: msg.id,
      payload: msg.body,
      fromNode: null,
      kind: 'user',
      interrupt: true,
      autoStart: false,
    })
    expect(result).toMatchObject({ delivery: 'failed', reason: 'node_not_running' })
    expect(rowOf(msg.id)).toMatchObject({
      delivery: 'failed',
      delivery_reason: 'node_not_running',
    })
    expect(onUserMessageChange).toHaveBeenCalledExactlyOnceWith(root.task_id, root.id)
    expect(listUnconfirmedUserMessages(db, { nodeId: root.id })).toMatchObject([
      { message_id: msg.id, reason: 'node_not_running' },
    ])
  })
})

describe('startup reconciliation against the resumed session log', () => {
  it('flags a delivered user prompt absent from the log without ever resending it', () => {
    const { db, root, writeTranscript, insertUserPrompt, rowOf } = seed()
    const submit = vi.spyOn(PtyManager.prototype, 'submitPrompt')
    const now = Date.now()
    writeTranscript([claudeTurn('u-old', 'unrelated earlier turn', now - 600_000)])
    const lost = insertUserPrompt('never reached the harness', 'delivered', now - 60_000)

    const flagged = reconcileUserMessageDelivery(db, now)
    expect(flagged).toEqual([{ task_id: root.task_id, node_id: root.id }])
    expect(rowOf(lost)).toMatchObject({
      delivery: 'failed',
      delivered_at: null,
      delivery_reason: 'not_in_session_log',
    })
    expect(listUnconfirmedUserMessages(db, { nodeId: root.id }, now)).toMatchObject([
      { message_id: lost, reason: 'not_in_session_log', body: 'never reached the harness' },
    ])
    expect(submit).not.toHaveBeenCalled()
  })

  it('does not flag a genuinely delivered prompt, and promotes a landed pending row', () => {
    const { db, writeTranscript, insertUserPrompt, rowOf } = seed()
    const now = Date.now()
    const delivered = insertUserPrompt('landed prompt', 'delivered', now - 30_000)
    const pending = insertUserPrompt('landed right before exit', 'pending', now - 10_000)
    writeTranscript([
      claudeTurn('u-1', 'landed prompt', now - 29_000),
      claudeTurn('u-2', 'landed right before exit', now - 9_000),
    ])

    expect(reconcileUserMessageDelivery(db, now)).toEqual([])
    expect(rowOf(delivered)?.delivery).toBe('delivered')
    expect(rowOf(pending)?.delivery).toBe('delivered')
    expect(listUnconfirmedUserMessages(db, { nodeId: 'n-root' }, now)).toEqual([])
  })

  it('matches repeated identical prompts one-to-one so only the lost copy is flagged', () => {
    const { db, writeTranscript, insertUserPrompt, rowOf } = seed()
    const now = Date.now()
    const first = insertUserPrompt('retry me', 'unconfirmed', now - 30_000)
    const second = insertUserPrompt('retry me', 'unconfirmed', now - 10_000)
    writeTranscript([claudeTurn('u-1', 'retry me', now - 29_000)])

    expect(reconcileUserMessageDelivery(db, now)).toHaveLength(1)
    expect(rowOf(first)?.delivery).toBe('delivered')
    expect(rowOf(second)).toMatchObject({
      delivery: 'failed',
      delivery_reason: 'not_in_session_log',
    })
  })

  it('matches a repeated prompt to the closest attempt when only the second landed', () => {
    const { db, writeTranscript, insertUserPrompt, rowOf } = seed()
    const now = Date.now()
    const first = insertUserPrompt('retry me', 'unconfirmed', now - 30_000)
    const second = insertUserPrompt('retry me', 'unconfirmed', now - 10_000)
    writeTranscript([claudeTurn('u-second', 'retry me', now - 9_000)])
    expect(reconcileUserMessageDelivery(db, now)).toHaveLength(1)
    expect(rowOf(first)?.delivery).toBe('failed')
    expect(rowOf(second)?.delivery).toBe('delivered')
  })

  it('does not equate different instructions after a long shared prefix', () => {
    const { db, writeTranscript, insertUserPrompt, rowOf } = seed()
    const now = Date.now()
    const context = '共享上下文'.repeat(130)
    const lost = insertUserPrompt(`${context}不要发布`, 'unconfirmed', now - 3000)
    writeTranscript([claudeTurn('u-different', `${context}现在发布`, now - 2000)])
    expect(reconcileUserMessageDelivery(db, now)).toHaveLength(1)
    expect(rowOf(lost)?.delivery_reason).toBe('not_in_session_log')
  })

  it('does not let an older day of confirmed prompts crowd out the newest unverified one', () => {
    const { db, writeTranscript, insertUserPrompt, rowOf } = seed()
    const now = Date.now()
    db.transaction(() => {
      for (let i = 0; i < 500; i++) insertUserPrompt(`seen ${i}`, 'delivered', now - 500000 + i)
    })
    const id = insertUserPrompt('unconfirmed after restart', 'unconfirmed', now - 2000)
    writeTranscript([claudeTurn('u-last', 'unconfirmed after restart', now - 1000)])
    reconcileUserMessageDelivery(db, now)
    expect(rowOf(id)?.delivery).toBe('delivered')
  })

  it('keeps an unconfirmed message when the session log disappears after discovery', async () => {
    const { db, writeTranscript, insertUserPrompt, rowOf } = seed()
    const now = Date.now()
    const id = insertUserPrompt('temporary read failure', 'unconfirmed', now - 90_000)
    writeTranscript([claudeTurn('u-recent', 'temporary read failure', now - 89_000)])
    const real = await vi.importActual<typeof import('../../src/kernel/chat-tailer.ts')>(
      '../../src/kernel/chat-tailer.ts'
    )
    vi.mocked(readJsonlWindowBackwards).mockImplementationOnce((path, end, parser) =>
      real.readJsonlWindowBackwards(`${path}.moved`, end, parser)
    )
    expect(reconcileUserMessageDelivery(db, now)).toEqual([])
    expect(rowOf(id)?.delivery).toBe('unconfirmed')
    expect(reconcileUserMessageDelivery(db, now)).toEqual([])
    expect(rowOf(id)?.delivery).toBe('delivered')
  })

  it('is a no-op when the session log is missing or the scan cannot reach back far enough', () => {
    const { db, transcript, writeTranscript, insertUserPrompt, rowOf } = seed()
    const now = Date.now()
    const missing = insertUserPrompt('no transcript on disk', 'unconfirmed', now - 60_000)
    expect(reconcileUserMessageDelivery(db, now)).toEqual([])
    expect(rowOf(missing)?.delivery).toBe('unconfirmed')

    writeTranscript([claudeTurn('u-new', 'recent turn', now - 1_000)])
    vi.mocked(readJsonlWindowBackwards).mockImplementationOnce(() => ({
      items: [{ sourceId: 'u-new', kind: 'user', created_at: now - 1_000, text: 'recent turn' }],
      windowStart: 1,
      nextOffset: 10_000,
      reachedStart: false,
    }))
    expect(transcript).toContain(SESSION_ID)
    expect(reconcileUserMessageDelivery(db, now)).toEqual([])
    expect(rowOf(missing)?.delivery).toBe('unconfirmed')
  })

  it('does not false-flag a prompt landed before /clear when segment 2 has an empty log', () => {
    const { db, root, writeTranscript, insertUserPrompt, rowOf } = seed()
    const now = Date.now()
    const beforeClear = insertUserPrompt('ran in segment 1', 'delivered', now - 120_000)
    writeTranscript([claudeTurn('u-1', 'ran in segment 1', now - 119_000)])
    rotateSegment(db, root, { kind: 'clear', sessionId: SESSION_ID_2, at: now - 60_000 })
    // Segment 2's brand-new transcript exists on disk with only a newer turn, so a naive
    // latest-segment scan reads it to EOF (coveredFrom = -Infinity) and false-flags segment 1.
    writeTranscript([claudeTurn('u-2', 'fresh turn after clear', now - 30_000)], SESSION_ID_2)

    expect(reconcileUserMessageDelivery(db, now)).toEqual([])
    expect(rowOf(beforeClear)).toMatchObject({ delivery: 'delivered', delivery_reason: null })
    expect(listUnconfirmedUserMessages(db, { nodeId: root.id }, now)).toEqual([])
  })

  it('still flags a prompt genuinely lost in segment 1 after /clear creates segment 2', () => {
    const { db, root, writeTranscript, insertUserPrompt, rowOf } = seed()
    const now = Date.now()
    writeTranscript([claudeTurn('u-old', 'earlier landed turn', now - 300_000)])
    const lost = insertUserPrompt('lost in segment 1', 'delivered', now - 120_000)
    rotateSegment(db, root, { kind: 'clear', sessionId: SESSION_ID_2, at: now - 60_000 })
    writeTranscript([claudeTurn('u-2', 'fresh turn after clear', now - 30_000)], SESSION_ID_2)

    expect(reconcileUserMessageDelivery(db, now)).toEqual([
      { task_id: root.task_id, node_id: root.id },
    ])
    expect(rowOf(lost)).toMatchObject({
      delivery: 'failed',
      delivery_reason: 'not_in_session_log',
    })
  })

  it('audits each segment with its own preset across a handoff without false-flagging', () => {
    const { db, root, writeTranscript, insertUserPrompt, rowOf } = seed()
    const kimiHome = makeDir('studio-honest-kimi-')
    db.upsertPreset({
      id: 'test-kimi',
      base_preset_id: 'kimi',
      display_name: 'Test kimi',
      command: 'echo',
      env: { KIMI_CODE_HOME: kimiHome },
    })
    const now = Date.now()
    const beforeHandoff = insertUserPrompt('claude turn before handoff', 'delivered', now - 180_000)
    writeTranscript([claudeTurn('u-1', 'claude turn before handoff', now - 179_000)])

    rotateSegment(db, root, {
      kind: 'handoff',
      sessionId: SESSION_ID_2,
      at: now - 120_000,
      presetId: 'test-kimi',
    })
    const landedKimi = insertUserPrompt('kimi turn landed', 'unconfirmed', now - 60_000)
    const lostKimi = insertUserPrompt('kimi turn dropped', 'unconfirmed', now - 30_000)
    const wirePath = join(
      kimiHome,
      'sessions',
      'wd_synthetic',
      `session_${SESSION_ID_2}`,
      'agents',
      'main',
      'wire.jsonl'
    )
    mkdirSync(dirname(wirePath), { recursive: true })
    writeFileSync(wirePath, kimiTurn('t-1', 'kimi turn landed', now - 59_000))

    expect(reconcileUserMessageDelivery(db, now)).toEqual([
      { task_id: root.task_id, node_id: root.id },
    ])
    expect(rowOf(beforeHandoff)).toMatchObject({ delivery: 'delivered', delivery_reason: null })
    expect(rowOf(landedKimi)).toMatchObject({ delivery: 'delivered', delivery_reason: null })
    expect(rowOf(lostKimi)).toMatchObject({
      delivery: 'failed',
      delivery_reason: 'not_in_session_log',
    })
  })
})

describe('message.unconfirmed / resend / dismiss RPCs', () => {
  const setupRpc = () => {
    const ctx = seed()
    const pty = new PtyManager(
      ctx.db,
      { onTerminal: () => {}, onNodesChanged: () => {} },
      () => ({})
    )
    const service = new StudioService(ctx.db, pty, {
      projects: () => {},
      tasks: () => {},
      nodes: () => {},
      presets: () => {},
    })
    const events: StudioEvent[] = []
    const deps = { service, broadcast: (event: StudioEvent) => events.push(event) }
    const master = { isMaster: true, node: null }
    return { ...ctx, pty, deps, master, events }
  }

  it('lists unconfirmed prompts with either param casing and rejects agent callers', async () => {
    const { db, root, deps, master, insertUserPrompt } = setupRpc()
    const lost = insertUserPrompt('lost prompt', 'failed')
    db.setMessageDelivery(lost, 'failed', 'not_in_session_log')

    const byCamel = await dispatchRpc('message.unconfirmed', { nodeId: root.id }, master, deps)
    const bySnake = await dispatchRpc('message.unconfirmed', { node_id: root.id }, master, deps)
    const byTask = await dispatchRpc('message.unconfirmed', { taskId: root.task_id }, master, deps)
    expect(byCamel).toEqual(bySnake)
    expect(byCamel).toEqual(byTask)
    expect(byCamel).toMatchObject([{ message_id: lost, reason: 'not_in_session_log' }])
    await expect(dispatchRpc('message.unconfirmed', {}, master, deps)).rejects.toThrow(
      'requires node_id or task_id'
    )
    await expect(
      dispatchRpc('message.unconfirmed', { nodeId: root.id }, { isMaster: false, node: root }, deps)
    ).rejects.toThrow()
  })

  it('resends a failed prompt on explicit request, refuses non-failed rows, and broadcasts', async () => {
    const { db, root, pty, deps, master, events, insertUserPrompt, rowOf } = setupRpc()
    const deliver = vi.spyOn(pty.wakes, 'deliverMessage').mockResolvedValue({
      node_id: root.id,
      name: root.name,
      delivery: 'delivered',
    })
    const lost = insertUserPrompt('please resend', 'failed')
    db.setMessageDelivery(lost, 'failed', 'not_in_session_log')

    const resent = await dispatchRpc('message.resend', { messageId: lost }, master, deps)
    expect(resent).toMatchObject({ node_id: root.id, delivery: 'delivered' })
    expect(deliver).toHaveBeenCalledExactlyOnceWith({
      target: expect.objectContaining({ id: root.id }),
      messageId: lost,
      payload: 'please resend',
      fromNode: null,
      kind: 'user',
      autoStart: true,
    })
    expect(rowOf(lost)).toMatchObject({ delivery: 'pending', delivery_reason: null })
    expect(listUnconfirmedUserMessages(db, { nodeId: root.id })).toEqual([])
    expect(events).toContainEqual({ type: 'messages', task_id: root.task_id, node_id: root.id })

    await expect(dispatchRpc('message.resend', { message_id: lost }, master, deps)).rejects.toThrow(
      'Only an undelivered message can be resent'
    )
    await expect(
      dispatchRpc('message.resend', { message_id: lost }, { isMaster: false, node: root }, deps)
    ).rejects.toThrow()
    expect(deliver).toHaveBeenCalledTimes(1)
  })

  it('reconciles an explicit resend in the current segment without changing the original timestamp', async () => {
    const { db, root, pty, deps, master, insertUserPrompt, rowOf, writeTranscript } = setupRpc()
    const now = Date.now()
    const id = insertUserPrompt('retry after clear', 'failed', now - 120_000)
    db.setMessageDelivery(id, 'failed', 'not_in_session_log')
    writeTranscript([claudeTurn('u-old', 'previous turn', now - 150_000)])
    rotateSegment(db, root, { kind: 'clear', sessionId: SESSION_ID_2, at: now - 60_000 })
    vi.spyOn(pty.wakes, 'deliverMessage').mockImplementation(async () => {
      db.setMessageDelivery(id, 'unconfirmed')
      return { node_id: root.id, name: root.name, delivery: 'delivered' }
    })
    await dispatchRpc('message.resend', { messageId: id }, master, deps)
    writeTranscript([claudeTurn('u-new', 'retry after clear', now + 900)], SESSION_ID_2)
    expect(reconcileUserMessageDelivery(db, now + 1500)).toEqual([])
    expect(rowOf(id)).toMatchObject({ delivery: 'delivered', created_at: now - 120_000 })
  })

  it('retains a recovery notice after a blocked retry and rejects a stale retry after dismissal', async () => {
    const { db, root, pty, deps, master, insertUserPrompt } = setupRpc()
    const id = insertUserPrompt('recover exactly once', 'failed')
    db.setMessageDelivery(id, 'failed', 'kernel_restart')
    const send = vi.spyOn(pty.wakes, 'deliverMessage').mockImplementation(async () => {
      db.setMessageDelivery(id, 'failed', 'interaction_blocked')
      return {
        node_id: root.id,
        name: root.name,
        delivery: 'failed',
        reason: 'interaction_blocked',
      }
    })
    await dispatchRpc('message.resend', { messageId: id }, master, deps)
    expect(listUnconfirmedUserMessages(db, { nodeId: root.id })).toMatchObject([
      { message_id: id, reason: 'kernel_restart' },
    ])
    await dispatchRpc('message.dismiss', { messageId: id }, master, deps)
    await expect(dispatchRpc('message.resend', { messageId: id }, master, deps)).rejects.toThrow()
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('dismisses an unconfirmed prompt without resending it', async () => {
    const { db, root, pty, deps, master, events, insertUserPrompt } = setupRpc()
    const deliver = vi.spyOn(pty.wakes, 'deliverMessage')
    const lost = insertUserPrompt('ignore this one', 'failed')
    db.setMessageDelivery(lost, 'failed', 'not_in_session_log')

    expect(await dispatchRpc('message.dismiss', { message_id: lost }, master, deps)).toEqual({
      ok: true,
    })
    expect(listUnconfirmedUserMessages(db, { nodeId: root.id })).toEqual([])
    expect(events).toContainEqual({ type: 'messages', task_id: root.task_id, node_id: root.id })
    expect(deliver).not.toHaveBeenCalled()
  })
})

describe('messages schema migration', () => {
  it('adds delivery_reason and dismissed_at to a pre-existing messages table', () => {
    const dbPath = join(makeDir('studio-honest-migrate-'), 'studio.db')
    const initial = new StudioDb(dbPath)
    initial.close()
    const raw = new DatabaseSync(dbPath)
    raw.exec('ALTER TABLE messages DROP COLUMN delivery_reason')
    raw.exec('ALTER TABLE messages DROP COLUMN dismissed_at')
    raw.exec('DROP INDEX idx_messages_direct_attempt')
    raw.exec('ALTER TABLE messages DROP COLUMN resent_at')
    raw.close()

    const migrated = new StudioDb(dbPath)
    dbs.push(migrated)
    const columns = (
      migrated.db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>
    ).map((c) => c.name)
    expect(columns).toContain('delivery_reason')
    expect(columns).toContain('dismissed_at')
    expect(columns).toContain('resent_at')
  })
})
