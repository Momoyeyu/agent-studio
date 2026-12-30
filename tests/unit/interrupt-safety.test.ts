import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DeferredPromptQueue } from '../../src/kernel/deferred-prompts.ts'
import {
  NodeInputWriter,
  PromptWaitPreemptedError,
  type WriterTarget,
} from '../../src/kernel/input-writer.ts'
import {
  analyzeRenderedScreen,
  detectInteractivePrompt,
} from '../../src/kernel/interaction-prompt.ts'
import { deliverUrgentPrompt } from '../../src/kernel/interrupt-delivery.ts'
import type { LiveNode } from '../../src/kernel/pty-types.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'
import type { PresetCapabilities } from '../../src/shared/types.ts'

const SCREENS = {
  kimiBusy: '⠙ Thinking... 1s\nPress Ctrl+C to interrupt\n│ >  │',
  kimiIdle: 'Done.\n│ > Type a message │',
  claudeBusy:
    '✶ Thinking… (1s)\n────────────────────\n❯ \n────────────────────\n  esc to interrupt',
  claudeIdle: 'Done.\n❯ ',
  permission: [
    'Do you want to proceed?',
    '❯ 1. Yes',
    '  2. No',
    'Enter to confirm · Esc to cancel',
  ].join('\n'),
  busyWithDialogBelow: [
    '✶ Thinking… (4s)',
    'Do you want to proceed?',
    '❯ 1. Yes',
    '  2. No',
    'Enter to confirm · Esc to cancel',
  ].join('\n'),
}

const createHarness = (
  capabilities: PresetCapabilities | null,
  getScreen: () => string,
  status: LiveNode['status'] = 'running'
) => {
  const written: string[] = []
  let output = ''
  let alive = true
  const target: WriterTarget = {
    isAlive: () => alive,
    write: (data) => {
      written.push(data)
      if (data.startsWith('\u001b[200~')) output += '[Pasted text #1]'
    },
    getOutputLength: () => output.length,
    getOutputSince: (offset) => output.slice(offset),
    getTail: () => output.slice(-2048),
    getScreen,
    isBracketedPasteEnabled: () => true,
  }
  const writer = new NodeInputWriter(target, capabilities)
  const liveNode = {
    nodeId: 'n-safe',
    status,
    userStopped: false,
    lastSubmitAt: 0,
    userComposing: false,
    userTyping: false,
    flushingDeferred: false,
    flushTimer: null,
    deferredPrompts: [],
    activeDeferred: null,
    writer,
    capabilities,
  } as unknown as LiveNode
  const live = new Map<string, LiveNode>([[liveNode.nodeId, liveNode]])
  return { target, written, writer, liveNode, live, kill: () => (alive = false) }
}

const withCaps = (brand: keyof typeof PUBLIC_CLI_CAPABILITIES, stopTimeoutMs?: number) => {
  const base = PUBLIC_CLI_CAPABILITIES[brand]
  if (!base) throw new Error(`missing preset ${brand}`)
  if (stopTimeoutMs === undefined) return base
  return {
    ...base,
    interrupt: {
      busy_delivery: 'interrupt' as const,
      stop_keys: ['\u001b'],
      stop_timeout_ms: stopTimeoutMs,
    },
  }
}

