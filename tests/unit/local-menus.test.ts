import { describe, expect, it } from 'vitest'
import {
  analyzeRenderedScreen,
  detectInteractiveBlocker,
  detectInteractivePrompt,
  isPromptReady,
} from '../../src/kernel/input-writer.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'
import type { NodeInteractionKind } from '../../src/shared/types.ts'

const BOX_OPEN = '╭────────────────────────────────────────────────────────────╮'
const BOX_CLOSE = '╰────────────────────────────────────────────────────────────╯'
const RULE = '────────────────────────────────────────────────────────────'
const COMPOSER = [
  BOX_OPEN,
  '│ >                                                          │',
  BOX_CLOSE,
]
const DISTRACTOR = '⏺ Earlier turn: Do you want to proceed? Type something. Log in to continue?'
const screen = (lines: string[]) => lines.join('\n')

describe('local CLI menus and autocomplete are not interaction blockers', () => {
  const claude = PUBLIC_CLI_CAPABILITIES.claude
  const codex = PUBLIC_CLI_CAPABILITIES.codex

  const localScreens: Array<[string, string]> = [
    [
      'claude /model box below scrollback quoting ?, Type something, and Do you want to proceed',
      screen([
        '⏺ Earlier turn: Do you want to proceed? Type something. Log in to continue?',
        '> /model',
        BOX_OPEN,
        '│ Select Model                                               │',
        '│ Switch between Claude models. Applies to this session      │',
        '│ and future Claude Code sessions.                           │',
        '│ ❯ 1. Default (recommended)   Opus 4.5 · Most capable       │',
        '│   2. Opus                    Opus 4.5 for complex tasks    │',
        '│   3. Sonnet                  Sonnet 4.5 for everyday tasks │',
        '│   4. Haiku                   Haiku 4.5 for quick tasks     │',
        '│   5. Sonnet (1M context)     Sonnet 4.5 with long context  │',
        '│   6. Opus (1M context)       Opus 4.5 with long context    │',
        '│   Esc to cancel                                            │',
        BOX_CLOSE,
        ...COMPOSER,
        '  ? for shortcuts',
      ]),
    ],
    [
      'claude /model unboxed with cursor near the bottom and navigate/select footer',
      screen([
        '⏺ 需要我切换模型吗？',
        '> /model',
        'Choose a model',
        'Switch between Claude models for this session.',
        '  1. Default (recommended)',
        '  2. Opus 4.5',
        '  3. Sonnet 4.5',
        '  4. Haiku 4.5',
        '  5. Sonnet (1M context)',
        '  6. Opus (1M context)',
        '  7. Model A (preview)',
        '❯ 8. Model B',
        '  9. Model C',
        '↑/↓ to navigate · Enter to select · Esc to cancel',
      ]),
    ],
    [
      'claude /permissions local rules manager',
      screen([
        BOX_OPEN,
        '│ Permissions                                                │',
        '│ Manage permission rules for tools and commands.            │',
        '│ ❯ 1. Default mode: Default                                 │',
        '│   2. Allow rules                                           │',
        '│   3. Ask rules                                             │',
        '│   4. Deny rules                                            │',
        BOX_CLOSE,
        'Enter to select · ↑/↓ to navigate · Esc to cancel',
      ]),
    ],
    [
      'claude /help slash command picker',
      screen([
        '> /help',
        '❯ /help       Show help and available commands',
        '  /clear      Clear conversation history',
        '  /model      Switch between Claude models',
        '  /config     Configure settings',
        '  /permissions Manage tool permissions',
        '↑/↓ to navigate · Enter to select · Esc to cancel',
      ]),
    ],
    [
      'claude keyboard shortcuts dialog',
      screen([
        BOX_OPEN,
        '│ Keyboard Shortcuts                                         │',
        '│ ❯ 1. General                                               │',
        '│   2. Editing                                               │',
        '│   3. Navigation                                            │',
        BOX_CLOSE,
        'Esc to cancel',
      ]),
    ],
    [
      'slash command autocomplete above boxed composer',
      screen([
        '⏺ Ready for the next step.',
        '  ❯ /model   Switch between Claude models',
        '    /mcp     Manage MCP servers',
        '    /memory  Edit project memory',
        BOX_OPEN,
        '│ > /m                                                       │',
        BOX_CLOSE,
        '  ? for shortcuts',
      ]),
    ],
    [
      '@ file autocomplete above boxed composer',
      screen([
        '⏺ Ready for the next step.',
        '  ❯ src/kernel/service.ts',
        '    src/kernel/index.ts',
        '    src/shared/types.ts',
        BOX_OPEN,
        '│ > @src                                                     │',
        BOX_CLOSE,
        '  ? for shortcuts',
      ]),
    ],
    [
      'codex /model selector above idle hint',
      screen([
        'Select model and reasoning effort',
        '› 1. gpt-5.2-codex (current)',
        '  2. gpt-5.2',
        '  3. gpt-5.1-codex-mini',
        'Press enter to confirm or esc to cancel',
        '  gpt-5.2-codex · 92% context left',
      ]),
    ],
    [
      'A: claude v2 /model above unboxed rule composer with confirm/cancel footer below',
      screen([
        DISTRACTOR,
        '> /model',
        'Select Model',
        'Switch between Claude models. Applies to this session.',
        '❯ 1. Default (recommended)   Opus 4.5 · Most capable',
        '  2. Opus                    Opus 4.5 for complex tasks',
        '  3. Sonnet                  Sonnet 4.5 for everyday tasks',
        RULE,
        '>',
        RULE,
        '  Enter to confirm · Esc to cancel',
      ]),
    ],
    [
      'B: claude v2 /model box above boxed composer with confirm/cancel footer below',
      screen([
        DISTRACTOR,
        '> /model',
        BOX_OPEN,
        '│ Select Model                                               │',
        '│ ❯ 1. Default (recommended)                                 │',
        '│   2. Opus                                                  │',
        '│   3. Sonnet                                                │',
        BOX_CLOSE,
        ...COMPOSER,
        '  Enter to confirm · Esc to cancel',
      ]),
    ],
    [
      'C: claude v2 /model and confirm/cancel footer above unboxed rule composer with ? for shortcuts',
      screen([
        DISTRACTOR,
        '> /model',
        'Select Model',
        '❯ 1. Default (recommended)',
        '  2. Opus',
        '  3. Sonnet',
        '  Enter to confirm · Esc to cancel',
        RULE,
        '>',
        RULE,
        '  ? for shortcuts',
      ]),
    ],
    [
      'D: claude v2 /m slash autocomplete above unboxed rule composer with ? for shortcuts',
      screen([
        DISTRACTOR,
        '  ❯ /model   Switch between Claude models',
        '    /mcp     Manage MCP servers',
        '    /memory  Edit project memory',
        RULE,
        '> /m',
        RULE,
        '  ? for shortcuts',
      ]),
    ],
    [
      'E: claude v2 /m slash autocomplete above unboxed rule composer with confirm/cancel footer below',
      screen([
        DISTRACTOR,
        '  ❯ /model   Switch between Claude models',
        '    /mcp     Manage MCP servers',
        '    /memory  Edit project memory',
        RULE,
        '> /m',
        RULE,
        '  Enter to confirm · Esc to cancel',
      ]),
    ],
    [
      'claude v2 @ file autocomplete above unboxed rule composer',
      screen([
        DISTRACTOR,
        '  ❯ src/kernel/service.ts',
        '    src/kernel/index.ts',
        '    src/shared/types.ts',
        RULE,
        '> @src',
        RULE,
        '  ? for shortcuts',
      ]),
    ],
    [
      'claude v2 /theme above unboxed rule composer with select/navigate footer below',
      screen([
        DISTRACTOR,
        '> /theme',
        'Choose theme',
        '❯ 1. Dark mode',
        '  2. Light mode',
        '  3. Dark mode (colorblind-friendly)',
        RULE,
        '>',
        RULE,
        '  Enter to select · ↑/↓ to navigate · Esc to cancel',
      ]),
    ],
    [
      'codex /model above unboxed rule composer with confirm/cancel footer below',
      screen([
        DISTRACTOR,
        'Select model and reasoning effort',
        '› 1. gpt-5.2-codex (current)',
        '  2. gpt-5.2',
        '  3. gpt-5.1-codex-mini',
        RULE,
        '› ',
        RULE,
        'Press enter to confirm or esc to cancel',
      ]),
    ],
  ]

  for (const [name, sample] of localScreens) {
    it(`returns no interaction prompt for ${name}`, () => {
      expect(detectInteractivePrompt(sample, { preRendered: true })).toBeNull()
      expect(detectInteractiveBlocker(sample, { preRendered: true })).toBeNull()
      for (const caps of [claude, codex]) {
        const analysis = analyzeRenderedScreen(sample, caps)
        expect(analysis.prompt).toBeNull()
        expect(analysis.busy).toBe(false)
        expect(analysis.ready).toBe(false)
        expect(isPromptReady(sample, caps, { preRendered: true })).toBe(false)
      }
    })
  }

  it('keeps an empty boxed composer with @ : mention files footer prompt-ready', () => {
    const idle = screen(['⏺ Done.', ...COMPOSER, '  @ : mention files'])
    expect(detectInteractivePrompt(idle, { preRendered: true })).toBeNull()
    expect(isPromptReady(idle, claude, { preRendered: true })).toBe(true)
  })

  it('keeps an idle unboxed rule composer prompt-ready below distracting scrollback', () => {
    const idle = screen([DISTRACTOR, RULE, '❯ ', RULE, '  ? for shortcuts'])
    expect(detectInteractivePrompt(idle, { preRendered: true })).toBeNull()
    expect(isPromptReady(idle, claude, { preRendered: true })).toBe(true)
    expect(isPromptReady(idle, codex, { preRendered: true })).toBe(true)
  })

  const decisionPrompts: Array<[string, NodeInteractionKind, string]> = [
    [
      'permission confirmation with do-not-ask-again option',
      'permission',
      screen([
        BOX_OPEN,
        '│ Bash command: pnpm test                                    │',
        '│ Do you want to proceed?                                    │',
        '│ ❯ 1. Yes                                                   │',
        "│   2. Yes, and don't ask again                              │",
        '│   3. No                                                    │',
        BOX_CLOSE,
        'Esc to cancel',
      ]),
    ],
    [
      'directory trust confirmation',
      'trust',
      screen([
        'Do you trust the files in this folder?',
        '/Users/dev/workspace',
        '❯ 1. Yes, I trust this folder',
        '  2. No, exit',
        'Enter to confirm · Esc to cancel',
      ]),
    ],
    [
      'login method picker',
      'login',
      screen([
        'Select a login method',
        '❯ 1. Sign in with browser',
        '  2. Enter your API key',
        'Esc to cancel',
      ]),
    ],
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
      'permission confirmation above unboxed rule composer with confirm/cancel footer below',
      'permission',
      screen([
        '⏺ Bash(pnpm test)',
        'Do you want to proceed?',
        '❯ 1. Yes',
        '  2. No',
        RULE,
        '>',
        RULE,
        '  Enter to confirm · Esc to cancel',
      ]),
    ],
    [
      'permission box above boxed composer with Esc to cancel footer below',
      'permission',
      screen([
        BOX_OPEN,
        '│ Bash command: pnpm test                                    │',
        '│ Do you want to proceed?                                    │',
        '│ ❯ 1. Yes                                                   │',
        "│   2. Yes, and don't ask again                              │",
        '│   3. No                                                    │',
        BOX_CLOSE,
        ...COMPOSER,
        '  Esc to cancel',
      ]),
    ],
    [
      'directory trust confirmation above unboxed rule composer with confirm/cancel footer below',
      'trust',
      screen([
        'Do you trust the files in this folder?',
        '/Users/dev/workspace',
        '❯ 1. Yes, I trust this folder',
        '  2. No, exit',
        RULE,
        '>',
        RULE,
        '  Enter to confirm · Esc to cancel',
      ]),
    ],
    [
      'AskUserQuestion with Type something above unboxed rule composer',
      'question',
      screen([
        'Question 1 of 2',
        'Which model should we use for this task?',
        '❯ 1. Sonnet 4.5 (Recommended)',
        '  2. Opus 4.5',
        '  3. Haiku 4.5',
        '  4. Type something.',
        RULE,
        '>',
        RULE,
        '  Enter to select · ↑/↓ to navigate',
      ]),
    ],
  ]

  for (const [name, kind, sample] of decisionPrompts) {
    it(`still detects ${name} as ${kind}`, () => {
      const analysis = analyzeRenderedScreen(sample, claude)
      expect(analysis.prompt?.kind).toBe(kind)
      expect(analysis.ready).toBe(false)
    })
  }
})
