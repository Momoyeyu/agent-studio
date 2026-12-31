import { renameSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { listUnconfirmedUserMessages } from '../../src/kernel/db-user-messages.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { PtyProcessSupervisor } from '../../src/kernel/pty-process.ts'
import { StudioService } from '../../src/kernel/service.ts'
import { reconcileUserMessageDelivery } from '../../src/kernel/user-message-reconcile.ts'
import { selectSilentLossMessages } from '../../src/renderer/src/unconfirmed-messages.ts'
import {
  attachRuntime,
  CLAUDE_BUSY,
  CLAUDE_READY,
  claudeReply,
  claudeTurn,
  cleanupDeliveryHarness,
  codexTurn,
  fakePollTimers,
  kimiTurn,
  makeTempDir,
  messagesEvents,
  SESSION_2,
  seedNode,
  subscribeTimeline,
  writeLines,
} from '../fixtures/runtime-delivery-seed.ts'

afterEach(cleanupDeliveryHarness)

describe('runtime confirmation of direct user prompts (#20)', () => {
  it('confirms on quiet settle (headless, unsubscribed), notifies once, and stays promote-only', async () => {
    const s = seedNode()
    const rt = attachRuntime(s)
    const now = Date.now()
    const landed = s.insertPrompt('please run tests', 'unconfirmed', now - 5000, {
      reason: 'still_busy',
    })
    const lost = s.insertPrompt('never reached cli', 'unconfirmed', now - 4000)

    await rt.render(CLAUDE_BUSY, 'active')
    expect(s.rowOf(landed).delivery).toBe('unconfirmed')
    writeLines(s.transcriptFor(), [
      claudeTurn('u-1', 'please run tests', now - 4900),
      claudeReply('a-1', 'done', now - 1000),
    ])
    await rt.render(CLAUDE_READY, 'quiet')

    expect(s.rowOf(landed)).toMatchObject({ delivery: 'delivered', delivery_reason: null })
    expect(s.rowOf(landed).delivered_at).not.toBeNull()
    expect(rt.events.onUserMessageChange).toHaveBeenCalledExactlyOnceWith(s.root.task_id, s.root.id)

    await rt.render(CLAUDE_READY, 'quiet')
    expect(rt.events.onUserMessageChange).toHaveBeenCalledTimes(1)
    expect(s.rowOf(lost)).toMatchObject({ delivery: 'unconfirmed', delivered_at: null })
    expect(listUnconfirmedUserMessages(s.db, { nodeId: s.root.id }, now)).toEqual([])
    expect(rt.writes).toEqual([])
  })

  it('confirms from observed tailer turns while the node stays busy, matching one-to-one', async () => {
    fakePollTimers()
    const now = Date.now()
    const s = seedNode()
    const service = new StudioService(
      s.db,
      new PtyManager(s.db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({})),
      { projects: () => {}, tasks: () => {}, nodes: () => {}, presets: () => {} }
    )
    const a = s.insertPrompt('same text', 'unconfirmed', now - 3000)
    const b = s.insertPrompt('same text', 'unconfirmed', now - 1000)
    writeLines(s.transcriptFor(), [])
    const { timeline, events } = subscribeTimeline(service)
    await timeline.subscribe(s.root.id)
    expect(s.rowOf(a).delivery).toBe('unconfirmed')

    writeLines(s.transcriptFor(), [claudeTurn('u-1', 'same text', now - 500)], true)
    await vi.advanceTimersByTimeAsync(600)

    const delivered = [s.rowOf(a).delivery, s.rowOf(b).delivery].filter((d) => d === 'delivered')
    expect(delivered).toHaveLength(1)
    expect(messagesEvents(events)).toEqual([
      { type: 'messages', task_id: s.root.task_id, node_id: s.root.id },
    ])
    expect(events.some((e) => e.type === 'chat_delta')).toBe(true)
  })

  it('confirms prompts sent before subscribing (pre-tail) and promotes across handoff segments without runtime flagging', async () => {
    const now = Date.now()
    const s = seedNode()
    const preTail = s.insertPrompt('sent before chat opened', 'unconfirmed', now - 3000)
    writeLines(s.transcriptFor(), [claudeTurn('u-1', 'sent before chat opened', now - 2900)])
    const { timeline, events } = subscribeTimeline(attachRuntime(s).service)
    await timeline.subscribe(s.root.id)
    expect(s.rowOf(preTail).delivery).toBe('delivered')
    expect(messagesEvents(events)).toHaveLength(1)

    const h = seedNode()
    const kimiHome = makeTempDir('studio-rt-kimi-')
    h.db.upsertPreset({
      id: 'test-kimi',
      base_preset_id: 'kimi',
      display_name: 'k',
      command: 'echo',
      env: { KIMI_CODE_HOME: kimiHome },
    })
    const beforeHandoff = h.insertPrompt(
      'claude prompt before handoff',
      'unconfirmed',
      now - 180_000
    )
    writeLines(h.transcriptFor(), [
      claudeTurn('u-2', 'claude prompt before handoff', now - 179_000),
    ])
    h.rotate({ kind: 'handoff', sessionId: SESSION_2, at: now - 120_000, presetId: 'test-kimi' })
    const landedKimi = h.insertPrompt('kimi landed', 'unconfirmed', now - 60_000)
    const droppedKimi = h.insertPrompt('kimi dropped', 'unconfirmed', now - 30_000)
    writeLines(
      join(
        kimiHome,
        'sessions',
        'wd_synthetic',
        `session_${SESSION_2}`,
        'agents',
        'main',
        'wire.jsonl'
      ),
      [kimiTurn('t-1', 'kimi landed', now - 59_000)]
    )
    const rt = attachRuntime(h)
    await rt.render(CLAUDE_READY, 'quiet')
    expect(h.rowOf(beforeHandoff).delivery).toBe('delivered')
    expect(h.rowOf(landedKimi).delivery).toBe('delivered')
    expect(h.rowOf(droppedKimi).delivery).toBe('unconfirmed')

    expect(reconcileUserMessageDelivery(h.db, now)).toHaveLength(1)
    expect(h.rowOf(droppedKimi)).toMatchObject({
      delivery: 'failed',
      delivery_reason: 'not_in_session_log',
    })
  })

  it('confirms landed prompts when a node is stopped or released', async () => {
    const s = seedNode()
    const rt = attachRuntime(s, true)
    const now = Date.now()
    const landed = s.insertPrompt('flushed before stop', 'unconfirmed', now - 2000)
    writeLines(s.transcriptFor(), [claudeTurn('u-1', 'flushed before stop', now - 1900)])
    vi.spyOn(PtyProcessSupervisor.prototype, 'stop').mockResolvedValue(undefined)
    await rt.pty.stop(s.root.id)
    expect(s.rowOf(landed).delivery).toBe('delivered')
    expect(rt.events.onUserMessageChange).toHaveBeenCalledTimes(1)
  })

  it('matches startup reconcile criteria (parity) across brands, pasted text, resend precedence and dismissal', async () => {
    const now = Date.now()
    const setup = () => {
      const s = seedNode({ brand: 'codex' })
      const ids = {
        crlf: s.insertPrompt('line one\r\nline two', 'unconfirmed', now - 9000),
        late: s.insertPrompt('attempted after turn', 'unconfirmed', now + 120_000),
        resent: s.insertPrompt('resent prompt', 'unconfirmed', now - 60_000, {
          resentAt: now - 5000,
        }),
        dismissed: s.insertPrompt('dismissed prompt', 'unconfirmed', now - 10_000, {
          dismissedAt: now - 500,
        }),
        pasted: s.insertPrompt('pasted block content', 'unconfirmed', now - 20_000),
        done: s.insertPrompt('already delivered', 'delivered', now - 40_000),
      }
      const stampedAt = s.rowOf(ids.done).delivered_at
      writeLines(s.transcriptFor(), [
        codexTurn('line one\nline two', now - 8900),
        codexTurn('attempted after turn', now - 50_000),
        codexTurn('resent prompt', now - 4500),
        codexTurn('dismissed prompt', now - 9000),
        codexTurn('<pasted_content>\npasted block content\n</pasted_content>', now - 19_000),
        codexTurn('already delivered', now - 39_000),
      ])
      return { s, ids, stampedAt }
    }
    const runtime = setup()
    const rt = attachRuntime(runtime.s)
    await rt.render(CLAUDE_READY, 'quiet')
    const boot = setup()
    reconcileUserMessageDelivery(boot.s.db, now)

    const keys = Object.keys(runtime.ids) as Array<keyof typeof runtime.ids>
    for (const k of keys) {
      const runtimeLanded = runtime.s.rowOf(runtime.ids[k]).delivery === 'delivered'
      const bootLanded = boot.s.rowOf(boot.ids[k]).delivery === 'delivered'
      expect(runtimeLanded, `runtime landed ${k}`).toBe(bootLanded)
      if (k !== 'done') {
        expect(runtime.s.rowOf(runtime.ids[k]).delivery, `runtime state ${k}`).toBe(
          bootLanded ? 'delivered' : 'unconfirmed'
        )
      }
    }
    expect(boot.s.rowOf(boot.ids.late).delivery).toBe('failed')
    expect(runtime.s.rowOf(runtime.ids.done).delivered_at).toBe(runtime.stampedAt)
  })

  it('keeps fake-CLI (no transcript) prompts unconfirmed with zero notices or auto-sends', async () => {
    const submit = vi.spyOn(PtyManager.prototype, 'submitPrompt')
    const s = seedNode({ brand: 'fake' })
    const rt = attachRuntime(s)
    const now = Date.now()
    const id = s.insertPrompt('prompt to fake cli', 'unconfirmed', now - 1000)
    const { timeline, events } = subscribeTimeline(rt.service)
    await timeline.subscribe(s.root.id)
    await rt.render(CLAUDE_BUSY, 'active')
    await rt.render(CLAUDE_READY, 'quiet')

    expect(s.rowOf(id).delivery).toBe('unconfirmed')
    expect(rt.events.onUserMessageChange).not.toHaveBeenCalled()
    expect(messagesEvents(events)).toEqual([])
    const unconfirmed = listUnconfirmedUserMessages(s.db, { nodeId: s.root.id }, now)
    expect(unconfirmed).toEqual([])
    expect(selectSilentLossMessages(unconfirmed, s.root.id)).toEqual([])
    expect(submit).not.toHaveBeenCalled()
    expect(rt.writes).toEqual([])
  })

  it.each([
    'compact',
    'truncated',
  ] as const)('confirms immediately after a subscribed tailer %s reset without settling, emitting events only when rows flip', async (kind) => {
    fakePollTimers()
    const now = Date.now()
    const s = seedNode()
    const rt = attachRuntime(s)
    const landed = s.insertPrompt('tailed across rewrite', 'unconfirmed', now - 3000)
    const lost = s.insertPrompt('still missing prompt', 'unconfirmed', now - 2500)
    const transcript = s.transcriptFor()
    writeLines(transcript, [
      claudeTurn('u-old', 'earlier context', now - 60_000),
      claudeReply('a-old', 'padding '.repeat(40), now - 59_000),
    ])
    const { timeline, events } = subscribeTimeline(rt.service)
    await timeline.subscribe(s.root.id)
    expect(s.rowOf(landed).delivery).toBe('unconfirmed')

    const rewritten = [
      claudeTurn('u-summary', 'summary of earlier turns', now - 5000),
      claudeTurn('u-landed', 'tailed across rewrite', now - 2900),
    ]
    if (kind === 'compact') {
      const staged = `${transcript}.next`
      writeLines(staged, rewritten)
      renameSync(staged, transcript)
    } else {
      writeLines(transcript, rewritten)
    }
    await vi.advanceTimersByTimeAsync(600)

    expect(events.some((e) => e.type === 'chat_reset' && e.reason === kind)).toBe(true)
    expect(s.rowOf(landed).delivery).toBe('delivered')
    expect(s.rowOf(lost).delivery).toBe('unconfirmed')
    expect(listUnconfirmedUserMessages(s.db, { nodeId: s.root.id }, now)).toEqual([])
    expect(messagesEvents(events)).toEqual([
      { type: 'messages', task_id: s.root.task_id, node_id: s.root.id },
    ])

    const staged = `${transcript}.again`
    writeLines(staged, [claudeTurn('u-again', 'tailed across rewrite', now - 2000)])
    renameSync(staged, transcript)
    await vi.advanceTimersByTimeAsync(600)
    expect(messagesEvents(events)).toHaveLength(1)
    expect(s.rowOf(lost).delivery).toBe('unconfirmed')
  })
})
