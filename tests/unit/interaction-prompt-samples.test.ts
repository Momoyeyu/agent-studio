import { describe, expect, it } from 'vitest'
import {
  analyzeRenderedScreen,
  detectInteractivePrompt,
  isPromptReady,
} from '../../src/kernel/input-writer.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'
import type { NodeInteractionKind, PresetCapabilities } from '../../src/shared/types.ts'

const CLAUDE = PUBLIC_CLI_CAPABILITIES.claude
const screen = (lines: string[]) => lines.join('\r\n')

const BOX_OPEN = '╭────────────────────────────────────────────────────╮'
const BOX_CLOSE = '╰────────────────────────────────────────────────────╯'
const CUSTOM_STATUS = [
  '  agent-studio (main) · claude-sonnet-4-5',
  '  Context left until auto-compact: 20%',
]
const BYPASS_FOOTER = ['  ⏵⏵ bypass permissions on (shift+tab to cycle)']
const boxed = (above: string[], composer = '> ', footer = ['  ? for shortcuts']) =>
  screen([...above, BOX_OPEN, composer, BOX_CLOSE, ...footer])
const placeholderBox = (above: string[]) => boxed(above, '> Try "continue"', CUSTOM_STATUS)

interface NegativeSample {
  id: string
  screen: string
  expectBusy?: boolean
  // Flip it.fails -> it (and drop this field) once the kernel scanner guards this boundary.
  knownFalsePositive?: { kind: NodeInteractionKind; reason: string }
}

interface PositiveSample {
  id: string
  kind: NodeInteractionKind
  screen: string
  capabilities?: PresetCapabilities
  knownMiss?: string
}

