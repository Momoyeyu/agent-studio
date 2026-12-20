import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NodeInputWriter, type WriterTarget } from '../../src/kernel/input-writer.ts'
import {
  analyzeRenderedScreen,
  detectInteractivePrompt,
  isAgentBusyScreen,
  isPromptReady,
} from '../../src/kernel/interaction-prompt.ts'
import { deliverUrgentPrompt } from '../../src/kernel/interrupt-delivery.ts'
import type { LiveNode } from '../../src/kernel/pty-types.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'

const BOX_TOP = ` ╭${'─'.repeat(60)}╮`
const BOX_BOTTOM = ` ╰${'─'.repeat(60)}╯`
const STATUS_BAR = ' Never Ask  Coding Model thinking: max  …/work-after  v0.0.0-test'

// Frames captured from real Kimi Code 2.10.1 fullscreen TUI (kitty_flags=7) in Phase 2 probing.
const KIMI_MOON_BUSY = [
  '  42',
  '  🌕 · Tip: /init: generate AGENTS.md',
  BOX_TOP,
  ' │ >                                                          │',
  BOX_BOTTOM,
  STATUS_BAR,
  '                                                   context: 3% (26.8k/1M)',
].join('\n')

const KIMI_BRAILLE_BUSY = [
  '  ⠏ Working for 4s · Tip: @: mention files',
  BOX_TOP,
  ' │ >                                                          │',
  BOX_BOTTOM,
  STATUS_BAR,
  '                                                   context: 3% (26.8k/1M)',
].join('\n')

const KIMI_IDLE = [
  '  Done.',
  BOX_TOP,
  ' │ >                                                          │',
  BOX_BOTTOM,
  STATUS_BAR,
  '                                                     context: 0% (0/1M)',
].join('\n')

