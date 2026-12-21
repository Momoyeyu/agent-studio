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
import { hasBackgroundActivity } from '../../src/shared/background-activity.ts'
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

// Mirrors the user's Kimi Agent Swarm screenshot (`─ Agent Swarm ─` grid, `🌔 Working… ────`,
// `[12 agents running]`) and live swarm frames captured via `studio peek` on Kimi Code 2.10.1.
const SWARM_STATUS_12 =
  ' Never Ask swarm  💯 Coding Model Pro 1216 thinking: max  [12 agents running]  …/work  main'
const SWARM_STATUS_TRUNC = ' Never Ask swarm  💯 Coding Model Pro 1216 thinking: max  [12 agen…'
const SWARM_PANEL = [
  '  ─ Agent Swarm ─ 调研 6 个公开 CLI 打断/steer 语义 ─ 💯 Coding Model Pro 1216 · max ──────────',
  '  001 [⣿⣿⣿⣿⣿⣿⣿⣿] ✓ ## Claude Co…  002 [⣿⣿⣿⣿⣿⣶⢸⣿] Running docs…  003 [⣿⣿⣿⣀⢸⣿⣿⣿] Doing…',
  '  005 [⣿⣿⣿⣿⣿⣿⣤⢸] 1. Whether the…  006 [⣿⣿⣿⣿⣤⢸⣿⣿] 3. WebSearch: …',
]

const swarmScreen = (input: {
  progress?: string | null
  panel?: boolean
  status?: string
  above?: string[]
  between?: string[]
}) =>
  [
    ...(input.above ?? []),
    ...(input.panel === false ? [] : SWARM_PANEL),
    ...(input.progress ? [input.progress] : []),
    ...(input.between ?? []),
    BOX_TOP,
    ' │ >                                                          │',
    BOX_BOTTOM,
    input.status ?? SWARM_STATUS_12,
    '                                                   context: 14% (143k/1M)',
  ].join('\n')

const expectBusy = (frame: string, label: string) => {
  expect(isAgentBusyScreen(frame, { preRendered: true }), label).toBe(true)
  expect(
    isPromptReady(frame, PUBLIC_CLI_CAPABILITIES.kimi ?? null, { preRendered: true }),
    label
  ).toBe(false)
  expect(analyzeRenderedScreen(frame, PUBLIC_CLI_CAPABILITIES.kimi ?? null), label).toEqual({
    prompt: null,
    busy: true,
    ready: false,
  })
}