const NEGATIVE_SAMPLES: NegativeSample[] = [
  {
    id: 'N1a idle boxed > + ? for shortcuts above markdown numbered list',
    screen: boxed([
      '⏺ 可以通过以下两种方式修复：',
      '  1. 方案 A：直接在配置里关闭检查',
      '  2. 方案 B：拆分模块后重新运行测试',
    ]),
  },
  {
    id: 'N1b idle boxed > + ? for shortcuts above plain questions',
    screen: boxed(['⏺ 测试已经全部通过。需要我继续吗？', '? Continue?']),
  },
  {
    id: 'N1c idle boxed > + ? for shortcuts above prose ending (y/n)',
    screen: boxed(['⏺ 是否继续生成剩余的单测文件？(y/n)']),
  },
  {
    id: 'N1d idle boxed > + bypass footer above AskUserQuestion tool history',
    screen: boxed(
      [
        '⏺ AskUserQuestion(questions: [{ question: "Which database?" }])',
        '  ⎿  User answered: "SQLite"',
        '⏺ 已按 SQLite 方案更新连接配置。',
      ],
      '> ',
      BYPASS_FOOTER
    ),
  },
  {
    id: 'N1e idle boxed > + bypass footer above prose quoting Enter to select / Esc to cancel',
    screen: boxed(
      ['⏺ 如果遇到交互菜单，使用 Enter to select 确认，或按 Esc to cancel 退出。'],
      '> ',
      BYPASS_FOOTER
    ),
  },
  {
    id: 'N2a short viewport: custom statusline below ? for shortcuts above list + (y/n)',
    screen: boxed(
      ['  1. 方案 A：保留现有接口', '  2. 方案 B：新增适配层', '需要我继续吗？(y/n)'],
      '> ',
      ['  ? for shortcuts', '  agent-studio (main) · claude-sonnet-4-5']
    ),
  },
  {
    id: 'N2b short viewport: ? for shortcuts scrolled off, truncated bypass footer only',
    screen: boxed(['⏺ 是否继续执行迁移？(y/n)'], '> ', ['  ⏵⏵ bypass permissions on']),
  },
  {
    id: 'N2c multi-line statusline below side-bar composer above AskUserQuestion + (y/n)',
    screen: boxed(
      ['⏺ 上一步调用了 AskUserQuestion，你选择了方案 1。是否继续？(y/n)'],
      '│ >                                                  │',
      CUSTOM_STATUS
    ),
  },
  {
    id: 'N3a busy spinner + esc to interrupt with option list and (y/n) in streamed output',
    expectBusy: true,
    screen: boxed(
      [
        '✶ Running tests… (12s · ↓ 420 tokens)',
        '  1. PASS src/auth.test.ts',
        '  2. PASS src/api.test.ts',
        '  Overwrite snapshot? (y/n)',
      ],
      '> ',
      ['  esc to interrupt']
    ),
  },
  {
    id: 'N3b busy long output where spinner scrolled up but esc to interrupt remains in footer',
    expectBusy: true,
    screen: boxed(
      [
        '✶ Running… (15s)',
        ...Array.from({ length: 13 }, (_, i) => `  [build] chunk ${i + 1} compiled`),
        '  Continue with production build? (y/n)',
      ],
      '> ',
      ['  esc to interrupt']
    ),
  },
  {
    id: 'N3c busy long output pushing spinner and esc to interrupt above 12-line busy window',
    knownFalsePositive: { kind: 'permission', reason: '12-line busy window misses older spinner' },
    screen: screen([
      '✶ Running… (15s · esc to interrupt)',
      ...Array.from({ length: 16 }, (_, i) => `  [build] chunk ${i + 1} compiled`),
      '  Overwrite snapshot? (y/n)',
    ]),
  },
  {
    id: 'N4a idle POSIX $ shell prompt below completed script output',
    screen: screen([
      '$ ./scripts/setup-demo.sh',
      'Choose target environment:',
      '  1. staging',
      '  2. production',
      'Press Enter to confirm (y/n)',
      'Aborted.',
      'user@host ~/project $ ',
    ]),
  },
  {
    id: 'N4b idle zsh % shell prompt below completed script output',
    screen: screen([
      '% ./scripts/setup-demo.sh',
      '  1. staging',
      '  2. production',
      'Press Enter to confirm (y/n)',
      'user@host project % ',
    ]),
  },
  {
    id: 'N4c idle bare ❯ shell prompt below completed script output',
    screen: screen([
      '  1. staging',
      '  2. production',
      'Press Enter to confirm (y/n)',
      'Aborted.',
      '❯ ',
    ]),
  },
  {
    id: 'N4d idle path-prefixed ❯ shell prompt below completed script output',
    knownFalsePositive: { kind: 'question', reason: 'path-prefixed ❯ is not a scan boundary' },
    screen: screen([
      'Choose target environment:',
      '  1. staging',
      '  2. production',
      'Press Enter to confirm (y/n)',
      'Aborted.',
      '~/project on main ❯ ',
    ]),
  },
  {
    id: 'N4e idle oh-my-zsh ➜ git prompt below completed script output',
    knownFalsePositive: { kind: 'question', reason: 'oh-my-zsh ➜ prompt is not a scan boundary' },
    screen: screen(['Press Enter to confirm (y/n)', 'Aborted.', '➜  ~/project git:(main) ✗']),
  },
  {
    id: 'N5a Esc-dismissed permission menu above empty boxed composer with ? for shortcuts',
    screen: boxed([
      '⏺ Bash(pnpm test)',
      'Do you want to proceed?',
      '  ❯ 1. Yes',
      "    2. Yes, and don't ask again",
      '    3. No',
      'Esc to cancel',
      '⎿ Interrupted · What should Claude do instead?',
    ]),
  },
  {
    id: 'N5b Esc-dismissed AskUserQuestion above empty boxed composer with custom statusline',
    screen: boxed(
      [
        'Question 1 of 2',
        'Which schema should we use?',
        '❯ 1. Existing schema',
        '  2. New schema',
        '  Type something.',
        'Enter to select · ↑/↓ to navigate',
        '⎿ Interrupted · What should Claude do instead?',
      ],
      '> ',
      CUSTOM_STATUS
    ),
  },
  {
    id: 'N5c composer with ghost placeholder + multi-line statusline below (y/n) answer',
    knownFalsePositive: { kind: 'question', reason: 'placeholder composer at depth 3 + box cue' },
    screen: placeholderBox(['⏺ 是否继续生成剩余的单测文件？(y/n)']),
  },
  {
    id: 'N5d composer with ghost placeholder + multi-line statusline below AskUserQuestion history',
    knownFalsePositive: { kind: 'question', reason: 'scan passes placeholder box to tool log' },
    screen: placeholderBox(['⏺ AskUserQuestion(questions: [...])', '  ⎿ User answered: SQLite']),
  },
  {
    id: 'N5e composer with ghost placeholder + multi-line statusline below Enter to select quote',
    knownFalsePositive: { kind: 'question', reason: 'scan passes placeholder box to prose cues' },
    screen: placeholderBox(['⏺ 提示框可按 Enter to select 或 Esc to cancel。']),
  },
  {
    id: 'N5f Esc-dismissed permission menu (footer scrolled off) above placeholder composer + statusline',
    knownFalsePositive: { kind: 'permission', reason: 'dismissed menu above placeholder box' },
    screen: placeholderBox([
      ...Array.from({ length: 8 }, (_, i) => `  earlier output ${i}`),
      '⏺ Bash(pnpm test)',
      'Do you want to proceed?',
      '  ❯ 1. Yes',
      '    2. No',
      '⎿ Interrupted · What should Claude do instead?',
    ]),
  },
  {
    id: 'N5g Esc-dismissed AskUserQuestion (footer scrolled off) above placeholder composer + statusline',
    knownFalsePositive: { kind: 'question', reason: 'dismissed picker above placeholder box' },
    screen: placeholderBox([
      ...Array.from({ length: 8 }, (_, i) => `  earlier output ${i}`),
      'Question 1 of 2',
      'Which schema should we use?',
      '❯ 1. Existing schema',
      '  2. New schema',
      '⎿ Interrupted · What should Claude do instead?',
    ]),
  },
]

