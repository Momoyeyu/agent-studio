import { Terminal } from '@xterm/headless'
import { afterEach, describe, expect, it } from 'vitest'
import { stripAnsi } from '../../src/kernel/ansi.ts'
import { probeComposerDraft } from '../../src/kernel/composer-draft-probe.ts'
import { extractHeadlessViewportText } from '../../src/kernel/headless-text.ts'
import { analyzeRenderedScreen } from '../../src/kernel/interaction-prompt.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'

const COLS = 56

const pad = (content: string): string =>
  content + ' '.repeat(Math.max(0, COLS - 2 - stripAnsi(content).length))

const boxedComposer = (lines: string[], options: { above?: string[]; footer?: string } = {}) => {
  const rule = '─'.repeat(COLS - 2)
  const rows = [
    '⏺ Done reviewing the lifecycle patch.',
    ...(options.above ?? []),
    `╭${rule}╮`,
    ...lines.map((line) => `│${line}│`),
    `╰${rule}╯`,
    options.footer ?? '  ? for shortcuts',
  ]
  return `${rows.join('\r\n')}\r\n`
}

describe('probeComposerDraft', () => {
  const terminals: Terminal[] = []

  const render = async (ansi: string) => {
    const term = new Terminal({ cols: COLS, rows: 20, allowProposedApi: true })
    terminals.push(term)
    await new Promise<void>((resolve) => term.write(ansi, resolve))
    return term
  }

  afterEach(() => {
    for (const term of terminals.splice(0)) term.dispose()
  })

  it('allows sleep for an empty boxed composer with idle footer', async () => {
    const term = await render(boxedComposer([pad(' ❯ ')]))
    expect(probeComposerDraft(term)).toEqual({ hasDraft: false })
    expect(analyzeRenderedScreen(extractHeadlessViewportText(term), null).ready).toBe(true)
  })

  it.each([
    ['SGR dim', '\x1b[2mTry "refactor the composer"\x1b[22m'],
    ['bright-black 16-color', '\x1b[90mTry "refactor the composer"\x1b[39m'],
    ['256-color dark gray', '\x1b[38;5;240mTry "refactor the composer"\x1b[39m'],
    ['RGB dark gray', '\x1b[38;2;108;110;112mTry "refactor the composer"\x1b[39m'],
  ])('ignores %s placeholder text so idle sessions can still sleep', async (_label, styled) => {
    const term = await render(boxedComposer([pad(` ❯ ${styled}`)]))
    expect(probeComposerDraft(term)).toEqual({ hasDraft: false })
  })

  it('detects plain default-foreground unsubmitted text', async () => {
    const term = await render(boxedComposer([pad(' ❯ fix the flaky reconnect test')]))
    expect(probeComposerDraft(term)).toEqual({ hasDraft: true, reason: 'text' })
  })

  it('ignores canonical-mode ECHOCTL caret echoes from standalone Esc and control keys', async () => {
    const cooked = await render(
      `\r\nADV_READY[recent-key] 11111111-2222-3333-4444-555555555555\r\n❯ ${'^['.repeat(18)}`
    )
    expect(probeComposerDraft(cooked)).toEqual({ hasDraft: false })
    expect(
      analyzeRenderedScreen(
        extractHeadlessViewportText(cooked),
        PUBLIC_CLI_CAPABILITIES.claude ?? null
      ).ready
    ).toBe(true)

    const mixedControls = await render(boxedComposer([pad(' ❯ ^C^[^?')]))
    expect(probeComposerDraft(mixedControls)).toEqual({ hasDraft: false })
  })

  it('ignores caret echoes split across a wrapped composer line', async () => {
    const term = await render(`\r\nADV_READY[narrow]\r\n❯  ${'^['.repeat(30)}`)
    expect(probeComposerDraft(term)).toEqual({ hasDraft: false })
  })

  it.each([
    ['regex anchor after caret', '^[a-z]+$'],
    ['typed draft before Esc echo', 'hello^['],
  ])('still detects real text mixed with caret pairs (%s)', async (_label, draft) => {
    const term = await render(`\r\nADV_READY[recent-key]\r\n❯ ${draft}`)
    expect(probeComposerDraft(term)).toEqual({ hasDraft: true, reason: 'text' })
  })

  it('detects light foreground text even when it is not dimmed', async () => {
    const term = await render(boxedComposer([pad(' ❯ \x1b[38;2;210;210;210mplease wait\x1b[39m')]))
    expect(probeComposerDraft(term)).toEqual({ hasDraft: true, reason: 'text' })
  })

  it('detects colored @file mentions followed by instructions as real text', async () => {
    const term = await render(
      boxedComposer([pad(' ❯ \x1b[38;5;33m@db.ts\x1b[39m check migrations')])
    )
    expect(probeComposerDraft(term)).toEqual({ hasDraft: true, reason: 'text' })
  })

  it.each([
    ['inverse video', '\x1b[7m[Image #1]\x1b[27m'],
    ['explicit background color', '\x1b[48;5;236m[Image #1]\x1b[49m'],
  ])('detects attachment chips rendered with %s', async (_label, chip) => {
    const term = await render(boxedComposer([pad(` ❯ ${chip} `)]))
    expect(probeComposerDraft(term)).toEqual({ hasDraft: true, reason: 'chip' })
  })

  it('ignores inverse-video blank software cursors while still flagging non-blank inverse chips', async () => {
    const cursor = await render(boxedComposer([pad(' ❯ \x1b[7m \x1b[27m')]))
    expect(probeComposerDraft(cursor)).toEqual({ hasDraft: false })

    const chip = await render(boxedComposer([pad(' ❯ \x1b[7m[Image #1]\x1b[27m ')]))
    expect(probeComposerDraft(chip)).toEqual({ hasDraft: true, reason: 'chip' })
  })

  it('detects slash-command and @-mention autocomplete drafts', async () => {
    const slash = await render(
      boxedComposer([pad(' ❯ /comp')], {
        above: ['  /compact  Compact conversation', '  /config   Open settings'],
      })
    )
    expect(probeComposerDraft(slash)).toEqual({ hasDraft: true, reason: 'autocomplete' })
    expect(analyzeRenderedScreen(extractHeadlessViewportText(slash), null).ready).toBe(false)

    const mention = await render(boxedComposer([pad(' ❯ @auto-sl')]))
    expect(probeComposerDraft(mention)).toEqual({ hasDraft: true, reason: 'autocomplete' })
  })

  it('detects queued-message hints above the composer', async () => {
    const term = await render(
      boxedComposer([pad(' ❯ ')], {
        above: ['  1 message queued (press ctrl-x to edit)'],
      })
    )
    expect(probeComposerDraft(term)).toEqual({ hasDraft: true, reason: 'queued' })
  })

  it('ignores prose mentioning queued work above an empty composer', async () => {
    const term = await render(boxedComposer([pad(' ❯ ')], { above: ['⏺ The job is queued.'] }))
    expect(probeComposerDraft(term)).toEqual({ hasDraft: false })
  })

  it('separates unboxed input from status rows and familiar placeholders for urgent delivery', async () => {
    const empty = await render('⠙ Working…\r\n> \r\n  ctrl+p commands')
    expect(probeComposerDraft(empty, { composerOnly: true }).hasDraft).toBe(false)
    const idle = await render('> Ask anything\r\n  ctrl+p commands')
    expect(probeComposerDraft(idle, { composerOnly: true }).hasDraft).toBe(false)
    const visibleDraft = await render('⠙ Working…\r\n> this is my draft\r\n  ctrl+p commands')
    expect(probeComposerDraft(visibleDraft, { composerOnly: true }).hasDraft).toBe(true)
  })

  it('ignores the right box border on multi-line composers and detects CJK/emoji input', async () => {
    const borderOnly = await render(boxedComposer([pad(' ❯ '), pad('   ')]))
    expect(probeComposerDraft(borderOnly)).toEqual({ hasDraft: false })

    const multiline = await render(
      boxedComposer([pad(' ❯ 第一行草稿 🚀'), pad('   第二行继续输入')])
    )
    expect(probeComposerDraft(multiline)).toEqual({ hasDraft: true, reason: 'text' })
  })

  it('ignores box borders that sit left of the right edge after a terminal resize', async () => {
    const term = await render(boxedComposer([pad(' ❯ \x1b[2mTry "resize me"\x1b[22m')]))
    term.resize(96, 20)
    expect(probeComposerDraft(term)).toEqual({ hasDraft: false })
  })

  it('distinguishes an inset Kimi border from a pipe typed in the composer', async () => {
    const empty = await render(boxedComposer([pad(' > ').slice(0, -1)]))
    const typed = await render(boxedComposer([pad(' > │').slice(0, -1)]))
    expect(probeComposerDraft(empty, { composerOnly: true }).hasDraft).toBe(false)
    expect(probeComposerDraft(typed, { composerOnly: true }).hasDraft).toBe(true)
  })

  it('supports rule-delimited composers without box drawing characters', async () => {
    const term = await render(
      `⏺ Ready.\r\n${'─'.repeat(COLS)}\r\n❯ summarize the diff\r\n${'─'.repeat(COLS)}\r\n`
    )
    expect(probeComposerDraft(term)).toEqual({ hasDraft: true, reason: 'text' })
  })

  it('ignores the queued-messages placeholder under the block cursor', async () => {
    // Claude draws its queued-messages hint dim with the block cursor (inverse) on the first
    // letter; the inverse cell must not turn the CLI's own placeholder into an attachment chip.
    const rule = '─'.repeat(COLS)
    const hint = '❯ \x1b[7mP\x1b[27m\x1b[2mress up to edit queued messages\x1b[22m'
    const term = await render(`✽ Galloping… (11s)\r\n${rule}\r\n${hint}\r\n${rule}\r\n`)
    expect(probeComposerDraft(term, { composerOnly: true })).toEqual({ hasDraft: false })
    expect(probeComposerDraft(term)).toEqual({ hasDraft: false })

    const typed = await render(
      `✽ Galloping… (11s)\r\n${rule}\r\n❯ real draft\x1b[7m \x1b[27m\r\n${rule}\r\n`
    )
    expect(probeComposerDraft(typed, { composerOnly: true })).toEqual({
      hasDraft: true,
      reason: 'text',
    })
  })

  describe('prompt-relative dimming', () => {
    const unfocusedKimi = (lines: string[]) => {
      const rule = '─'.repeat(COLS - 2)
      const frame = (text: string) => `\x1b[2m\x1b[38;2;90;90;90m${text}\x1b[39m\x1b[22m`
      return `${[
        '  Worked for 1s · done 12:55 AM',
        frame(`╭${rule}╮`),
        ...lines.map((line) => `\x1b[2m│${line}│\x1b[22m`),
        frame(`╰${rule}╯`),
        '  Never Ask  model  /proj  main',
        '  context: 18% (21.3k/125k)',
      ].join('\r\n')}\r\n`
    }

    it('allows sleep for an empty unfocused composer dimmed as a whole', async () => {
      const term = await render(unfocusedKimi([pad(' > ')]))
      expect(probeComposerDraft(term)).toEqual({ hasDraft: false })
    })

    it('detects default-foreground draft text dimmed together with the unfocused prompt', async () => {
      const term = await render(unfocusedKimi([pad(' > unsubmitted via studio keys ')]))
      expect(probeComposerDraft(term)).toEqual({ hasDraft: true, reason: 'text' })
    })

    it('detects continuation lines without a prompt in an unfocused dimmed composer', async () => {
      const term = await render(unfocusedKimi([pad(' > '), pad('   second line ')]))
      expect(probeComposerDraft(term)).toEqual({ hasDraft: true, reason: 'text' })
    })

    it('still ignores selective dim placeholders when the prompt itself stays undimmed', async () => {
      const rule = `\x1b[38;2;136;136;136m${'─'.repeat(COLS)}\x1b[39m`
      const prompt = `\x1b[38;2;153;153;153m❯\x1b[39m \x1b[2mTry "summarize the repo"\x1b[22m`
      const footer = '\x1b[38;2;255;128;0m⏵⏵ bypass permissions on (shift+tab to cycle)\x1b[39m'
      const term = await render(`⏺ Ready.\r\n${rule}\r\n${prompt}\r\n${rule}\r\n${footer}\r\n`)
      expect(probeComposerDraft(term)).toEqual({ hasDraft: false })
    })
  })
})
