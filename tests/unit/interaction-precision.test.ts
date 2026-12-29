import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import {
  analyzeRenderedScreen,
  detectInteractivePrompt,
  isPromptReady,
} from '../../src/kernel/input-writer.ts'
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
    [
      'unboxed gemini draft composer below command output quoting picker footer',
      screen([
        '$ my-tool --help',
        '  ❯ 1. interactive picker example',
        '  ↑/↓ to navigate · Enter to select',
        '  Esc to cancel',
        '> refactor the parser',
        '~/proj (main)  no sandbox  gemini-2.5-pro',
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

    const expandedToolBusy = screen([
      '✶ Running… (15s · esc to interrupt)',
      ...Array.from({ length: 16 }, (_, i) => `  ⎿ Read chunk ${i + 1} of build log`),
      BOX_OPEN,
      '│ >                                                  │',
      BOX_CLOSE,
      '  ~/proj (main) · claude-sonnet-4-5',
    ])
    expect(analyzeRenderedScreen(expandedToolBusy, PUBLIC_CLI_CAPABILITIES.claude)).toEqual({
      prompt: null,
      busy: true,
      ready: false,
    })

    const starFrameBusy = screen([
      '✻ Running… (15s · esc to interrupt)',
      ...Array.from({ length: 16 }, (_, i) => `  ⎿ Read chunk ${i + 1} of build log`),
      BOX_OPEN,
      '│ >                                                  │',
      BOX_CLOSE,
      '  ? for shortcuts',
    ])
    expect(analyzeRenderedScreen(starFrameBusy, PUBLIC_CLI_CAPABILITIES.claude)).toEqual({
      prompt: null,
      busy: true,
      ready: false,
    })
  })

  it('ignores historical script spinners and tool-quoted interrupt hints above idle prompts', () => {
    const shellAfterBraille = screen([
      '⠋ Fetching packages...',
      ...Array.from({ length: 18 }, (_, i) => `installed pkg ${i}`),
      'Done.',
      'user@host ~/proj $ ',
    ])
    expect(analyzeRenderedScreen(shellAfterBraille, PUBLIC_CLI_CAPABILITIES.claude)).toEqual({
      prompt: null,
      busy: false,
      ready: true,
    })

    const claudeAfterBraille = screen([
      '⠋ Fetching packages...',
      ...Array.from({ length: 18 }, (_, i) => `installed pkg ${i}`),
      '⏺ 依赖安装完成。',
      BOX_OPEN,
      '│ >                                                  │',
      BOX_CLOSE,
      '  ? for shortcuts',
    ])
    expect(analyzeRenderedScreen(claudeAfterBraille, PUBLIC_CLI_CAPABILITIES.claude)).toEqual({
      prompt: null,
      busy: false,
      ready: true,
    })

    const rgQuotedInterrupt = screen([
      '⏺ Grep(pattern: "esc to interrupt")',
      '  ⎿ Found 1 match in src/kernel/input-writer.ts',
      '  ⎿ esc to interrupt',
      '⏺ 该提示位于输入写入模块。',
      BOX_OPEN,
      '│ >                                                  │',
      BOX_CLOSE,
      '  ? for shortcuts',
    ])
    expect(analyzeRenderedScreen(rgQuotedInterrupt, PUBLIC_CLI_CAPABILITIES.claude)).toEqual({
      prompt: null,
      busy: false,
      ready: true,
    })
  })

  it('recognizes an unboxed empty > prompt above ? for shortcuts as ready', () => {
    const unboxedIdle = screen(['> ', '  ? for shortcuts'])
    expect(analyzeRenderedScreen(unboxedIdle, PUBLIC_CLI_CAPABILITIES.claude)).toEqual({
      prompt: null,
      busy: false,
      ready: true,
    })
  })

  it('still detects boxed non-numbered option menus without an Esc footer (R1)', () => {
    const agyBoxedPermission = screen([
      'Allow command execution of "git status"?',
      '╭────────────────────────────────────────╮',
      '│ ❯ Yes, allow once                      │',
      '│   Yes, allow always                    │',
      '│   No                                   │',
      '╰────────────────────────────────────────╯',
    ])
    const agyResult = analyzeRenderedScreen(agyBoxedPermission, PUBLIC_CLI_CAPABILITIES.agy)
    expect(agyResult.prompt?.kind).toBe('permission')
    expect(agyResult.ready).toBe(false)

    const boxedOptionsWithStatusline = screen([
      '╭────────────────────────────────────────╮',
      '│ ❯ Option A                             │',
      '│   Option B                             │',
      '╰────────────────────────────────────────╯',
      '  ~/proj (main) · model',
    ])
    const optionResult = analyzeRenderedScreen(
      boxedOptionsWithStatusline,
      PUBLIC_CLI_CAPABILITIES.claude
    )
    expect(optionResult.prompt?.kind).toBe('modal')
    expect(optionResult.ready).toBe(false)
  })

  it('still detects permission, trust, and plan-mode dialogs above persistent status bars (R2)', () => {
    const cases: Array<[string, string, NonNullable<(typeof PUBLIC_CLI_CAPABILITIES)[string]>]> = [
      [
        'permission',
        screen([
          '● Would you like to run the following command?',
          '❯ 1. Yes, proceed',
          '  2. No',
          'Press enter to confirm or esc to cancel',
          '  ? for shortcuts',
        ]),
        PUBLIC_CLI_CAPABILITIES.codex!,
      ],
      [
        'trust',
        screen([
          'Do you trust the files in this folder?',
          '/Users/dev/workspace',
          '❯ 1. Yes, I trust this folder',
          '  2. No, exit',
          'Enter to confirm · Esc to cancel',
          '  ? for shortcuts',
        ]),
        PUBLIC_CLI_CAPABILITIES.claude!,
      ],
      [
        'permission',
        screen([
          '╭────────────────────────────────────────╮',
          '│ Bash(pnpm test)                        │',
          '│ Do you want to proceed?                │',
          '│ ❯ 1. Yes                               │',
          '│   2. No                                │',
          '╰────────────────────────────────────────╯',
          '  Esc to cancel',
          '  ? for shortcuts',
        ]),
        PUBLIC_CLI_CAPABILITIES.codex!,
      ],
      [
        'question',
        screen([
          '╭────────────────────────────────────────╮',
          '│ Would you like to proceed?             │',
          '│ ❯ 1. Yes, clear context                │',
          '│   2. Yes, manually approve edits       │',
          '│   3. No, keep planning                 │',
          '╰────────────────────────────────────────╯',
          '  Enter to select · ↑/↓ to navigate · Esc to cancel',
          '  ⏸ plan mode on (shift+tab to cycle)',
        ]),
        PUBLIC_CLI_CAPABILITIES.claude!,
      ],
      [
        'permission',
        screen(['Do you want to proceed?', '❯ 1. Yes', '  2. No', '  ? for shortcuts']),
        PUBLIC_CLI_CAPABILITIES.codex!,
      ],
      [
        'permission',
        screen([
          'Allow command execution? [y/n]',
          'Esc to cancel',
          '  gpt-5.3-codex · 92% context left',
        ]),
        PUBLIC_CLI_CAPABILITIES.codex!,
      ],
      [
        'modal',
        screen([
          '❯ 1. Update now',
          '  2. Skip',
          '↑↓ to navigate · Enter to select',
          '  @ : mention files',
        ]),
        PUBLIC_CLI_CAPABILITIES.qwen!,
      ],
    ]
    for (const [kind, sample, capabilities] of cases) {
      const claude = PUBLIC_CLI_CAPABILITIES.claude
      if (!capabilities || !claude) throw new Error('missing preset capabilities')
      for (const caps of [capabilities, claude]) {
        const result = analyzeRenderedScreen(sample, caps)
        expect(result.prompt?.kind, sample).toBe(kind)
        expect(result.ready, sample).toBe(false)
        expect(result.busy, sample).toBe(false)
      }
    }
  })

  it('ignores local CLI settings pickers for interaction alerts while keeping prompt unready', () => {
    const claude = PUBLIC_CLI_CAPABILITIES.claude
    const codex = PUBLIC_CLI_CAPABILITIES.codex
    const localPickers: Array<[string, string, typeof claude]> = [
      [
        'claude /model selector with Esc footer',
        screen([
          '> /model',
          'Select model',
          'Switch between Claude models. Applies to this session and future Claude Code sessions.',
          '❯ 1. Default (recommended) · Opus 4.5',
          '  2. Opus · Opus 4.5 for complex tasks',
          '  3. Sonnet · Sonnet 4.5 for everyday tasks',
          '  4. Haiku · Haiku 4.5 for quick tasks',
          '  5. Sonnet (1M context)',
          '  6. Opus (1M context)',
          '  7. Model A (preview)',
          '  8. Model B Flash',
          '  9. Model C Flash',
          'Esc to cancel',
        ]),
        claude,
      ],
      [
        'claude /model selector with navigate/select footer',
        screen([
          'Choose a model',
          '❯ 1. Opus 4.5',
          '  2. Sonnet 4.5',
          '  3. Haiku 4.5',
          '↑/↓ to navigate · Enter to select',
        ]),
        claude,
      ],
      [
        'claude /model selector with AskUserQuestion-style footer',
        screen([
          'Select model',
          '❯ 1. Default (recommended)',
          '  2. Opus',
          '  3. Sonnet',
          'Enter to select · ↑/↓ to navigate · Esc to cancel',
        ]),
        claude,
      ],
      [
        'claude /theme selector',
        screen([
          'Choose theme',
          '❯ 1. Dark',
          '  2. Light',
          '  3. Dark (colorblind-friendly)',
          '  4. Light (colorblind-friendly)',
          'Esc to cancel',
        ]),
        claude,
      ],
      [
        'claude /config settings menu',
        screen([
          'Settings',
          '❯ 1. Auto-compact',
          '  2. Theme',
          '  3. Notifications',
          '  4. Verbose output',
          'Enter to select · ↑/↓ to navigate · Esc to cancel',
        ]),
        claude,
      ],
      [
        'claude /permissions local rules manager',
        screen([
          'Permissions',
          'Manage permission rules for tools and commands.',
          '❯ 1. Allow rules',
          '  2. Ask rules',
          '  3. Deny rules',
          'Esc to cancel',
        ]),
        claude,
      ],
      [
        'claude /output-style selector',
        screen([
          'Select output style',
          '❯ 1. Default',
          '  2. Explanatory',
          '  3. Learning',
          'Esc to cancel',
        ]),
        claude,
      ],
      [
        'codex /model selector',
        screen([
          'Select model and reasoning effort',
          '› 1. gpt-5.2-codex (current)',
          '  2. gpt-5.2',
          '  3. gpt-5.1-codex-mini',
          'Press enter to confirm or esc to cancel',
        ]),
        codex,
      ],
      [
        'claude /model overlay above visible idle composer',
        screen([
          'Select model',
          '❯ 1. Default (recommended)',
          '  2. Opus',
          '  3. Sonnet',
          'Esc to cancel',
          BOX_OPEN,
          '│ >                                                  │',
          BOX_CLOSE,
          '  ? for shortcuts',
        ]),
        claude,
      ],
    ]
    for (const [name, sample, caps] of localPickers) {
      const analysis = analyzeRenderedScreen(sample, caps)
      expect(analysis.prompt, name).toBeNull()
      expect(analysis.busy, name).toBe(false)
      expect(analysis.ready, name).toBe(false)
      expect(isPromptReady(sample, caps, { preRendered: true }), name).toBe(false)
    }
  })

  it('still reports decision menus that mention models, themes, or settings', () => {
    const claude = PUBLIC_CLI_CAPABILITIES.claude
    const decisionMenus: Array<[string, string, string]> = [
      [
        'AskUserQuestion asking which model to use',
        'question',
        screen([
          'Question 1 of 2',
          'Which model should we use for this task?',
          '❯ 1. Sonnet 4.5 (Recommended)',
          '  2. Opus 4.5',
          '  3. Type something.',
          'Enter to select · ↑/↓ to navigate',
        ]),
      ],
      [
        'model migration prompt with model choices',
        'migration',
        screen([
          'Model migration available',
          'Select model',
          '❯ 1. Migrate to the new model',
          '  2. Keep current model',
          'Enter to confirm · Esc to cancel',
        ]),
      ],
      [
        'login method picker',
        'login',
        screen([
          'Select a login method',
          '❯ 1. Sign in with account',
          '  2. Enter your API key',
          'Esc to cancel',
        ]),
      ],
      [
        'permission request inside settings context',
        'permission',
        screen(['Settings', 'Do you want to proceed?', '❯ 1. Yes', '  2. No', 'Esc to cancel']),
      ],
      [
        'unboxed question asking to select a theme for the app UI',
        'question',
        screen([
          'Choose a theme for the landing page?',
          '❯ 1. Minimal',
          '  2. Editorial',
          '  3. Type something.',
          'Enter to select · ↑/↓ to navigate',
        ]),
      ],
    ]
    for (const [name, kind, sample] of decisionMenus) {
      const analysis = analyzeRenderedScreen(sample, claude)
      expect(analysis.prompt?.kind, name).toBe(kind)
      expect(analysis.ready, name).toBe(false)
    }
  })

  it('evaluates long path-like non-prompt lines in linear time without ReDoS (BUG-W1-03)', () => {
    const seg = 'SomeVeryLongDirectorySegmentNameWithoutAnySlashInsideIt1234567890abcdef'
    const nonPrompts = [
      '/var/folders/hf/wv383pdd1wj_s63dvbnh5nph0000gn/T/build.log',
      `~/Library/CloudStorage/${seg}.txt`,
      `/var/folders/hf/${seg}${seg}/zsh_120_col_wrapped_echo_without_prompt`,
      `/very/${seg}xyz/${seg}abc/file`,
    ]
    const prompts = [
      '~/project on main ❯',
      '➜  ~/project git:(main) ✗',
      '/a/b ❯',
      '/var/folders/hf/wv383pdd1wj_s63dvbnh5nph0000gn/T/proj on main ❯',
      'PS C:\\Users\\dev>',
      'user@host:~/proj $ ',
    ]
    const screenActivityUrl = new URL('../../src/kernel/screen-activity.ts', import.meta.url).href
    const interactionPromptUrl = new URL('../../src/kernel/interaction-prompt.ts', import.meta.url)
      .href
    const script = `
      import assert from 'node:assert/strict'
      import { performance } from 'node:perf_hooks'
      const { isShellPromptLine } = await import(process.argv[1])
      const { analyzeRenderedScreen } = await import(process.argv[2])
      for (const line of ${JSON.stringify(nonPrompts)}) {
        const start = performance.now()
        const shell = isShellPromptLine(line)
        const analysis = analyzeRenderedScreen(line, null)
        const elapsed = performance.now() - start
        assert.equal(shell, false, line)
        assert.deepEqual(analysis, { prompt: null, busy: false, ready: false }, line)
        assert.ok(elapsed < 50, \`expected <50ms, took \${elapsed}ms: \${line}\`)
      }
      for (const line of ${JSON.stringify(prompts)}) {
        assert.equal(isShellPromptLine(line), true, line)
        assert.deepEqual(analyzeRenderedScreen(line, null), { prompt: null, busy: false, ready: true }, line)
      }
      console.log('ok')
    `
    const stdout = execFileSync(
      process.execPath,
      [
        '--no-warnings',
        '--input-type=module',
        '-e',
        script,
        screenActivityUrl,
        interactionPromptUrl,
      ],
      { timeout: 10_000, encoding: 'utf8' }
    )
    expect(stdout.trim()).toBe('ok')
  })
})