const POSITIVE_SAMPLES: PositiveSample[] = [
  {
    id: 'P1 Claude Code permission box',
    kind: 'permission',
    screen: screen([
      '╭────────────────────────────────────────────────────╮',
      '│ Bash command: pnpm test                            │',
      '│ Do you want to proceed?                            │',
      '│ ❯ 1. Yes                                           │',
      "│   2. Yes, and don't ask again for pnpm commands    │",
      '│   3. No                                            │',
      '╰────────────────────────────────────────────────────╯',
      'Esc to cancel',
    ]),
  },
  {
    id: 'P2 Claude Code trust folder dialog',
    kind: 'trust',
    screen: screen([
      'Do you trust the files in this folder?',
      '',
      '/Users/dev/workspace',
      '',
      '❯ 1. Yes, I trust this folder',
      '  2. No, exit',
      '',
      'Enter to confirm · Esc to cancel',
    ]),
  },
  {
    id: 'P3 Claude Code AskUserQuestion selector',
    kind: 'question',
    screen: screen([
      'Question 1 of 2',
      'Which state library should we adopt?',
      '❯ 1. Zustand (Recommended)',
      '  2. Redux Toolkit',
      '  3. Jotai',
      '  4. Type something.',
      'Enter to select · ↑/↓ to navigate',
    ]),
  },
  {
    id: 'P4 Codex / generic CLI [y/n] permission prompt',
    kind: 'permission',
    screen: screen(['Allow command execution? [y/n]']),
  },
  {
    id: 'P5 boxed unnumbered Yes/No permission selector without Esc footer',
    kind: 'permission',
    screen: screen([
      'Allow command execution of "git status"?',
      '╭────────────────────────────────────────╮',
      '│ ❯ Yes, allow once                      │',
      '│   Yes, allow always                    │',
      '│   No                                   │',
      '╰────────────────────────────────────────╯',
    ]),
  },
  {
    id: 'P6 Codex permission prompt above persistent model/context status bar',
    kind: 'permission',
    capabilities: PUBLIC_CLI_CAPABILITIES.codex,
    knownMiss: 'bottom IDLE_HINT_RE bar stops scan (9033e0a) or marks composer ready (8dbe623)',
    screen: screen([
      '● Would you like to run the following command?',
      '└ bash -lc "pnpm test"',
      '',
      '❯ 1. Yes, proceed',
      '  2. No, and tell Codex what to do differently',
      'Press enter to confirm or esc to cancel',
      '  gpt-5.3-codex · 92% context left',
    ]),
  },
  {
    id: 'P7 Claude trust folder dialog above persistent ? for shortcuts bar',
    kind: 'trust',
    knownMiss: 'bottom IDLE_HINT_RE bar stops scan (9033e0a) or marks composer ready (8dbe623)',
    screen: screen([
      'Do you trust the files in this folder?',
      '/Users/dev/workspace',
      '❯ 1. Yes, I trust this folder',
      '  2. No, exit',
      'Enter to confirm · Esc to cancel',
      '  ? for shortcuts',
    ]),
  },
  {
    id: 'P8 Claude permission box above Esc to cancel and ? for shortcuts bars',
    kind: 'permission',
    knownMiss: 'bottom IDLE_HINT_RE bar stops scan (9033e0a) or marks composer ready (8dbe623)',
    screen: screen([
      BOX_OPEN,
      '│ Bash command: pnpm test                            │',
      '│ Do you want to proceed?                            │',
      '│ ❯ 1. Yes                                           │',
      '│   2. No                                            │',
      BOX_CLOSE,
      '  Esc to cancel',
      '  ? for shortcuts',
    ]),
  },
  {
    id: 'P9 shell script blocks on (y/n) after Running... and 14 lines of output',
    kind: 'permission',
    screen: screen([
      '$ ./scripts/migrate.sh',
      'Running migrations...',
      ...Array.from({ length: 14 }, (_, i) => `Applied migration ${i + 1}`),
      'Do you want to continue? (y/n)',
    ]),
  },
]

