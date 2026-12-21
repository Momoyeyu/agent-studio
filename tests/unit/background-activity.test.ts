import { Terminal } from '@xterm/headless'
import { describe, expect, it } from 'vitest'
import { probeComposerDraft } from '../../src/kernel/composer-draft-probe.ts'
import { extractHeadlessViewportText } from '../../src/kernel/headless-text.ts'
import { analyzeRenderedScreen } from '../../src/kernel/interaction-prompt.ts'
import {
  detectBackgroundActivity,
  hasBackgroundActivity,
  SUPPORTED_BACKGROUND_ACTIVITY_BRANDS,
} from '../../src/shared/background-activity.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'

const RULE = '─'.repeat(60)
const BOX_TOP = `╭${'─'.repeat(58)}╮`
const BOX_BOTTOM = `╰${'─'.repeat(58)}╯`
const BLOCK_TOP = '▄'.repeat(60)
const BLOCK_BOTTOM = '▀'.repeat(60)

const screen = (lines: string[]): string => `${lines.join('\r\n')}\r\n`
const caps = (brand: string) => PUBLIC_CLI_CAPABILITIES[brand] ?? null

const kimiScreen = (above: string[], statusRow: string): string =>
  screen([
    ...above,
    BOX_TOP,
    '│ >                                                        │',
    BOX_BOTTOM,
    statusRow,
    '                                              context: 2% (16.7k/1M)',
  ])

const claudeScreen = (above: string[], footer: string[]): string =>
  screen([...above, RULE, '❯ ', RULE, ...footer])

const renderHeadless = async (lines: string[], cols = 100) => {
  const term = new Terminal({ cols, rows: 30, allowProposedApi: true })
  await new Promise<void>((resolve) => term.write(`\x1b[2J\x1b[H${screen(lines)}`, resolve))
  return { term, viewport: extractHeadlessViewportText(term) }
}