describe('interrupt safety: stop_timeout_ms & delayed idle', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('honors stop_timeout_ms when the CLI takes 1000ms to become idle', async () => {
    let screen = SCREENS.claudeBusy
    const slowOk = createHarness(withCaps('claude', 1500), () => screen)
    const purePending = slowOk.writer.interrupt()
    await vi.advanceTimersByTimeAsync(300)
    expect(slowOk.written).toEqual(['\u001b'])
    await vi.advanceTimersByTimeAsync(700)
    screen = SCREENS.claudeIdle
    await vi.advanceTimersByTimeAsync(200)
    await expect(purePending).resolves.toBe('interrupted')
    expect(slowOk.written).toEqual(['\u001b'])

    // With stop_timeout_ms=600 the first wait expires at 600ms while still busy, triggering one
    // conditional retry; when the CLI then turns idle at 1000ms the retry wait delivers.
    screen = SCREENS.claudeBusy
    const shortFirstWait = createHarness(withCaps('claude', 600), () => screen)
    const urgent = deliverUrgentPrompt({
      live: shortFirstWait.live,
      liveNode: shortFirstWait.liveNode,
      text: 'late',
      options: {},
      markSubmitted: () => {},
      onFinish: () => {},
    })
    await vi.advanceTimersByTimeAsync(1000)
    screen = SCREENS.claudeIdle
    await vi.advanceTimersByTimeAsync(1500)
    await expect(urgent).resolves.toEqual({
      delivery: 'delivered',
      action: 'interrupted',
      written: true,
    })
    expect(shortFirstWait.written.filter((w) => w === '\u001b')).toHaveLength(2)
  })

  it('skips the conditional second Esc if the screen is no longer busy right before retry', async () => {
    const startedAt = Date.now()
    const harness = createHarness(withCaps('claude', 400), () =>
      // Flip to a non-busy, non-ready repaint frame just before the 400ms wait times out.
      Date.now() - startedAt >= 600 ? 'Waiting for upstream response' : SCREENS.claudeBusy
    )
    const pending = deliverUrgentPrompt({
      live: harness.live,
      liveNode: harness.liveNode,
      text: 'no second esc',
      options: {},
      markSubmitted: () => {},
      onFinish: () => {},
    })
    await vi.advanceTimersByTimeAsync(3000)
    await expect(pending).resolves.toMatchObject({ delivery: 'delivered', action: 'interrupted' })
    expect(harness.written.filter((w) => w === '\u001b')).toHaveLength(1)
  })
})

describe('interrupt safety: dialogs & stale composer during paste-ack', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('never writes Ctrl-S or Enter when an approval dialog opens during paste-ack, and reports pasted_before_blocker', async () => {
    let screen = SCREENS.kimiBusy
    const harness = createHarness(PUBLIC_CLI_CAPABILITIES.kimi ?? null, () => screen)
    const pending = deliverUrgentPrompt({
      live: harness.live,
      liveNode: harness.liveNode,
      text: 'do not confirm dialog',
      options: {},
      markSubmitted: () => {},
      onFinish: () => {},
    })
    await vi.advanceTimersByTimeAsync(40)
    expect(harness.written).toEqual(['\u001b[200~do not confirm dialog\u001b[201~'])
    screen = SCREENS.permission
    await vi.advanceTimersByTimeAsync(1500)
    await expect(pending).resolves.toEqual({
      delivery: 'queued',
      action: 'blocked',
      reason: 'pasted_before_blocker',
      written: true,
    })
    expect(harness.written).toEqual(['\u001b[200~do not confirm dialog\u001b[201~'])
    expect(harness.written).not.toContain('\r')
    expect(harness.written).not.toContain('\u0013')
  })

  it('does not send Ctrl-S when a just-submitted node keeps showing a stale idle composer', async () => {
    const harness = createLiveStaleIdle()
    const pending = deliverUrgentPrompt({
      live: harness.live,
      liveNode: harness.liveNode,
      text: 'fast turn already done',
      options: {},
      markSubmitted: () => {},
      onFinish: () => {},
    })
    await vi.advanceTimersByTimeAsync(2000)
    await expect(pending).resolves.toEqual({
      delivery: 'delivered',
      action: 'submitted',
      written: true,
    })
    expect(harness.written).toEqual(['\u001b[200~fast turn already done\u001b[201~', '\r'])
  })

  it('does not send Esc on a fast-finished interrupt-CLI turn that stays ready after a recent submit', async () => {
    const harness = createHarness(PUBLIC_CLI_CAPABILITIES.claude ?? null, () => SCREENS.claudeIdle)
    harness.liveNode.lastSubmitAt = Date.now()
    const pending = deliverUrgentPrompt({
      live: harness.live,
      liveNode: harness.liveNode,
      text: 'follow up',
      options: {},
      markSubmitted: () => {},
      onFinish: () => {},
    })
    await vi.advanceTimersByTimeAsync(1500)
    await expect(pending).resolves.toEqual({
      delivery: 'delivered',
      action: 'submitted',
      written: true,
    })
    expect(harness.written).toEqual(['\u001b[200~follow up\u001b[201~', '\r'])
  })

  it('pure interrupt waits briefly on a recently-submitted idle prompt and sends no Esc if it stays idle', async () => {
    const idle = createHarness(PUBLIC_CLI_CAPABILITIES.claude ?? null, () => SCREENS.claudeIdle)
    idle.liveNode.lastSubmitAt = Date.now()
    const idlePending = idle.writer.interrupt({ assumeBusy: () => true })
    await vi.advanceTimersByTimeAsync(400)
    await expect(idlePending).resolves.toBe('already_idle')
    expect(idle.written).toEqual([])

    let screen = SCREENS.claudeIdle
    const busy = createHarness(PUBLIC_CLI_CAPABILITIES.claude ?? null, () => screen)
    const busyPending = busy.writer.interrupt({ assumeBusy: () => true })
    await vi.advanceTimersByTimeAsync(90)
    screen = SCREENS.claudeBusy
    await vi.advanceTimersByTimeAsync(100)
    screen = SCREENS.claudeIdle
    await vi.advanceTimersByTimeAsync(600)
    await expect(busyPending).resolves.toBe('interrupted')
    expect(busy.written).toEqual(['\u001b'])
  })

  it('treats a never-submitted starting/running node as not busy and waits for readiness', async () => {
    let screen = 'Welcome to Kimi Code'
    const harness = createHarness(PUBLIC_CLI_CAPABILITIES.kimi ?? null, () => screen, 'running')
    const pending = deliverUrgentPrompt({
      live: harness.live,
      liveNode: harness.liveNode,
      text: 'after boot',
      options: { readyTimeoutMs: 2000 },
      markSubmitted: () => {},
      onFinish: () => {},
    })
    await vi.advanceTimersByTimeAsync(500)
    expect(harness.written).toEqual([])
    screen = SCREENS.kimiIdle
    await vi.advanceTimersByTimeAsync(1000)
    await expect(pending).resolves.toMatchObject({ delivery: 'delivered', action: 'submitted' })
    expect(harness.written).toEqual(['\u001b[200~after boot\u001b[201~', '\r'])
  })

  it('detects an approval dialog rendered below a busy frame without false positives on a plain composer', () => {
    expect(detectInteractivePrompt(SCREENS.busyWithDialogBelow, { preRendered: true })?.kind).toBe(
      'permission'
    )
    const state = analyzeRenderedScreen(SCREENS.busyWithDialogBelow, PUBLIC_CLI_CAPABILITIES.claude)
    expect(state.prompt?.kind).toBe('permission')
    expect(state.ready).toBe(false)

    expect(detectInteractivePrompt(SCREENS.kimiBusy, { preRendered: true })).toBeNull()
    expect(detectInteractivePrompt(SCREENS.claudeBusy, { preRendered: true })).toBeNull()
  })
})