const matchSummary = (sample: string) => {
  const match = detectInteractivePrompt(sample, { preRendered: true })
  return match ? `${match.kind}: ${match.excerpt.split('\n')[0]}` : 'null'
}

describe('interaction prompt false-positive sample matrix', () => {
  for (const sample of NEGATIVE_SAMPLES) {
    const register = sample.knownFalsePositive ? it.fails : it
    const suffix = sample.knownFalsePositive ? ` [known FP: ${sample.knownFalsePositive.kind}]` : ''
    register(`negative ${sample.id}${suffix}`, () => {
      const analysis = analyzeRenderedScreen(sample.screen, CLAUDE)
      expect(matchSummary(sample.screen), sample.id).toBe('null')
      expect(analysis.prompt).toBeNull()
      if (sample.expectBusy !== undefined) expect(analysis.busy).toBe(sample.expectBusy)
    })
  }

  for (const sample of POSITIVE_SAMPLES) {
    const register = sample.knownMiss ? it.fails : it
    register(`positive ${sample.id}`, () => {
      const analysis = analyzeRenderedScreen(sample.screen, sample.capabilities ?? CLAUDE)
      expect(analysis.prompt?.kind, sample.id).toBe(sample.kind)
      expect(analysis.prompt?.excerpt.length).toBeGreaterThan(0)
      expect(analysis.busy).toBe(false)
      expect(analysis.ready).toBe(false)
    })
  }

  it('keeps rule-framed Claude ❯ composer and POSIX $ shell ready for input', () => {
    const ruleComposer = screen(['────────────', '❯ ', '────────────', '  ? for shortcuts'])
    expect(isPromptReady(ruleComposer, CLAUDE, { preRendered: true })).toBe(true)
    const posixShell = NEGATIVE_SAMPLES.find((s) => s.id.startsWith('N4a'))!.screen
    expect(isPromptReady(posixShell, null, { preRendered: true })).toBe(true)
  })
})