describe('detectBackgroundActivity', () => {
  it.each([
    [41, ['✻ Waiting for 1 background agent to finish']],
    [43, ['✻ Waiting for 12 dynamic workflows to finish']],
    [41, ['✻ Waiting for 1 background agent', '  to finish']],
  ])('keeps complete Claude waiting rows at %i cols blocked for sleep and ready for input', async (cols, waiting) => {
    const rule = '─'.repeat(cols)
    const { term, viewport } = await renderHeadless(
      [...waiting, rule, '❯ ', rule, '  ? for shortcuts'],
      cols
    )
    try {
      expect(analyzeRenderedScreen(viewport, caps('claude'))).toEqual({
        prompt: null,
        busy: false,
        ready: true,
      })
      expect(hasBackgroundActivity(viewport, caps('claude'))).toBe(true)
    } finally {
      term.dispose()
    }
  })

  it.each([
    ['⏺ Waiting for 1 background agent', '  to finish'],
    ['✻ Waiting for 1 background agent', '  to finish the build'],
    ['✻ Waiting for 1 background agent', '  to fin'],
    ['✻ Waiting for 1 background agent', '', '  to finish'],
    ['✻ Waiting for 1 background agent', '  to finish', ''],
    ['✻ Waiting for 1 background agent', '  to finish', '⏺ New turn output.'],
  ])('ignores historical, incomplete or unrelated Claude waiting rows (%s)', (...waiting) => {
    expect(
      hasBackgroundActivity(claudeScreen(waiting, ['  ? for shortcuts']), caps('claude'))
    ).toBe(false)
  })

  it.each([
    '⏺ Done.',
    '✻ Worked for 3s',
    '❯ next turn\r\n⏺ Finished.',
  ])('does not treat a previous Claude Waiting row as a live spinner after %s', async (completion) => {
    const { term, viewport } = await renderHeadless([
      '✻ Waiting for 2 background agents to finish…',
      completion,
      RULE,
      '❯ ',
      RULE,
      '? for shortcuts',
    ])
    try {
      expect(hasBackgroundActivity(viewport, caps('claude'))).toBe(false)
      expect(analyzeRenderedScreen(viewport, caps('claude'))).toEqual({
        busy: false,
        prompt: null,
        ready: true,
      })
    } finally {
      term.dispose()
    }
  })

  it('still sees foreground work after a completed Claude wait', () => {
    const viewport = claudeScreen(
      ['✻ Waiting for 1 background agent to finish...', '⏺ Done.', '✶ Thinking… (4s)'],
      ['  esc to interrupt']
    )
    expect(analyzeRenderedScreen(viewport, caps('claude'))).toEqual({
      prompt: null,
      busy: true,
      ready: false,
    })
  })

  it('covers every built-in public CLI brand (drift guard)', () => {
    expect([...SUPPORTED_BACKGROUND_ACTIVITY_BRANDS].sort()).toEqual(
      Object.keys(PUBLIC_CLI_CAPABILITIES).sort()
    )
  })

  it('matches live Kimi background task/agent badges including clipped forms below the composer', () => {
    const activeRows = [
      ' Never Ask  Coding Model Pro thinking: max  [1 task running]  …/work  main',
      ' Never Ask  Coding Model Pro thinking: max  [2 tasks running]  …/work',
      ' Never Ask  Coding Model Pro thinking: max  [2 tasks running]  [1 agent running]  …/work',
      ' Never Ask  Coding Model Pro thinking: max  [2 tasks running]  [1 agen…',
      ' Never Ask  Coding Model Pro thinking: max  [1 task ru…',
      ' Never Ask swarm  Coding Model Pro thinking: max  [1 t…',
      ' Never Ask swarm  Coding Model Pro thinking: max  [2 agents running]  …/work',
      ' Never Ask swarm  Coding Model Pro thinking: max  [1 agent ru…',
      ' Never Ask  Coding Model Pro thinking: max  [2 tasks …',
    ]
    for (const row of activeRows) {
      const match = detectBackgroundActivity(
        kimiScreen(['  Worked for 5s · done 1:55 PM'], row),
        caps('kimi')
      )
      expect(match?.brand, row).toBe('kimi')
    }
    const btwPanel = screen([
      '  Worked for 5s · done 1:55 PM',
      `├${'─'.repeat(58)}┤`,
      '│ >                                                        │',
      BOX_BOTTOM,
      ' Never Ask  Coding Model Pro thinking: max  [1 task running]  …/work',
      '                                              context: 2% (16.7k/1M)',
    ])
    expect(detectBackgroundActivity(btwPanel, caps('kimi'))?.brand).toBe('kimi')
  })

  it('ignores Kimi historical quotes, idle swarm mode, and non-running or zero counters', () => {
    const idleRows = [
      ' Never Ask  Coding Model Pro thinking: max  …/work  main',
      ' Never Ask swarm  Coding Model Pro thinking: max  …/work  main',
      ' Never Ask  Coding Model Pro thinking: max  [0 tasks running]  …/work',
      ' Never Ask  Coding Model Pro thinking: max  [1 task done]  …/work',
      ' Never Ask  Coding Model Pro thinking: max  [1 task]  …/work',
      '                                              context: 2% (16.7k/1M)',
    ]
    for (const row of idleRows) {
      const sample = kimiScreen(
        [
          ' ● Status bars quote [1 task running] and [2 tasks running].',
          '   [1 task ru… — clipped label',
          '   [2 agents running] — quoted in prose',
          '  Worked for 6s · done 1:57 PM',
        ],
        row
      )
      expect(hasBackgroundActivity(sample, caps('kimi')), row).toBe(false)
    }
  })

  it('covers Claude shells, monitors, code-mode tasks, waiting agents/workflows, and live subagent rows', () => {
    const active: string[] = [
      claudeScreen(
        ['✻ Churned for 0s · done 12:58 AM · 1 shell still running'],
        ['  ⏵⏵ bypass permissions on (shift+tab to cycle)']
      ),
      claudeScreen(
        ['✻ Churned for 4s · done 12:58 AM · 1 shell still running · ← 1 agent'],
        ['  ⏵⏵ bypass permissions on (shift+tab to cycle)']
      ),
      claudeScreen(
        ['✻ Crunched for 4s · done 7:53PM ·', '1 shell still running'],
        ['  ⏵⏵ bypass permissions on (shift+tab to cycle)']
      ),
      claudeScreen(
        ['✻ Crunched for 4s · done 7:53PM · 1 shell still running (↓ to manage)'],
        ['  ⏵⏵ bypass permissions on (shift+tab to cycle)']
      ),
      claudeScreen(['done 9:47 AM · 2 shells still running'], ['  ? for shortcuts']),
      claudeScreen(['done 23:05 · 1 background task still running'], ['  ? for shortcuts']),
      claudeScreen(['✻ Waiting for 1 background agent to finish'], ['  ? for shortcuts']),
      claudeScreen(['✳ Waiting for 2 background agents to finish'], ['  ? for shortcuts']),
      claudeScreen(['✻ Waiting for 1 dynamic workflow to finish'], ['  ? for shortcuts']),
      claudeScreen(['⏺ Launched.'], ['  ⏵⏵ bypass permissions on · 1 shell · ↓ to manage']),
      claudeScreen(['⏺ Launched.'], ['  ⏵⏵ auto mode on · 1 shell']),
      claudeScreen(['⏺ Launched.'], ['  1 shell, 1 monitor · ↓ to manage']),
      claudeScreen(['⏺ Launched.'], ['  ⏵⏵ bypass permissions on · 1 shell, 1 mon…']),
      claudeScreen(['⏺ Launched.'], ['  2 shells, 2 monitors']),
      claudeScreen(['⏺ Launched.'], ['  bypass permissions on · 5 shells · ← 1 agent']),
      claudeScreen(['⏺ Launched.'], ['  ▸▸ accept edits on · 6 background tasks']),
      claudeScreen(
        ['✻ Churned for 4s · done 1:00 PM'],
        [
          '  ⏵⏵ auto mode on · /tasks to see subagents',
          '  ⏺ main',
          '  ◯ general-purpose  Research the flaky test             1m 4s · ↓ 12.3k tokens',
        ]
      ),
    ]
    for (const sample of active) {
      expect(detectBackgroundActivity(sample, caps('claude'))?.brand, sample).toBe('claude')
    }
  })

  it('ignores Claude quoted/stale status rows, soft wraps, and static or finished-agent hints', () => {
    const inactive: string[] = [
      claudeScreen(
        ['⏺ Earlier we saw 1 shell still running', '✻ Churned for 0s · done 12:58 AM'],
        ['  ⏵⏵ bypass permissions on (shift+tab to cycle)']
      ),
      claudeScreen(
        ['● Earlier we saw 1 shell still running', '✻ Churned for 0s · done 12:58 AM'],
        ['  ⏵⏵ bypass permissions on (shift+tab to cycle)']
      ),
      claudeScreen(
        [
          '⏺ The status line looks like this:',
          '  ✻ Churned for 0s · done 12:58 AM · 1 shell still running',
          '✻ Churned for 4s · done 1:00 PM',
        ],
        ['  ⏵⏵ bypass permissions on (shift+tab to cycle)']
      ),
      claudeScreen(
        [
          '⏺ The build completed and the summary reports that there was',
          '1 shell still running',
          '✻ Churned for 0s · done 1:00 PM',
        ],
        ['  ⏵⏵ bypass permissions on (shift+tab to cycle)']
      ),
      claudeScreen(
        [
          '✻ Churned for 0s · done 12:58 AM · 1 shell still running',
          '⏺ Background command completed.',
          '✻ Churned for 1s · done 12:59 AM',
        ],
        ['  ⏵⏵ bypass permissions on (shift+tab to cycle)']
      ),
      claudeScreen(['⏺ Done.'], ['  ⏸ manual mode on · /tasks to see subagents · ← 1 agent']),
      claudeScreen(['⏺ Done.'], ['  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 agents']),
      claudeScreen(['⏺ Done.'], ['  manual mode on · ← for agents']),
      claudeScreen(['⏺ Done.'], ['  /tasks to see subagents']),
      claudeScreen(['⏺ Done.'], ['  2 idle agents']),
      claudeScreen(['⏺ Done.'], ['  ⏺ main']),
      claudeScreen(['⏺ Done.'], ['  ? for shortcuts']),
    ]
    for (const sample of inactive) {
      expect(hasBackgroundActivity(sample, caps('claude')), sample).toBe(false)
    }
  })

  it('matches Codex background terminals above the bare composer and ignores history/prose', () => {
    const codexScreen = (above: string[]) =>
      screen([...above, '› Ask Codex to do anything', '  gpt-5.3-codex · 92% context left'])
    const active = [
      '  1 background terminal running · /ps to view · /stop to close',
      '  2 background terminals running · /ps to view ·',
      '  1 background terminal running · /p',
      '  1 background terminal running · /',
      '  1 background terminal running ·',
      '  1 background terminal running',
    ]
    for (const row of active) {
      expect(detectBackgroundActivity(codexScreen([row]), caps('codex'))?.brand, row).toBe('codex')
    }
    const inactive = [
      ['• Waited for background terminal · npm test', '  • No background terminals running.'],
      ['• The indicator looks like:', '  2 background terminals running from the earlier step.'],
      [
        '• The indicator reads',
        '  1 background terminal running',
        `─ Worked for 1m 12s ${'─'.repeat(40)}`,
      ],
      ['• Started /root/explorer'],
    ]
    for (const rows of inactive) {
      expect(hasBackgroundActivity(codexScreen(rows), caps('codex')), rows.join('\n')).toBe(false)
    }
  })

  it('matches Gemini Background process(es) on the StatusRow above the input box only', () => {
    const geminiScreen = (statusRows: string[], scrollback: string[] = []) =>
      screen([
        ...scrollback,
        RULE,
        ...statusRows,
        BLOCK_TOP,
        ' >  Type your message',
        BLOCK_BOTTOM,
        ' workspace (/dir)   main   sandbox   /model',
      ])
    expect(
      detectBackgroundActivity(
        geminiScreen([' shift+tab to accept edits        1 GEMINI.md file · 1 Background process']),
        caps('gemini')
      )?.brand
    ).toBe('gemini')
    expect(
      hasBackgroundActivity(
        geminiScreen(['  shift+tab to accept edits', '   · 2 Background processes']),
        caps('gemini')
      )
    ).toBe(true)
    expect(
      hasBackgroundActivity(
        geminiScreen(
          [' shift+tab to accept edits        1 GEMINI.md file'],
          ['Background process started with PID 4242.', '1 Background process']
        ),
        caps('gemini')
      )
    ).toBe(false)
  })

  it('matches Qwen live pills and tall/nested agent panels, excluding done/paused states', () => {
    const qwenScreen = (below: string[], scrollback: string[] = []) =>
      screen([...scrollback, RULE, ' > Type your message', RULE, ...below])
    const tallPanel = Array.from(
      { length: 8 },
      (_, i) => `  ○\uFE0E worker-${i}: scan package (Glob …) ▶ ${i + 1}s · 2.4k tokens`
    )
    const active = [
      qwenScreen(['  ⏸ Ask permissions (shift + tab to cycle) · 1 shell   67% context used']),
      qwenScreen(['  ⏸ Ask permissions (shift + tab to cycle) · 2 shells, 1 local agent   67%']),
      qwenScreen(['  ⏸ Ask permissions (shift + tab to cycle) · 1 shell, 1 loc…']),
      qwenScreen(['  ? for shortcuts · 1 monitor, 1 workflow, 1 dream   67% context used']),
      qwenScreen([
        '  ? for shortcuts   67% context used',
        '  main',
        ...tallPanel,
        '    ↳ ○\uFE0E nested-child: read file ▶ 3s',
        '  Main │ qwen3-coder ●   ↓ tabs',
      ]),
      screen([
        `────────────────────── ~/dir ${'─'.repeat(31)}`,
        ' > Type your message',
        RULE,
        '  ? for shortcuts   67% context used',
        '  main',
        '  ▸ ○\uFE0E selected-worker: run tests ▶ 4s',
        '    ↳ ○\uFE0E nested-child: read file ▶ 3s',
        '    ↳ ○\uFE0E nested-sibling: grep logs ▶ 2s',
        '  Main │ qwen3-coder ●   ↓ tabs',
      ]),
    ]
    for (const sample of active) {
      expect(detectBackgroundActivity(sample, caps('qwen'))?.brand, sample).toBe('qwen')
    }
    const inactive = [
      qwenScreen(['  ? for shortcuts · 1 task done   67% context used']),
      qwenScreen(['  ? for shortcuts · 2 tasks done   67% context used']),
      qwenScreen(['  ? for shortcuts · 1 local agent paused   67% context used']),
      qwenScreen(['  ? for shortcuts', '  main', '  √ researcher: scan repo ▶ 5s']),
      qwenScreen(['  ? for shortcuts   67% context used'], ['  · 1 shell, 1 local agent']),
    ]
    for (const sample of inactive) {
      expect(hasBackgroundActivity(sample, caps('qwen')), sample).toBe(false)
    }
  })

  it('matches OpenCode busy counters on the footer row below the ╹▀▀▀ composer edge', () => {
    const opencodeScreen = (
      footer: string,
      scrollback: string[] = [],
      edge = `╹${'▀'.repeat(59)}`
    ) => screen([...scrollback, '┃ Ask anything', edge, footer])
    expect(
      detectBackgroundActivity(
        opencodeScreen(
          ' ~/dir:main   ↓ 1 subagent · 1 shell · 45.2K (12%) · $0.04   ctrl+p commands',
          [],
          `╹${'▀'.repeat(40)}   ▼ MCP`
        ),
        caps('opencode')
      )?.brand
    ).toBe('opencode')
    expect(
      hasBackgroundActivity(opencodeScreen(' ↓ 2 subagents   ctrl+p commands'), caps('opencode'))
    ).toBe(true)
    expect(
      hasBackgroundActivity(
        opencodeScreen(' ↓ 1 script · 2 videos   ctrl+p commands'),
        caps('opencode')
      )
    ).toBe(true)
    expect(
      hasBackgroundActivity(
        opencodeScreen(' ~/dir:main   ctrl+p commands', [' ↓ 1 subagent · 1 shell']),
        caps('opencode')
      )
    ).toBe(false)
  })

  it('matches Antigravity tray rows (including tall trays) and status-line counts below composer', () => {
    const agyScreen = (below: string[], scrollback: string[] = []) =>
      screen([...scrollback, RULE, '>', RULE, ...below])
    const tallTray = Array.from(
      { length: 8 },
      (_, i) => `  ● [11:14:2${i}] tests/run-${i}.sh running`
    )
    const active = [
      agyScreen(['  ● Agent(self: Command Runner)  Sleep command · 10s', RULE, '? for shortcuts']),
      agyScreen([...tallTray, RULE, '? for shortcuts   accept-edits · Gemini 3.8 Flash · high']),
      agyScreen(['  ● Swarm(research)  2 posts', RULE, '? for shortcuts']),
      agyScreen([RULE, '? for shortcuts   accept-edits · Gemini 3.8 Flash · high · 1 subagent(s)']),
      agyScreen([RULE, '? for shortcuts   accept-edits · 1 subagent · /agents']),
      agyScreen([RULE, '? for shortcuts   1 subagent(s) · 1 task(s) · /tasks']),
      agyScreen([RULE, 'Waiting for 1h timer · 59m left']),
    ]
    for (const sample of active) {
      expect(detectBackgroundActivity(sample, caps('agy'))?.brand, sample).toBe('agy')
    }
    expect(
      hasBackgroundActivity(
        agyScreen(
          [RULE, '? for shortcuts   accept-edits · Gemini 3.8 Flash · high'],
          ['  ● Agent(old)  finished · 2s']
        ),
        caps('agy')
      )
    ).toBe(false)
  })

  it('never blocks unknown/custom CLIs or cross-brand text, and requires an idle composer', () => {
    const kimiActive = kimiScreen(
      ['  Worked for 5s · done 1:55 PM'],
      ' Never Ask  Coding Model Pro thinking: max  [1 task running]  …/work'
    )
    const claudeActive = claudeScreen(
      ['✻ Churned for 0s · done 12:58 AM · 1 shell still running'],
      ['  ⏵⏵ bypass permissions on · 1 shell · ↓ to manage']
    )
    expect(hasBackgroundActivity(kimiActive, null)).toBe(false)
    expect(hasBackgroundActivity(kimiActive, undefined)).toBe(false)
    expect(hasBackgroundActivity(kimiActive, { brand: 'custom' })).toBe(false)
    expect(hasBackgroundActivity(claudeActive, null)).toBe(false)
    expect(hasBackgroundActivity(claudeActive, caps('kimi'))).toBe(false)
    expect(hasBackgroundActivity(kimiActive, caps('codex'))).toBe(false)
    expect(hasBackgroundActivity('[1 task running]\n', caps('kimi'))).toBe(false)
  })

  it('keeps all 7 brand layouts ready with an empty composer so auto-sleep reaches the background check', async () => {
    const layouts: Array<[string, string[], boolean]> = [
      [
        'claude',
        [
          '✻ Churned for 4s · done 1:00 PM',
          RULE,
          '❯ ',
          RULE,
          '  ⏵⏵ auto mode on · /tasks to see subagents',
          '  ⏺ main',
          '  ◯ general-purpose  Research the flaky test             1m 4s · ↓ 12.3k tokens',
        ],
        true,
      ],
      [
        'kimi',
        [
          '  Worked for 5s · done 1:55 PM',
          BOX_TOP,
          '│ >                                                        │',
          BOX_BOTTOM,
          ' Never Ask  Coding Model Pro thinking: max  [1 task ru…',
          '                                   context: 2% (16.7k/1M)',
        ],
        true,
      ],
      [
        'codex',
        [
          '  1 background terminal running · /ps to view · /stop to close',
          '› \x1b[2mAsk Codex to do anything\x1b[22m',
          '\x1b[2m  gpt-5.3-codex · 92% context left\x1b[22m',
        ],
        true,
      ],
      [
        'gemini',
        [
          RULE,
          ' shift+tab to accept edits        1 GEMINI.md file · 1 Background process',
          BLOCK_TOP,
          ' > \x1b[2mType your message\x1b[22m',
          BLOCK_BOTTOM,
          ' workspace (/dir)   main   sandbox   /model',
        ],
        true,
      ],
      [
        'qwen',
        [
          RULE,
          ' > \x1b[2mType your message\x1b[22m',
          RULE,
          '  ⏸ Ask permissions (shift + tab to cycle) · 1 shell, 1 local agent   67% context used',
        ],
        true,
      ],
      [
        'opencode',
        [
          '┃ \x1b[2mAsk anything\x1b[22m',
          `╹${'▀'.repeat(59)}`,
          ' ~/dir:main   ↓ 1 subagent · 1 shell   ctrl+p commands',
        ],
        true,
      ],
      [
        'agy',
        [
          RULE,
          '>',
          RULE,
          '  ● Agent(self: Command Runner)  Sleep command · 10s',
          RULE,
          '? for shortcuts   accept-edits · Gemini 3.8 Flash · high · 1 subagent(s)',
        ],
        true,
      ],
      [
        'claude',
        [
          '⏺ Done.',
          '✻ Churned for 4s · done 1:00 PM',
          RULE,
          '❯ ',
          RULE,
          '  ⏸ manual mode on · /tasks to see subagents · ← 1 agent',
        ],
        false,
      ],
    ]
    for (const [brand, lines, expected] of layouts) {
      const capabilities = caps(brand)
      const { term, viewport } = await renderHeadless(lines)
      const analysis = analyzeRenderedScreen(viewport, capabilities)
      const label = `${brand}:${expected ? 'active' : 'idle'}`
      expect(analysis, label).toEqual({ busy: false, prompt: null, ready: true })
      expect(probeComposerDraft(term).hasDraft, label).toBe(false)
      expect(hasBackgroundActivity(viewport, capabilities), label).toBe(expected)
    }
  })

  it('B1/#11: matches Claude monitor, list, and no-done still-running rows plus narrow wraps', () => {
    const footer = ['  ? for shortcuts']
    const active = [
      claudeScreen(
        ['⏺ Monitor armed.', '✻ Baked for 5s · done 2:21 PM · 1 monitor still running'],
        footer
      ),
      claudeScreen(['⏺ ok', '✻ Sautéed for 0s · done 1:50 AM · 1 monitor still running'], footer),
      claudeScreen(
        ['⏺ ok', '✻ Worked for 1m 11s · done 2:54 PM · 1 shell, 1 monitor still running'],
        footer
      ),
      claudeScreen(
        ['⏺ ok', '✻ Churned for 9s · done 2:54 PM · 1 shell, 2 monitors still running'],
        footer
      ),
      claudeScreen(['⏺ ok', '✻ Baked for 3s · done 2:21 PM · 2 monitors still running'], footer),
      claudeScreen(['⏺ ok', '✻ Cooked for 4m 0s · 1 shell, 1 monitor still running'], footer),
      claudeScreen(['⏺ ok', '✻ Churned for 1m 32s · 1 monitor still running'], footer),
      claudeScreen(['✻ Churned for 4s · done 7:53 PM', '· 1 shell still running'], footer),
      claudeScreen(['✻ Churned for 4s · done 7:53 PM · 1 shell', 'still running'], footer),
      claudeScreen(
        ['⏺ Monitor armed.', '✻ Baked for 5s · done 2:21 PM'],
        ['  ⏵⏵ bypass permissions on · 1 mon…']
      ),
    ]
    for (const sample of active) {
      expect(detectBackgroundActivity(sample, caps('claude'))?.brand, sample).toBe('claude')
    }
    const inactive = [
      claudeScreen(
        ['⏺ Summary:', '  * Earlier job done · 1 shell still running in the old log'],
        footer
      ),
      claudeScreen(
        ['⏺ Monitor armed.', '✻ Baked for 5s · done 2:21 PM'],
        ['  ⏵⏵ bypass permissions on · 1 message…']
      ),
      claudeScreen(
        ['⏺ Monitor armed.', '✻ Baked for 5s · done 2:21 PM'],
        ['  ⏵⏵ bypass permissions on · 0 monitors']
      ),
    ]
    for (const sample of inactive) {
      expect(hasBackgroundActivity(sample, caps('claude')), sample).toBe(false)
    }
  })

  it('#8: treats Claude still-running rows above any newer non-status row as stale', () => {
    const footer = ['  ⏵⏵ bypass permissions on (shift+tab to cycle)']
    const stale = [
      claudeScreen(
        [
          '⏺ Started npm test in the background.',
          '✻ Churned for 4s · done 1:00 PM · 1 shell still running',
          '  ⎿ Background command "npm test" completed (exit code 0)',
        ],
        footer
      ),
      claudeScreen(
        [
          '⏺ Started npm test in the background.',
          '✻ Churned for 4s · done 1:00 PM · 1 shell still running',
          '  Context left until auto-compact: 8%',
        ],
        footer
      ),
      claudeScreen(
        [
          '⏺ Started npm test in the background.',
          '✻ Churned for 4s · done 1:00 PM · 1 shell still running',
          '! true',
          '  ⎿ (No output)',
        ],
        footer
      ),
      claudeScreen(
        [
          '⏺ The status row looks like this:',
          '  ✻ Churned for 0s · done 12:58 AM · 1 shell still running',
          '✻ Worked for 4s',
        ],
        footer
      ),
      claudeScreen(
        [
          '✻ Crunched for 4s · done 7:53PM ·',
          '1 shell still running',
          '  ⎿ Interrupted · What should Claude do instead?',
        ],
        footer
      ),
    ]
    for (const sample of stale) {
      expect(hasBackgroundActivity(sample, caps('claude')), sample).toBe(false)
    }
    expect(
      hasBackgroundActivity(
        claudeScreen(['⏺ ok', '✻ Churned for 4s · done 1:00 PM · 1 shell still running'], footer),
        caps('claude')
      )
    ).toBe(true)
  })

  it('#10: matches Claude parked subagent rows waiting on shells below the composer only', () => {
    const row = '  ○ general-purpose  waiting on 2 shells · nightly build · since Tuesday 5:33 AM'
    expect(
      detectBackgroundActivity(
        claudeScreen(
          ['⏺ Launched helper in background.', '✻ Churned for 4s · done 1:00 PM'],
          ['  ⏵⏵ bypass permissions on', row]
        ),
        caps('claude')
      )?.line
    ).toContain('waiting on 2 shells')
    expect(
      hasBackgroundActivity(
        claudeScreen(
          ['⏺ Launched helper in background.', '✻ Churned for 4s · done 1:00 PM'],
          ['  ○ general-purpose  waiting on 0 shells · nightly build']
        ),
        caps('claude')
      )
    ).toBe(false)
    expect(
      hasBackgroundActivity(
        claudeScreen(['⏺ Quoted:', row, '✻ Churned for 4s · done 1:00 PM'], ['  ? for shortcuts']),
        caps('claude')
      )
    ).toBe(false)
  })

  it('B2/#12: matches lone Gemini Background process rows without scanning transcript above StatusRow', () => {
    const geminiScreen = (statusRows: string[], scrollback: string[] = [], withRule = false) =>
      screen([
        ...scrollback,
        ...(withRule ? [RULE] : []),
        ...statusRows,
        BLOCK_TOP,
        ' >  Type your message',
        BLOCK_BOTTOM,
        ' ~/project main no sandbox gemini-3-pro 42% used',
      ])
    const active = [
      geminiScreen([' shift+tab to accept edits                     1 Background process']),
      geminiScreen([' shift+tab to accept edits', '  1 Background process']),
      geminiScreen([
        ' shift+tab to accept edits   1 GEMINI.md file · 2 MCP servers',
        '  · 1 Background process',
      ]),
      geminiScreen([' shift+tab to accept edits   1 GEMINI.md file · 1 Background', 'process']),
    ]
    for (const sample of active) {
      expect(detectBackgroundActivity(sample, caps('gemini'))?.brand, sample).toBe('gemini')
    }
    const inactive = [
      geminiScreen([
        '✦ The context summary reads:',
        '  Using: 1 GEMINI.md file · 1 Background process',
        'Using: 1 GEMINI.md file',
      ]),
      geminiScreen([
        '✦ Earlier status showed:',
        '  1 GEMINI.md file · 1 Background process',
        ' ? for shortcuts',
      ]),
      geminiScreen([
        '✦ Log output:',
        '1 Background process',
        ' shift+tab to accept edits        1 GEMINI.md file',
      ]),
      geminiScreen(
        ['Using: 1 GEMINI.md file'],
        ['✦ The context summary reads:', '  Using: 1 GEMINI.md file · 1 Background process'],
        true
      ),
    ]
    for (const sample of inactive) {
      expect(hasBackgroundActivity(sample, caps('gemini')), sample).toBe(false)
    }
  })

  it('#9: matches Ink-truncated Qwen single-item footer pills while excluding done/paused', () => {
    const qwenScreen = (below: string) => screen([RULE, ' > Type your message', RULE, below])
    for (const row of [
      '  ⏸ Ask permissions (shift + tab to… · 1 shel…  67% context used',
      '  ? for shortcuts · 1 mo…   67% context used',
      '  ? for shortcuts · 1 wo…   67% context used',
      '  ? for shortcuts · 1 dr…   67% context used',
      '  ? for shortcuts · 1 lo…   67% context used',
    ]) {
      expect(detectBackgroundActivity(qwenScreen(row), caps('qwen'))?.brand, row).toBe('qwen')
    }
    for (const row of [
      '  ? for shortcuts · 1 shell paused   67% context used',
      '  ? for shortcuts · 1 shell paused · 67% context used',
      '  ? for shortcuts · 1 task…   67% context used',
      '  ? for shortcuts · 1 task done   67% context used',
    ]) {
      expect(hasBackgroundActivity(qwenScreen(row), caps('qwen')), row).toBe(false)
    }
  })

  it('#13: excludes terminal-state Antigravity tray rows below the composer', () => {
    const agyScreen = (row: string) => screen([RULE, '>', RULE, row, RULE, '? for shortcuts'])
    for (const row of [
      '  ● Agent(self: Command Runner)  Sleep command · 10s',
      '  ● Agent(fix done handler)  running · 3s',
      '  ● Swarm(research)  2 posts',
    ]) {
      expect(detectBackgroundActivity(agyScreen(row), caps('agy'))?.brand, row).toBe('agy')
    }
    for (const row of [
      '  ● Agent(old)  finished · 2s',
      '  ● Agent(build)  completed · 4s',
      '  ● Swarm(research) done',
      '  ● Agent(deploy)  failed · exit 1',
      '  ● Agent(job) cancelled',
      '  ● Agent(job) canceled',
      '  ● Agent(job) stopped',
      '  ● Agent(job) error',
    ]) {
      expect(hasBackgroundActivity(agyScreen(row), caps('agy')), row).toBe(false)
    }
  })
})
