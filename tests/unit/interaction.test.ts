import { describe, expect, it } from 'vitest'
import { detectInteractivePrompt } from '../../src/kernel/input-writer.ts'

const screen = (lines: string[]) => lines.join('\r\n')

describe('detectInteractivePrompt', () => {
  it('detects trust dialogs (Claude numbered style and default-No arrow style)', () => {
    const claudeTrust = screen([
      'Do you trust the files in this folder?',
      '',
      '/Users/dev/project',
      '',
      '❯ 1. Yes, I trust this folder',
      '  2. No, exit',
      '',
      'Enter to confirm · Esc to exit',
    ])
    expect(detectInteractivePrompt(claudeTrust, { preRendered: true })).toMatchObject({
      kind: 'trust',
      label: '信任目录确认',
    })

    const defaultNoTrust = screen([
      'Do you trust the files in this folder?',
      '',
      'C:\\Users\\dev\\project',
      '',
      '❯ No, exit',
      '  Yes, I trust this folder',
      '',
      '↑↓ navigate · Enter select · Esc exit',
    ])
    const match = detectInteractivePrompt(defaultNoTrust, { preRendered: true })
    expect(match?.kind).toBe('trust')
    expect(match?.excerpt).toContain('No, exit')
  })

  it('detects model migration prompts', () => {
    const migration = screen([
      'Model migration available',
      'claude-sonnet-4 is retiring soon.',
      '❯ 1. Migrate to the new model',
      '  2. Keep current model',
      '↑↓ to navigate · Enter to select',
    ])
    expect(detectInteractivePrompt(migration, { preRendered: true })?.kind).toBe('migration')
  })

  it('detects login/authentication prompts inside dialogs', () => {
    const loginBox = screen([
      '╭────────────────────────────────────────╮',
      '│ Select login method:                   │',
      '│ ❯ 1. Log in with your account          │',
      '│   2. Paste your API key                │',
      '╰────────────────────────────────────────╯',
    ])
    expect(detectInteractivePrompt(loginBox, { preRendered: true })).toMatchObject({
      kind: 'login',
      label: '登录认证提示',
    })

    const standaloneLogin = screen([
      'Welcome back!',
      'Log in to continue',
      '❯ 1. Sign in with browser',
      '  2. Enter your API key',
    ])
    expect(detectInteractivePrompt(standaloneLogin, { preRendered: true })?.kind).toBe('login')
  })

  it('detects permission approval prompts (boxed dialogs and y/n confirmations)', () => {
    const permissionBox = screen([
      '╭────────────────────────────────────────────╮',
      '│ Bash command: pnpm test                    │',
      '│ Do you want to proceed?                    │',
      '│ ❯ 1. Yes                                   │',
      "│   2. Yes, and don't ask again              │",
      '│   3. No                                    │',
      '╰────────────────────────────────────────────╯',
      'Esc to cancel',
    ])
    expect(detectInteractivePrompt(permissionBox, { preRendered: true })).toMatchObject({
      kind: 'permission',
      label: '权限确认请求',
    })

    const yesNo = 'Allow command execution of rm -rf dist? [y/n]'
    expect(detectInteractivePrompt(yesNo, { preRendered: true })?.kind).toBe('permission')
  })

  it('detects clarification question prompts (strong cues, boxed headers, and non-privileged y/n)', () => {
    const strong = screen([
      'Question 1 of 2',
      'Which schema should we use?',
      '❯ Existing schema',
      '  New schema',
      'Enter to select · ↑/↓ to navigate',
    ])
    expect(detectInteractivePrompt(strong, { preRendered: true })?.kind).toBe('question')

    const boxedQuestion = screen([
      '╭──────────────────────────────╮',
      '│ ? Which region should we use?│',
      '│ ❯ us-east-1                  │',
      '│   eu-west-1                  │',
      '│   Type something.            │',
      '╰──────────────────────────────╯',
    ])
    expect(detectInteractivePrompt(boxedQuestion, { preRendered: true })).toMatchObject({
      kind: 'question',
      label: '等待回答问题',
    })

    const fakeCliQuestion = screen([
      '? Clarification needed for worker: Which approach should we use?',
      '❯ Option A (default)',
      '  Option B (recommended)',
      '  Other (custom answer)',
      '↑↓ navigate · Enter select · or type an answer and press Enter',
      'Answer: ',
    ])
    expect(detectInteractivePrompt(fakeCliQuestion, { preRendered: true })?.kind).toBe('question')

    const yesNo = 'Use TypeScript for this module? (y/n)'
    expect(detectInteractivePrompt(yesNo, { preRendered: true })?.kind).toBe('question')
  })

  it('detects generic interactive modals and picker menus', () => {
    const modal = screen([
      'A new version is available.',
      '❯ 1. Update now',
      '  2. Skip',
      '↑↓ to navigate · Enter to select',
    ])
    expect(detectInteractivePrompt(modal, { preRendered: true })).toMatchObject({
      kind: 'modal',
      label: '交互确认弹窗',
    })
  })

  it('returns null for idle Claude/Codex/Gemini/Kimi/AGY prompts and busy spinners', () => {
    const idleScreens = [
      screen([
        '✻ Worked for 4s',
        '────────────────────',
        '❯ ',
        '────────────────────',
        '  ? for shortcuts',
      ]),
      screen(['──────────────', '› ', '──────────────', '  gpt-5.3-codex · 92% context left']),
      screen(['╭──────────╮', '│ >        │', '╰──────────╯', 'Type your message']),
      screen(['✨ ❯ ', '────────────────────', '  shift+tab to cycle']),
      screen(['│ >        │', '@ : mention files']),
      'user@host ~/project $ ',
      'user@host project % ',
    ]
    for (const idle of idleScreens) {
      expect(detectInteractivePrompt(idle, { preRendered: true }), idle).toBeNull()
    }

    const busyScreens = [
      screen([
        '✶ Thinking… (2s · ↓ 120 tokens)',
        '────────────────────',
        '❯ ',
        '────────────────────',
        '  esc to interrupt',
      ]),
      screen(['⠋ Running tests…']),
      screen(['● Compiling... (4s)']),
    ]
    for (const busy of busyScreens) {
      expect(detectInteractivePrompt(busy, { preRendered: true }), busy).toBeNull()
    }
  })

  it('does not false-positive on prose mentioning "Log in", "?", or numbered lists above an idle prompt', () => {
    const proseScreens = [
      screen([
        'Next steps:',
        '1. Log in to your cloud console and create a project.',
        '2. How do I configure vitest? Check vitest.config.ts.',
        '',
        '❯ ',
      ]),
      screen([
        'You can Sign in with GitHub later if you want sync.',
        'Why does pnpm build fail? Because the lockfile is stale.',
        '──────────────',
        '› ',
        '──────────────',
        '  ctrl+p commands',
      ]),
      screen([
        '╭────────────────────────────────────╮',
        '│ > Log in to                        │',
        '╰────────────────────────────────────╯',
      ]),
      '',
    ]
    for (const prose of proseScreens) {
      expect(detectInteractivePrompt(prose, { preRendered: true }), prose).toBeNull()
    }
  })

  it('v0.4.0: returns null for all 5 real production false-positive classes', () => {
    const falsePositives: Array<[string, string]> = [
      [
        'class-1 braille Running command + Tip + Gemini status bar',
        screen([
          '✻ Worked for 3s',
          '⢿ Running command... 21s',
          '  └ Tip: Use @ to include files or /commands for shortcuts',
          'esc to cancel · auto · Gemini',
        ]),
      ],
      [
        'class-2 braille Generating + Tip',
        screen([
          '⣽ Generating...',
          '  └ Tip: You can drag and drop images into the terminal',
          'esc to cancel · auto · Gemini',
        ]),
      ],
      [
        'class-3 Ran/Called/Thought bullets without a braille spinner',
        screen([
          '● Ran 3 commands (pnpm check && pnpm typecheck && pnpm test)',
          '  └ ✓ All checks passed',
          '● Called 1 MCP tool (server: github)',
          '▸ Thought for 14s',
          'esc to cancel · auto · Gemini',
        ]),
      ],
      [
        'class-3b Ran/Thought bullets scrolled idle below',
        screen([
          '● Ran 3 commands (ls -la)',
          '● Called 1 MCP tool',
          '▸ Thought for 14s',
          '────────────────────',
          '❯ ',
          '────────────────────',
          '  ? for shortcuts',
        ]),
      ],
      [
        'class-4a idle bare > prompt below long <studio-message> quoting modal phrases (boundary scrolled off)',
        screen([
          '<studio-message from="leader" kind="send">',
          'Quoted text: "Do you trust" and "Quick safety check"',
          ...Array.from({ length: 30 }, (_, i) => ` filler context line ${i}`),
          'Also quoted: "Do you want to proceed?" and "AskUserQuestion"',
          '</studio-message>',
          '> ',
        ]),
      ],
      [
        'class-4b AGY Auto mode bare > composer above quoted modal phrases',
        screen([
          '<studio-message from="leader" kind="send">',
          'Please verify "Do you trust", "Quick safety check", "Do you want to proceed?", "AskUserQuestion".',
          '❯ 1. Yes',
          '  2. No',
          '</studio-message>',
          '> Auto mode: edits & safe commands auto-approved',
        ]),
      ],
      [
        'class-4c boxed AGY Auto mode composer above quoted modal phrases',
        screen([
          '<studio-message from="leader" kind="send">',
          'Quoted: "Do you trust" / "Quick safety check" / "Do you want to proceed?" / "AskUserQuestion"',
          '❯ 1. Yes',
          '  2. No',
          '</studio-message>',
          '╭──────────────────────────────────────────────────────╮',
          '│ > Auto mode: edits & safe commands auto-approved     │',
          '╰──────────────────────────────────────────────────────╯',
        ]),
      ],
      [
        'class-5a Interrupted · What should Claude do instead? with divider and shortcuts',
        screen([
          '✻ Worked for 9s',
          '⎿ Interrupted · What should Claude do instead?',
          '────────────────────',
          '❯ ',
          '────────────────────',
          '  ? for shortcuts',
        ]),
      ],
      [
        'class-5b Interrupted · What should Claude do instead? with bare prompt only',
        screen(['⎿ Interrupted · What should Claude do instead?', '❯ ']),
      ],
    ]
    for (const [label, sample] of falsePositives) {
      expect(detectInteractivePrompt(sample, { preRendered: true }), label).toBeNull()
    }
  })

  it('v0.4.0: keeps 100% detection of real Claude/Codex/AGY/Kimi trust, login, permission, and AskUserQuestion modals', () => {
    const realModals: Array<[string, string, string]> = [
      [
        'claude trust',
        'trust',
        screen([
          'Do you trust the files in this folder?',
          '',
          '/Users/dev/agent-studio',
          '',
          '❯ 1. Yes, I trust this folder',
          '  2. No, exit',
          '',
          'Enter to confirm · Esc to exit',
        ]),
      ],
      [
        'codex trust',
        'trust',
        screen([
          'You are running Codex in /Users/dev/agent-studio',
          '',
          '❯ 1. Yes, I trust this directory',
          '  2. No, exit',
          '',
          'Press enter to confirm or esc to cancel',
        ]),
      ],
      [
        'agy trust',
        'trust',
        screen([
          'Do you trust the files in this folder?',
          '/Users/dev/agent-studio',
          '❯ Yes, I trust this folder',
          '  No, exit',
        ]),
      ],
      [
        'kimi quick safety check',
        'trust',
        screen([
          'Quick safety check',
          'Kimi wants to access files in /Users/dev/agent-studio',
          '❯ Trust and continue',
          '  Cancel',
          '↑↓ to navigate · Enter to select',
        ]),
      ],
      [
        'kimi login',
        'login',
        screen([
          '╭────────────────────────────────────╮',
          '│ Authentication required            │',
          '│ ❯ 1. Log in with browser           │',
          '│   2. Paste your API key            │',
          '╰────────────────────────────────────╯',
          '↑↓ to navigate · Enter to select',
        ]),
      ],
      [
        'codex login',
        'login',
        screen([
          'Sign in to Codex',
          '❯ 1. Sign in with ChatGPT',
          '  2. Enter your API key',
          'Press enter to confirm or esc to cancel',
        ]),
      ],
      [
        'claude permission',
        'permission',
        screen([
          '╭────────────────────────────────────────────╮',
          '│ Bash(pnpm test)                            │',
          '│ Do you want to proceed?                    │',
          '│ ❯ 1. Yes                                   │',
          "│   2. Yes, and don't ask again              │",
          '│   3. No                                    │',
          '╰────────────────────────────────────────────╯',
          'Esc to cancel',
        ]),
      ],
      [
        'codex permission',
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
      [
        'agy permission',
        'permission',
        screen([
          'Allow command execution of "git status"?',
          '❯ Yes, allow once',
          '  Yes, allow always',
          '  No',
        ]),
      ],
      [
        'claude AskUserQuestion',
        'question',
        screen([
          'Question 1 of 1',
          'AskUserQuestion: Which test database should we use?',
          '❯ PostgreSQL (Recommended)',
          '  SQLite',
          '  Type something.',
          'Enter to select · ↑/↓ to navigate',
        ]),
      ],
    ]
    for (const [label, expectedKind, sample] of realModals) {
      const match = detectInteractivePrompt(sample, { preRendered: true })
      expect(match?.kind, label).toBe(expectedKind)
    }
  })
})