describe('Kimi Code 2.10.1 fullscreen busy detection', () => {
  const kimi = PUBLIC_CLI_CAPABILITIES.kimi ?? null

  it('treats moon-phase and braille spinner frames above the composer as busy, and plain composer as idle', () => {
    for (const frame of [KIMI_MOON_BUSY, KIMI_BRAILLE_BUSY]) {
      expect(isAgentBusyScreen(frame, { preRendered: true })).toBe(true)
      expect(isPromptReady(frame, kimi, { preRendered: true })).toBe(false)
      expect(analyzeRenderedScreen(frame, kimi)).toEqual({ prompt: null, busy: true, ready: false })
    }
    expect(analyzeRenderedScreen(KIMI_IDLE, kimi)).toEqual({
      prompt: null,
      busy: false,
      ready: true,
    })
  })

  it('ignores assistant prose starting with a moon emoji without the spinner separator', () => {
    const proseIdle = [
      '  🌕 月亮相关的说明文字，并非状态行。',
      BOX_TOP,
      ' │ >                                                          │',
      BOX_BOTTOM,
      STATUS_BAR,
    ].join('\n')
    expect(isAgentBusyScreen(proseIdle, { preRendered: true })).toBe(false)
    expect(isPromptReady(proseIdle, kimi, { preRendered: true })).toBe(true)
  })

  it('detects an approval dialog rendered below a moon-phase spinner frame', () => {
    const withDialog = [
      '  🌔 · Tip: /init: generate AGENTS.md',
      'Do you want to proceed?',
      '❯ 1. Yes',
      '  2. No',
      'Enter to confirm · Esc to cancel',
    ].join('\n')
    expect(detectInteractivePrompt(withDialog, { preRendered: true })?.kind).toBe('permission')
  })

  describe('urgent steer on moon-spinner frame', () => {
    beforeEach(() => vi.useFakeTimers())
    afterEach(() => vi.useRealTimers())

    it('steers with Ctrl-S instead of misreporting already_idle', async () => {
      const written: string[] = []
      let output = ''
      const target: WriterTarget = {
        isAlive: () => true,
        write: (data) => {
          written.push(data)
          if (data.startsWith('\u001b[200~')) output += '[Pasted text #1]'
        },
        getOutputLength: () => output.length,
        getOutputSince: (offset) => output.slice(offset),
        getTail: () => output,
        getScreen: () => KIMI_MOON_BUSY,
        isBracketedPasteEnabled: () => true,
      }
      const writer = new NodeInputWriter(target, kimi)
      const liveNode = {
        nodeId: 'n-kimi',
        status: 'running',
        userStopped: false,
        lastSubmitAt: Date.now() - 5000,
        writer,
        capabilities: kimi,
      } as unknown as LiveNode
      const live = new Map([[liveNode.nodeId, liveNode]])
      const pending = deliverUrgentPrompt({
        live,
        liveNode,
        text: 'urgent while streaming',
        options: {},
        markSubmitted: () => {},
        onFinish: () => {},
      })
      await vi.advanceTimersByTimeAsync(1000)
      await expect(pending).resolves.toEqual({
        delivery: 'delivered',
        action: 'steered',
        written: true,
      })
      expect(written).toEqual(['\u001b[200~urgent while streaming\u001b[201~', '\u0013'])
    })

    it('rides through a brief spinner redraw blink instead of downgrading Ctrl-S to Enter', async () => {
      const startedAt = Date.now()
      const written: string[] = []
      let output = ''
      const target: WriterTarget = {
        isAlive: () => true,
        write: (data) => {
          written.push(data)
          if (data.startsWith('\u001b[200~')) output += '[Pasted text #1]'
        },
        getOutputLength: () => output.length,
        getOutputSince: (offset) => output.slice(offset),
        getTail: () => output,
        // Spinner disappears across the paste-ack boundary (220ms) and returns within 300ms.
        getScreen: () => {
          const elapsed = Date.now() - startedAt
          return elapsed >= 40 && elapsed < 280 ? KIMI_IDLE : KIMI_MOON_BUSY
        },
        isBracketedPasteEnabled: () => true,
      }
      const writer = new NodeInputWriter(target, kimi)
      const liveNode = {
        nodeId: 'n-blink',
        status: 'running',
        userStopped: false,
        lastSubmitAt: Date.now() - 3000,
        writer,
        capabilities: kimi,
      } as unknown as LiveNode
      const pending = deliverUrgentPrompt({
        live: new Map([[liveNode.nodeId, liveNode]]),
        liveNode,
        text: 'steer across redraw',
        options: {},
        markSubmitted: () => {},
        onFinish: () => {},
      })
      await vi.advanceTimersByTimeAsync(1500)
      await expect(pending).resolves.toEqual({
        delivery: 'delivered',
        action: 'steered',
        written: true,
      })
      expect(written).toEqual(['\u001b[200~steer across redraw\u001b[201~', '\u0013'])
    })
  })
})

// Verbatim frames from QA's real Kimi run (`v081-1b-real-kimi-steer-diag.json`, timelineTails[i];
// only trailing line padding trimmed) plus idle frames from Phase 2 (`run-after3/result-after3.json`).
const QA_BOX_TOP = ` ╭${'─'.repeat(116)}╮`
const QA_BOX_EMPTY = ` │ >${' '.repeat(114)}│`
const QA_BOX_BOTTOM = ` ╰${'─'.repeat(116)}╯`
const QA_STATUS =
  ' Never Ask  🚀 Coding Model Pro 1124 thinking: max  …/runs/k1-2026-12-20T16-57-07-631Z/work-kimi  v0.4.1-dev'
const QA_CONTEXT_0 = `${' '.repeat(101)}context: 0% (0/1M)`
const QA_CONTEXT_3 = `${' '.repeat(101)}context: 3% (26.8k/1M)`