describe('Kimi Agent Swarm busy detection', () => {
  const kimi = PUBLIC_CLI_CAPABILITIES.kimi ?? null

  it('ignores a historical spinner before Worked for and detects one after it', () => {
    const spinner = '  ⠋ Running…'
    const done = '  Worked for 2m 10s · done 3:00 PM'
    const frame = (above: string[]) =>
      swarmScreen({
        above,
        panel: false,
        status: '  Never Ask  model',
      })
    expect(analyzeRenderedScreen(frame([spinner, done]), kimi)).toEqual({
      prompt: null,
      busy: false,
      ready: true,
    })
    expectBusy(frame([done, spinner]), 'live spinner after the previous completion')
  })

  it('treats the user screenshot swarm frame as busy (running), never idle', () => {
    expectBusy(swarmScreen({ progress: `  🌔 Working…  ${'─'.repeat(40)}` }), 'screenshot ─ bar')
    expectBusy(swarmScreen({ progress: `  🌘 Working…  ${'━'.repeat(40)}` }), 'live ━ bar')
  })

  it('covers every moon phase with progress verbs and swarm-only redraw frames', () => {
    const phases = ['🌑', '🌒', '🌓', '🌔', '🌕', '🌖', '🌗', '🌘']
    for (const moon of phases) {
      expectBusy(swarmScreen({ progress: `  ${moon} Working…` }), `${moon} Working`)
      expectBusy(
        swarmScreen({ progress: `  ${moon} Thinking…  ${'─'.repeat(12)}` }),
        `${moon} Thinking`
      )
    }
    expectBusy(swarmScreen({ progress: null }), 'swarm panel without moon line')
    expectBusy(
      swarmScreen({
        progress: '  🌔 Working…  ──────',
        between: ['─'.repeat(30), '   ❯ queued note', '   ↑ to edit · ctrl-s to steer immediately'],
      }),
      'moon progress above queue panel'
    )
  })

  it('treats narrow truncated [N agen… with live activity above the 12-line window as busy', () => {
    const longOutput = Array.from({ length: 12 }, (_, i) => `  tool output line ${i + 1}`)
    const foregroundAgent = swarmScreen({
      progress: null,
      panel: false,
      status: ' Never Ask  💯 Coding Model Pro 1216 thinking: max  [1 agen…',
      above: ['  ⠋ Working for 3s · Tip: /tasks', '  ● Agent(research)', ...longOutput],
    })
    expectBusy(foregroundAgent, 'braille spinner pushed past 12 lines + [1 agen…')
    expectBusy(
      swarmScreen({ progress: null, status: SWARM_STATUS_TRUNC }),
      'truncated badge + panel'
    )

    const finishedWithAgents = swarmScreen({
      progress: null,
      panel: false,
      status: SWARM_STATUS_12,
      above: ['  ● Started background agents.', '  Worked for 2m 10s · done 3:00 PM'],
    })
    expect(analyzeRenderedScreen(finishedWithAgents, kimi)).toEqual({
      prompt: null,
      busy: false,
      ready: true,
    })
    expect(hasBackgroundActivity(finishedWithAgents, kimi)).toBe(true)
  })

  it('covers compact 1-cell bars, swarm status verbs, bare moon, and scrolled multi-line drafts', () => {
    const compactRows = Array.from(
      { length: 4 },
      (_, i) => `  0${65 + i * 2} [⣿]  0${66 + i * 2} [⣿]`
    )
    expectBusy(
      swarmScreen({
        panel: false,
        progress: `  🌔 Rate limited…  ${'━'.repeat(20)}`,
        status: ' Never Ask swarm  💯 Model thinking: max  [72 agents running]  …/work',
        above: ['  Worked for 1m 00s · done 1:00 PM', '  ● Agent Swarm(72 items)', ...compactRows],
      }),
      'compact 1-cell bars + Rate limited after earlier Worked for'
    )
    expectBusy(swarmScreen({ progress: '  🌔 Orchestrating…' }), 'Orchestrating')
    expectBusy(
      swarmScreen({
        progress: null,
        panel: false,
        status: SWARM_STATUS_12,
        above: ['  ● Bash(npm test)', '  🌔'],
      }),
      'bare moon spinner with clipped tip'
    )

    const draftLines = Array.from({ length: 8 }, (_, i) =>
      i === 0 ? ` │ > draft line 1${' '.repeat(46)}│` : ` │ draft line ${i + 1}${' '.repeat(48)}│`
    )
    const scrolledDraft = [
      ...SWARM_PANEL,
      `  🌔 Working…  ${'━'.repeat(30)}`,
      ` ╭── ↑ 3 more ${'─'.repeat(47)}╮`,
      ...draftLines,
      BOX_BOTTOM,
      SWARM_STATUS_12,
      '                                                   context: 14% (143k/1M)',
    ].join('\n')
    expectBusy(scrolledDraft, 'scrolled multi-line draft border')
  })

  it('stays idle after failed or blocked turns and finished swarm panels, and never leaks across CLIs', () => {
    const idleFrames: Array<[string, string]> = [
      [
        'failed swarm + Error 500',
        [
          ' ─ Agent Swarm ─ 调研 ─ model ──────────',
          ' 001 [⣿⣿⣿⣿⣿⣿⣿⣿] ✓ Done A  002 [⣿⣿⣿⣿⣿⣿⣿⣿] ✓ Done B',
          ` ✓ Completed.  ${'━'.repeat(20)}`,
          '  Error: 500 Internal server error',
          BOX_TOP,
          ' │ >                                                          │',
          BOX_BOTTOM,
          ' Never Ask swarm  💯 Model thinking: max  …/work  main',
        ].join('\n'),
      ],
      [
        'blocked turn + finished swarm',
        swarmScreen({
          progress: ' ⊘ Aborted.',
          between: ['  Turn stopped: provider safety policy blocked the response.'],
          status: ' Never Ask swarm  💯 Model thinking: max  …/work  main',
        }),
      ],
      [
        'max_steps error + background agent badge only',
        swarmScreen({
          progress: null,
          panel: false,
          status: ' Never Ask  💯 Model thinking: max  [1 agent running]  …/work',
          above: [
            '  ● Launched background researcher.',
            '  Error: reached per-turn step limit (max_steps)',
          ],
        }),
      ],
    ]
    for (const [label, frame] of idleFrames) {
      expect(analyzeRenderedScreen(frame, kimi), label).toEqual({
        prompt: null,
        busy: false,
        ready: true,
      })
    }
    const maxStepsWithAgent = idleFrames[2]?.[1] ?? ''
    expect(
      hasBackgroundActivity(maxStepsWithAgent, kimi),
      'background agent still blocks auto-sleep after error'
    ).toBe(true)

    const codexPeekedKimi = [
      '─ Worked for 1m 12s ────────────────────────',
      '• Ran studio peek @kimi-worker',
      '    ─ Agent Swarm ─ demo ─ model ──────',
      '    001 [⣿⣿⣿⣿⣿⣿⣿⣿] ✓ Claude  002 [⣿⣿⣿⣿⣿⣶⢸⣿] ✗ Codex',
      '    🌔 Working…  ──────',
      '› Ask Codex to do anything',
      '  gpt-5.3-codex · 92% context left',
    ].join('\n')
    expect(isAgentBusyScreen(codexPeekedKimi, { preRendered: true }), 'codex peek output').toBe(
      false
    )

    const shellAfterKimiExit = [
      ...Array.from({ length: 13 }, (_, i) => `  output ${i}`),
      ...SWARM_PANEL,
      '  🌔 Working…  ──────',
      ...Array.from({ length: 13 }, (_, i) => `  more ${i}`),
      'user@host ~/proj $ ',
    ].join('\n')
    expect(isAgentBusyScreen(shellAfterKimiExit, { preRendered: true }), 'shell prompt').toBe(false)
  })

  it('keeps permission dialogs visible when a preview line looks like a swarm grid cell', () => {
    const dialog = [
      '  ⠋ Working for 4s · Tip: /tasks',
      'Do you want to proceed?',
      '❯ 1. Yes',
      '  2. No',
      '  001 [⣿⣿⣿⣿] preview',
      'Enter to confirm · Esc to cancel',
    ].join('\n')
    expect(detectInteractivePrompt(dialog, { preRendered: true })?.kind).toBe('permission')
  })

  it('keeps done + [1 task running] idle while auto-sleep stays blocked, and ignores earlier-turn quotes', () => {
    const control = swarmScreen({
      progress: null,
      panel: false,
      status: ' Never Ask  💯 Coding Model Pro 1216 thinking: max  [1 task running]  …/work  main',
      above: ['  ● Started sleep 90 in background.', '  Worked for 1m 24s · done 2:00 PM'],
    })
    expect(analyzeRenderedScreen(control, kimi)).toEqual({ prompt: null, busy: false, ready: true })
    expect(hasBackgroundActivity(control, kimi)).toBe(true)

    const summary = Array.from({ length: 12 }, (_, i) => `  Summary line ${i + 1} of the report.`)
    const quotedHistory = swarmScreen({
      progress: null,
      panel: false,
      status: ' Never Ask swarm  💯 Coding Model Pro 1216 thinking: max  …/work  main',
      above: [
        '  Example of what a running swarm looks like:',
        '  ─ Agent Swarm ─ demo ─ model ──────',
        '  001 [⣿⣿⣿⣶⢸⣿⣿] quoted cell',
        '  🌔 Working…  ──────',
        '  🌕 月亮相关的说明文字，并非状态行。',
        ...summary,
        '  Worked for 3m 02s · done 4:00 PM',
      ],
    })
    expect(analyzeRenderedScreen(quotedHistory, kimi)).toEqual({
      prompt: null,
      busy: false,
      ready: true,
    })
  })

  it('steers with Ctrl-S when studio interrupt targets a running Kimi swarm', async () => {
    vi.useFakeTimers()
    try {
      for (const [label, frame] of [
        ['screenshot', swarmScreen({ progress: `  🌔 Working…  ${'─'.repeat(40)}` })],
        [
          'truncated badge',
          swarmScreen({
            progress: null,
            panel: false,
            status: ' Never Ask  💯 Coding Model Pro 1216 thinking: max  [1 agen…',
            above: [
              '  ⠋ Working for 3s · Tip: /tasks',
              ...Array.from({ length: 12 }, (_, i) => `  tool output line ${i + 1}`),
            ],
          }),
        ],
      ] as const) {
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
          getScreen: () => frame,
          isBracketedPasteEnabled: () => true,
        }
        const writer = new NodeInputWriter(target, kimi)
        const liveNode = {
          nodeId: `n-swarm-${label}`,
          status: 'running',
          userStopped: false,
          lastSubmitAt: Date.now() - 5000,
          writer,
          capabilities: kimi,
        } as unknown as LiveNode
        const pending = deliverUrgentPrompt({
          live: new Map([[liveNode.nodeId, liveNode]]),
          liveNode,
          text: 'stop swarm and summarize',
          options: {},
          markSubmitted: () => {},
          onFinish: () => {},
        })
        await vi.advanceTimersByTimeAsync(1200)
        await expect(pending, label).resolves.toEqual({
          delivery: 'delivered',
          action: 'steered',
          written: true,
        })
        expect(written, label).toEqual(['\u001b[200~stop swarm and summarize\u001b[201~', '\u0013'])
      }
    } finally {
      vi.useRealTimers()
    }
  })
})
