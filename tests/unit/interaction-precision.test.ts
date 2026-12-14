import { describe, expect, it } from 'vitest'
import { analyzeRenderedScreen, detectInteractivePrompt } from '../../src/kernel/input-writer.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'

const BOX_OPEN = '╭────────────────────────────────────────────────────╮'
const BOX_CLOSE = '╰────────────────────────────────────────────────────╯'
const screen = (lines: string[]) => lines.join('\n')

describe('interaction detection precision (false-positive regressions)', () => {
  const negatives: Array<[string, string]> = [
    [
      'claude composer with placeholder below (y/n) chat question',
      screen([
        '⏺ 是否需要我继续拆分模块？(y/n)',
        BOX_OPEN,
        '│ ❯ Try "refactor this file"                       │',
        BOX_CLOSE,
        '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
      ]),
    ],
    [
      'claude composer with draft below numbered list and proceed question',
      screen([
        'Here are the options:',
        '1. Refactor auth',
        '2. Keep as is',
        'Would you like to apply option 1?',
        BOX_OPEN,
        '│ ❯ tell me more                                   │',
        BOX_CLOSE,
        '  ? for shortcuts',
      ]),
    ],
    [
      'claude composer with placeholder below AskUserQuestion tool history',
      screen([
        '⏺ AskUserQuestion(questions: [{ question: "Which database?" }])',
        '  ⎿  User answered: SQLite',
        '⏺ 已按 SQLite 更新配置。',
        BOX_OPEN,
        '│ ❯ How can I help you today?                      │',
        BOX_CLOSE,
        '  ~/proj (main)',
      ]),
    ],
    [
      'claude composer with draft below Enter to select / Esc to cancel prose',
      screen([
        '⏺ 在菜单中按 Enter to select 选择，或按 Esc to cancel 退出。',
        BOX_OPEN,
        '│ ❯ draft message                                  │',
        BOX_CLOSE,
        '  ~/proj (main)',
      ]),
    ],
    [
      'gemini composer with draft below numbered list and question',
      screen([
        'Here is the plan:',
        '1. Update deps',
        '2. Run tests',
        '? Should I proceed?',
        BOX_OPEN,
        '│ > hello gemini                                   │',
        '│   second line of draft                           │',
        BOX_CLOSE,
        '~/proj (main)  no sandbox  gemini-2.5-pro',
      ]),
    ],
    [
      'path-prefixed shell prompt below finished script output',
      screen([
        'Choose target environment:',
        '  1. staging',
        '  2. production',
        'Press Enter to confirm (y/n)',
        'Aborted.',
        '~/project on main ❯',
      ]),
    ],
    [
      'esc-dismissed permission dialog above composer with draft and custom statusline',
      screen([
        'Do you want to proceed?',
        '❯ 1. Yes',
        '  2. No',
        'Esc to cancel',
        '⎿ Interrupted · What should Claude do instead?',
        BOX_OPEN,
        '│ ❯ actually do not run that                       │',
        BOX_CLOSE,
        '  ~/proj (main)',
      ]),
    ],
    [
      'idle custom statusline + composer above AskUserQuestion history and (y/n)',
      screen([
        '⏺ 上一步调用了 AskUserQuestion，你选择了方案 1。是否继续？(y/n)',
        BOX_OPEN,
        '│ >                                                  │',
        BOX_CLOSE,
        '  agent-studio (main) · claude-sonnet-4-5',
        '  Context left until auto-compact: 18%',
      ]),
    ],
    [
      'idle truncated bypass footer above (y/n) chat question',
      screen([
        '⏺ 是否继续执行迁移？(y/n)',
        BOX_OPEN,
        '> ',
        BOX_CLOSE,
        '  ⏵⏵ bypass permissions on',
      ]),
    ],
  ]

  for (const [name, sample] of negatives) {
    it(`returns null for ${name}`, () => {
      expect(detectInteractivePrompt(sample, { preRendered: true })).toBeNull()
    })
  }

  const positives: Array<[string, string, string]> = [
    [
      'claude permission box',
      'permission',
      screen([
        BOX_OPEN,
        '│ Bash command: pnpm test                            │',
        '│ Do you want to proceed?                            │',
        '│ ❯ 1. Yes                                           │',
        "│   2. Yes, and don't ask again for pnpm commands    │",
        '│   3. No                                            │',
        BOX_CLOSE,
        'Esc to cancel',
      ]),
    ],
    [
      'claude trust dialog',
      'trust',
      screen([
        'Do you trust the files in this folder?',
        '',
        '/Users/dev/workspace',
        '',
        '❯ 1. Yes, I trust this folder',
        '  2. No, exit',
        '',
        'Enter to confirm · Esc to cancel',
      ]),
    ],
    [
      'claude AskUserQuestion selector',
      'question',
      screen([
        'Question 1 of 2',
        'Which state library should we adopt?',
        '❯ 1. Zustand (Recommended)',
        '  2. Redux Toolkit',
        '  3. Jotai',
        '  4. Type something.',
        'Enter to select · ↑/↓ to navigate',
      ]),
    ],
    ['generic y/n permission prompt', 'permission', 'Allow command execution? [y/n]'],
    [
      'codex permission prompt',
      'permission',
      screen([
        '● Would you like to run the following command?',
        '└ bash -lc "pnpm test"',
        '',
        '❯ 1. Yes, proceed',
        '  2. No, and tell Codex what to do differently',
        'Press enter to confirm or esc to cancel',
      ]),
    ],
  ]

  for (const [name, kind, sample] of positives) {
    it(`still detects ${name}`, () => {
      const analysis = analyzeRenderedScreen(sample, PUBLIC_CLI_CAPABILITIES.claude)
      expect(analysis.prompt?.kind).toBe(kind)
      expect(analysis.busy).toBe(false)
      expect(analysis.ready).toBe(false)
    })
  }

  it('still detects a real y/n prompt after long non-spinner build output', () => {
    const sample = screen([
      '$ ./scripts/release.sh',
      ...Array.from({ length: 16 }, (_, i) => `[build] chunk ${i + 1} compiled`),
      'Overwrite snapshot? (y/n)',
    ])
    expect(detectInteractivePrompt(sample, { preRendered: true })?.kind).toBe('permission')
  })

  it('still detects a boxed question whose cursor row is not numbered and has no footer', () => {
    const sample = screen([
      '╭──────────────────────────────╮',
      '│ ? Which region should we use?│',
      '│ ❯ us-east-1                  │',
      '│   eu-west-1                  │',
      '│   Type something.            │',
      '╰──────────────────────────────╯',
    ])
    expect(detectInteractivePrompt(sample, { preRendered: true })?.kind).toBe('question')
  })

  it('does not treat multi-line boxed drafts, rule composers, or PowerShell prompts as dialogs', () => {
    const samples = [
      screen([
        'Do you want to proceed?',
        '❯ 1. Yes',
        '  2. No',
        BOX_OPEN,
        '│ ❯ please hold on:                                │',
        '│   1. first check the logs                        │',
        '│   2. then wait for my review                     │',
        BOX_CLOSE,
        '  ~/proj (main) · claude-sonnet-4-5',
      ]),
      screen([
        'Would you like to proceed?',
        '1. Yes',
        '2. No',
        '────────────────────────────────────────────────────',
        '❯ draft reply',
        '────────────────────────────────────────────────────',
        '  ~/proj (main)',
      ]),
      screen(['Press Enter to confirm (y/n)', 'Aborted.', 'PS C:\\Users\\dev\\project>']),
    ]
    for (const sample of samples) {
      expect(detectInteractivePrompt(sample, { preRendered: true }), sample).toBeNull()
    }
  })

  it('treats idle Claude v2 boxed composers and Esc-dismissed dialogs as ready, not busy', () => {
    const claude = PUBLIC_CLI_CAPABILITIES.claude
    const v2EmptyComposer = screen([
      '⏺ 是否需要我继续？(y/n)',
      BOX_OPEN,
      '│ >                                                  │',
      BOX_CLOSE,
      '  ~/proj (main) · claude-sonnet-4-5',
    ])
    expect(analyzeRenderedScreen(v2EmptyComposer, claude)).toEqual({
      prompt: null,
      busy: false,
      ready: true,
    })

    const dismissedMenu = screen([
      'Do you want to proceed?',
      '❯ 1. Yes',
      '  2. No',
      'Esc to cancel',
      '⎿ Interrupted · What should Claude do instead?',
      BOX_OPEN,
      '│ ❯                                                  │',
      BOX_CLOSE,
      '  ~/proj (main)',
    ])
    expect(analyzeRenderedScreen(dismissedMenu, claude)).toEqual({
      prompt: null,
      busy: false,
      ready: true,
    })
  })

  it('keeps interrupt hints above the composer classified as busy', () => {
    const codexBusy = screen(['• Working (6s • esc to interrupt)', '› ', '  ? for shortcuts'])
    expect(analyzeRenderedScreen(codexBusy, PUBLIC_CLI_CAPABILITIES.codex)).toEqual({
      prompt: null,
      busy: true,
      ready: false,
    })

    const ctrlCBusy = screen(['Press Ctrl+C to interrupt', '│ ❯  │', '  ? for shortcuts'])
    expect(analyzeRenderedScreen(ctrlCBusy, PUBLIC_CLI_CAPABILITIES.claude)).toEqual({
      prompt: null,
      busy: true,
      ready: false,
    })
  })
})
