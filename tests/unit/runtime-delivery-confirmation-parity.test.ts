import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  listSessionSegments,
  notifySessionSegmentTransition,
} from '../../src/kernel/db-session-segments.ts'
import { reconcileUserMessageDelivery } from '../../src/kernel/user-message-reconcile.ts'
import { WakeDelivery, type WakeDeliveryDeps } from '../../src/kernel/wake-delivery.ts'
import {
  attachRuntime,
  CLAUDE_READY,
  claudeTurn,
  cleanupDeliveryHarness,
  fakePollTimers,
  kimiTurn,
  messagesEvents,
  SESSION_2,
  seedNode,
  subscribeTimeline,
  writeLines,
} from '../fixtures/runtime-delivery-seed.ts'

afterEach(cleanupDeliveryHarness)

describe('runtime confirmation parity, delayed flushes and transitions (#20)', () => {
  it('keeps startup matcher parity on exact text (case-sensitive) and attempt-time tolerance', async () => {
    const now = Date.now()
    const turnAt = now - 10_000
    const setup = () => {
      const s = seedNode()
      const ids = {
        exact: s.insertPrompt('please run tests', 'unconfirmed', turnAt - 500),
        differentCase: s.insertPrompt('PLEASE RUN TESTS', 'unconfirmed', turnAt - 400),
        differentText: s.insertPrompt('please run unit tests', 'unconfirmed', turnAt - 300),
        withinTolerance: s.insertPrompt('skewed clock prompt', 'unconfirmed', turnAt + 59_000),
        pastTolerance: s.insertPrompt('later attempt prompt', 'unconfirmed', turnAt + 61_000),
      }
      writeLines(s.transcriptFor(), [
        claudeTurn('u-1', 'please run tests', turnAt),
        claudeTurn('u-2', 'please run unit tests!', turnAt + 100),
        claudeTurn('u-3', 'skewed clock prompt', turnAt + 200),
        claudeTurn('u-4', 'later attempt prompt', turnAt + 300),
      ])
      return { s, ids }
    }
    const runtime = setup()
    const rt = attachRuntime(runtime.s)
    await rt.render(CLAUDE_READY, 'quiet')
    const boot = setup()
    reconcileUserMessageDelivery(boot.s.db, now)

    const keys = Object.keys(runtime.ids) as Array<keyof typeof runtime.ids>
    for (const k of keys) {
      const landed = runtime.s.rowOf(runtime.ids[k]).delivery === 'delivered'
      expect(landed, `runtime ${k}`).toBe(boot.s.rowOf(boot.ids[k]).delivery === 'delivered')
    }
    const deliveredKeys = keys
      .filter((k) => runtime.s.rowOf(runtime.ids[k]).delivery === 'delivered')
      .sort()
    expect(deliveredKeys).toEqual(['exact', 'withinTolerance'])
  })

  it('confirms a queued prompt after its delayed flush lands, and promotes a landed pending row from observed turns', async () => {
    const now = Date.now()
    const s = seedNode()
    const rt = attachRuntime(s)
    let capturedOptions: { onDelivered?: () => void } | undefined
    const submitPrompt = vi.fn(
      async (_id: string, _text: string, options?: { onDelivered?: () => void }) => {
        capturedOptions = options
        return 'queued' as const
      }
    )
    const ptyBoundary: WakeDeliveryDeps['pty'] = {
      liveNodes: new Map([[s.root.id, { status: 'running', incarnation: 1 }]]),
      isLive: () => true,
      start: vi.fn(async () => {}),
      submitPrompt,
      writeInput: vi.fn(),
      appendNotice: vi.fn(),
      isUserTyping: vi.fn(() => false),
      waitUntilReadyForRecovery: vi.fn(async () => ({ ready: true, incarnation: 1 })),
    }
    const wakes = new WakeDelivery({
      db: s.db,
      pty: ptyBoundary,
      emitNodes: () => {},
      onUserMessageChange: rt.events.onUserMessageChange,
    })
    const queuedMsg = s.insertPrompt('delayed queued prompt', 'pending', now - 5000)
    const outcome = await wakes.deliverMessage({
      target: s.root,
      messageId: queuedMsg,
      payload: 'delayed queued prompt',
      fromNode: null,
      kind: 'user',
    })
    expect(outcome.delivery).toBe('queued')
    expect(s.rowOf(queuedMsg).delivery).toBe('pending')

    writeLines(s.transcriptFor(), [])
    fakePollTimers()
    const { timeline, events } = subscribeTimeline(rt.service)
    await timeline.subscribe(s.root.id)

    // Deferred flush fires the real WakeDelivery callback (row -> unconfirmed), then the CLI logs
    // the flushed turn alongside an earlier queued row whose prompt also reached the log.
    capturedOptions?.onDelivered?.()
    expect(s.rowOf(queuedMsg).delivery).toBe('unconfirmed')
    const landedPending = s.insertPrompt('written then transcript-observed', 'pending', now - 3000)
    writeLines(
      s.transcriptFor(),
      [
        claudeTurn('u-1', 'delayed queued prompt', now - 4000),
        claudeTurn('u-2', 'written then transcript-observed', now - 2900),
      ],
      true
    )
    await vi.advanceTimersByTimeAsync(600)
    vi.useRealTimers()

    expect(s.rowOf(queuedMsg).delivery).toBe('delivered')
    expect(s.rowOf(landedPending).delivery).toBe('delivered')
    expect(messagesEvents(events)).toHaveLength(1)
    await rt.render(CLAUDE_READY, 'quiet')
    expect(s.rowOf(queuedMsg).delivery).toBe('delivered')
  })

  it('promotes landed next-segment prompts on subscribed session-segment transitions', async () => {
    const now = Date.now()
    const s = seedNode()
    const rt = attachRuntime(s)
    const landedBefore = s.insertPrompt('landed before handoff', 'unconfirmed', now - 60_000)
    writeLines(s.transcriptFor(), [claudeTurn('u-1', 'landed before handoff', now - 59_000)])
    s.db.upsertPreset({
      id: 'test-kimi',
      base_preset_id: 'kimi',
      display_name: 'k',
      command: 'echo',
      env: { KIMI_CODE_HOME: s.home },
    })
    const { timeline, events } = subscribeTimeline(rt.service)
    await timeline.subscribe(s.root.id)
    expect(s.rowOf(landedBefore).delivery).toBe('delivered')
    const eventsAfterSubscribe = messagesEvents(events).length

    writeLines(s.kimiWire(SESSION_2), [kimiTurn('t-1', 'kimi prompt after handoff', now - 29_000)])
    const { previous, next } = s.rotate({
      kind: 'handoff',
      sessionId: SESSION_2,
      at: now - 45_000,
      presetId: 'test-kimi',
    })
    const rotatedPrompt = s.insertPrompt('kimi prompt after handoff', 'unconfirmed', now - 30_000)
    expect(listSessionSegments(s.db.db, s.root.id).length).toBeGreaterThanOrEqual(2)
    expect(previous).not.toBeNull()
    if (previous) {
      notifySessionSegmentTransition({
        node_id: s.root.id,
        task_id: s.root.task_id,
        previous,
        next,
        reason: 'handoff',
      })
    }

    expect(s.rowOf(rotatedPrompt).delivery).toBe('delivered')
    expect(messagesEvents(events).length).toBe(eventsAfterSubscribe + 1)
  })
})