const createLiveStaleIdle = () => {
  const harness = createHarness(PUBLIC_CLI_CAPABILITIES.kimi ?? null, () => SCREENS.kimiIdle)
  harness.liveNode.lastSubmitAt = Date.now()
  return harness
}

describe('interrupt safety: preemption scope & deferred lifecycle', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('never preempts recovery/wake readiness waits, but preempts preemptible waits during settle', async () => {
    let screen = SCREENS.claudeBusy
    const recovery = createHarness(PUBLIC_CLI_CAPABILITIES.claude ?? null, () => screen)
    const wakeWait = recovery.writer.waitForPrompt({ timeoutMs: 3000, settleMs: 500 })
    await vi.advanceTimersByTimeAsync(200)
    recovery.writer.preemptWaits()
    screen = SCREENS.claudeIdle
    await vi.advanceTimersByTimeAsync(800)
    await expect(wakeWait).resolves.toBeUndefined()

    const queued = createHarness(PUBLIC_CLI_CAPABILITIES.claude ?? null, () => SCREENS.claudeIdle)
    const submitWait = queued.writer.waitForPrompt({
      timeoutMs: 3000,
      settleMs: 1000,
      preemptible: true,
    })
    const rejection = expect(submitWait).rejects.toBeInstanceOf(PromptWaitPreemptedError)
    await vi.advanceTimersByTimeAsync(150)
    queued.writer.preemptWaits()
    await vi.advanceTimersByTimeAsync(150)
    await rejection
  })

  it('fails an in-flight deferred prompt instead of re-queueing it when the node stops behind an open dialog', async () => {
    const harness = createHarness(PUBLIC_CLI_CAPABILITIES.claude ?? null, () => SCREENS.permission)
    const markSubmitted = vi.fn()
    const queue = new DeferredPromptQueue(harness.live, markSubmitted)
    const onDelivered = vi.fn()
    const onFailed = vi.fn()
    queue.defer(
      harness.liveNode,
      'blocked handoff',
      { readyTimeoutMs: 300, onDelivered, onFailed },
      'interaction_blocked',
      50
    )
    await vi.advanceTimersByTimeAsync(100)
    harness.liveNode.userStopped = true
    await vi.advanceTimersByTimeAsync(500)
    expect(onDelivered).not.toHaveBeenCalled()
    expect(onFailed).toHaveBeenCalledTimes(1)
    expect(harness.liveNode.deferredPrompts).toHaveLength(0)
    expect(markSubmitted).not.toHaveBeenCalled()
  })

  it('replays deferred prompts with their original strictReady/settleMs/verifySubmit and callbacks', async () => {
    const harness = createHarness(PUBLIC_CLI_CAPABILITIES.claude ?? null, () => SCREENS.claudeIdle)
    const waitSpy = vi.spyOn(harness.writer, 'waitForPrompt').mockResolvedValue()
    const submitSpy = vi.spyOn(harness.writer, 'submitPromptNow')
    const markSubmitted = vi.fn()
    const queue = new DeferredPromptQueue(harness.live, markSubmitted)
    const onSending = vi.fn()
    const onDelivered = vi.fn()
    const onBlockerChange = vi.fn()
    queue.defer(
      harness.liveNode,
      'handoff prompt',
      {
        readyTimeoutMs: 60_000,
        strictReady: true,
        settleMs: 1000,
        verifySubmit: true,
        onSending,
        onDelivered,
        onBlockerChange,
      },
      'preempted',
      20
    )
    await vi.advanceTimersByTimeAsync(2000)
    expect(waitSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        timeoutMs: 60_000,
        strictReady: true,
        settleMs: 1000,
        onBlockerChange,
        preemptible: true,
      })
    )
    expect(submitSpy).toHaveBeenCalledWith(
      'handoff prompt',
      expect.objectContaining({
        verifySubmit: true,
        guardBlocker: true,
      })
    )
    expect(onSending).toHaveBeenCalledTimes(1)
    expect(onDelivered).toHaveBeenCalledTimes(1)
  })

  it('reports that Enter was already written when a dialog opens in post-submit verification', async () => {
    let screen = SCREENS.claudeIdle
    const harness = createHarness(PUBLIC_CLI_CAPABILITIES.claude ?? null, () => screen)
    const pending = harness.writer.submitPromptNow('handoff', { verifySubmit: true })
    await vi.advanceTimersByTimeAsync(400)
    expect(harness.written).toEqual(['\u001b[200~handoff\u001b[201~', '\r'])
    screen = SCREENS.permission
    await vi.advanceTimersByTimeAsync(800)
    await expect(pending).resolves.toEqual({
      blockedBy: '权限确认请求',
      pasted: true,
      submitted: true,
    })
  })

  it('never writes Enter into a dialog that opens during a deferred replay paste-ack', async () => {
    let screen = SCREENS.claudeIdle
    const harness = createHarness(PUBLIC_CLI_CAPABILITIES.claude ?? null, () => screen)
    const queue = new DeferredPromptQueue(harness.live, vi.fn())
    const onFailed = vi.fn()
    const onDelivered = vi.fn()
    queue.defer(harness.liveNode, 'replayed', { onDelivered, onFailed }, 'preempted', 10)
    await vi.advanceTimersByTimeAsync(60)
    expect(harness.written).toEqual(['\u001b[200~replayed\u001b[201~'])
    screen = SCREENS.permission
    await vi.advanceTimersByTimeAsync(1500)
    expect(harness.written).not.toContain('\r')
    expect(onDelivered).not.toHaveBeenCalled()
    expect(onFailed).toHaveBeenCalledTimes(1)
  })

  it('fails immediately instead of queueing when deferring onto a stopped node', () => {
    const harness = createHarness(PUBLIC_CLI_CAPABILITIES.claude ?? null, () => SCREENS.claudeIdle)
    harness.liveNode.userStopped = true
    const queue = new DeferredPromptQueue(harness.live, vi.fn())
    const onFailed = vi.fn()
    queue.defer(harness.liveNode, 'too late', { onFailed }, 'preempted', 50)
    expect(onFailed).toHaveBeenCalledTimes(1)
    expect(harness.liveNode.deferredPrompts).toHaveLength(0)
    expect(harness.liveNode.flushTimer).toBeNull()
  })
})