const QA_KIMI_FRAMES = {
  busyMoon: [
    '5 in order. After all 15 finish, reply with the single line QA_ORIG_DONE.',
    '   Thought for 2s',
    "   └ Let's do them strictly one by one. 1: `echo QA_STEP_1; sleep 3`",
    '  🌒 · Tip: /init: generate AGENTS.md',
    QA_BOX_TOP,
    QA_BOX_EMPTY,
    QA_BOX_BOTTOM,
    QA_STATUS,
    QA_CONTEXT_0,
  ].join('\n'),
  preInterruptQueuedRowAboveMoon: [
    '─'.repeat(107),
    '   ❯ QA_NORMAL_fnwox4 routine note',
    '  🌖 · Tip: /init: generate AGENTS.md',
    QA_BOX_TOP,
    ` │ > QA_NORMAL_fnwox4 routine note${' '.repeat(85)}│`,
    QA_BOX_BOTTOM,
    QA_STATUS,
    QA_CONTEXT_3,
  ].join('\n'),
  // The frame at the interrupt decision window: Kimi replaces its spinner with the queue panel.
  postInterruptQueuePanel: [
    '─'.repeat(26),
    '   ❯ QA_NORMAL_fnwox4 routine note',
    '   ❯ <studio-message from="leader" from_id="n-f714e06e" kind="send"> QA_STEER_y3m3kq: stop the remaining steps immedi…',
    '   ↑ to edit · ctrl-s to steer immediately',
    QA_BOX_TOP,
    QA_BOX_EMPTY,
    QA_BOX_BOTTOM,
    QA_STATUS,
    QA_CONTEXT_3,
  ].join('\n'),
  singleQueuedPanel: [
    ` ${'─'.repeat(118)}`,
    '   ❯ <studio-message from="leader" from_id="n-f714e06e" kind="send"> QA_STEER_y3m3kq: stop the remaining steps immedi…',
    '   ↑ to edit · ctrl-s to steer immediately',
    QA_BOX_TOP,
    QA_BOX_EMPTY,
    QA_BOX_BOTTOM,
    QA_STATUS,
    `${' '.repeat(101)}context: 2% (18k/1M)`,
  ].join('\n'),
  queueDrainedMoon: [
    ' if action is needed (no ACKs): studio send n-f714e06e "..." (load',
    '   /agent-studio skill for team commands)',
    '  🌓 · Tip: ctrl-s to add guidance without waiting for the turn to finish',
    QA_BOX_TOP,
    QA_BOX_EMPTY,
    QA_BOX_BOTTOM,
    QA_STATUS,
    `${' '.repeat(101)}context: 2% (18.1k/1M)`,
  ].join('\n'),
  brailleWorking: [
    '   Thinking',
    '   └ The user activated the skill "agent-studio" and the message includes a `<studio-message from="leader" from_id="n-…',
    '  ⠹ Working for 3s · Tip: /tasks to check agent activity and background tasks',
    QA_BOX_TOP,
    QA_BOX_EMPTY,
    QA_BOX_BOTTOM,
    QA_STATUS,
    `${' '.repeat(101)}context: 2% (18.1k/1M)`,
  ].join('\n'),
  idleAfterTurn: [
    ' ● ALPHA-101',
    '  Worked for 11s · done 1:28 PM',
    QA_BOX_TOP,
    QA_BOX_EMPTY,
    QA_BOX_BOTTOM,
    QA_STATUS,
    `${' '.repeat(101)}context: 4% (40k/1M)`,
  ].join('\n'),
}

describe('Kimi Code fullscreen busy chrome from real captures', () => {
  const kimi = PUBLIC_CLI_CAPABILITIES.kimi ?? null

  it('classifies every real busy frame (moon, queue panel, braille) as busy and idle frames as ready', () => {
    const busyKeys = [
      'busyMoon',
      'preInterruptQueuedRowAboveMoon',
      'postInterruptQueuePanel',
      'singleQueuedPanel',
      'queueDrainedMoon',
      'brailleWorking',
    ] as const
    for (const key of busyKeys) {
      const frame = QA_KIMI_FRAMES[key]
      expect(analyzeRenderedScreen(frame, kimi), key).toEqual({
        prompt: null,
        busy: true,
        ready: false,
      })
      expect(isPromptReady(frame, kimi, { preRendered: true }), key).toBe(false)
    }
    expect(analyzeRenderedScreen(QA_KIMI_FRAMES.idleAfterTurn, kimi)).toEqual({
      prompt: null,
      busy: false,
      ready: true,
    })
  })

  it('covers all moon phases, with or without Tip, narrow/wide boxes, and tall multi-line composers', () => {
    const phases = ['🌑', '🌒', '🌓', '🌔', '🌕', '🌖', '🌗', '🌘']
    for (const width of [32, 60, 116]) {
      const top = ` ╭${'─'.repeat(width)}╮`
      const bottom = ` ╰${'─'.repeat(width)}╯`
      const empty = ` │ >${' '.repeat(width - 3)}│`
      for (const moon of phases) {
        for (const suffix of [' · Tip: /init: generate AGENTS.md', ' · Working']) {
          const frame = [`  ${moon}${suffix}`, top, empty, bottom, ' Never Ask  model'].join('\n')
          expect(analyzeRenderedScreen(frame, kimi).busy, `${moon}${suffix} w=${width}`).toBe(true)
        }
      }
      const tallComposer = Array.from(
        { length: 10 },
        (_, i) => ` │ ${`${i === 0 ? '> ' : ''}pasted line ${i + 1}`.padEnd(width - 2)}│`
      )
      const tall = [
        '  🌔 · Tip: ctrl-s to add guidance',
        top,
        ...tallComposer,
        bottom,
        ' Never Ask',
      ].join('\n')
      expect(analyzeRenderedScreen(tall, kimi).busy, `tall composer w=${width}`).toBe(true)
    }
  })

  it('still detects a permission dialog rendered below the Kimi queue panel', () => {
    const withDialog = [
      '   ❯ QA_NORMAL_fnwox4 routine note',
      '   ↑ to edit · ctrl-s to steer immediately',
      'Do you want to proceed?',
      '❯ 1. Yes',
      '  2. No',
      'Enter to confirm · Esc to cancel',
    ].join('\n')
    expect(detectInteractivePrompt(withDialog, { preRendered: true })?.kind).toBe('permission')
  })

  it('steers with Ctrl-S on the real queue-panel frame instead of downgrading to Enter', async () => {
    vi.useFakeTimers()
    try {
      const written: string[] = []
      let output = ''
      const target: WriterTarget = {
        isAlive: () => true,
        write: (data) => {
          written.push(data)
          if (data.startsWith('\u001b[200~')) output += '[Pasted text #1]'
        },
        getOutputLength: () => output.length,
        getOutputSince: (offset) => output.slice(offset),
        getTail: () => output,
        getScreen: () => QA_KIMI_FRAMES.postInterruptQueuePanel,
        isBracketedPasteEnabled: () => true,
      }
      const writer = new NodeInputWriter(target, kimi)
      const liveNode = {
        nodeId: 'n-kimi-queue',
        status: 'running',
        userStopped: false,
        lastSubmitAt: Date.now() - 5000,
        writer,
        capabilities: kimi,
      } as unknown as LiveNode
      const pending = deliverUrgentPrompt({
        live: new Map([[liveNode.nodeId, liveNode]]),
        liveNode,
        text: 'QA_STEER: stop now',
        options: {},
        markSubmitted: () => {},
        onFinish: () => {},
      })
      await vi.advanceTimersByTimeAsync(1200)
      await expect(pending).resolves.toEqual({
        delivery: 'delivered',
        action: 'steered',
        written: true,
      })
      expect(written).toEqual(['\u001b[200~QA_STEER: stop now\u001b[201~', '\u0013'])
    } finally {
      vi.useRealTimers()
    }
  })
})
