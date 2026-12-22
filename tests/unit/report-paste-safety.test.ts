import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NodeInputWriter, type WriterTarget } from '../../src/kernel/input-writer.ts'
import { analyzeInputScreen } from '../../src/kernel/interaction-prompt.ts'
import { composerHoldsPaste, UNCONFIRMED_SUBMIT } from '../../src/kernel/paste-ownership.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'

const REPORT = Array.from({ length: 40 }, (_, i) => `report line ${i + 1} with detail`).join('\n')
const PASTE = `\u001b[200~${REPORT}\u001b[201~`
const MARKER = `[Pasted Content ${REPORT.length} chars]`

const createTarget = (screen: () => string, draft: () => boolean) => {
  const written: string[] = []
  let output = ''
  const target: WriterTarget = {
    isAlive: () => true,
    write: (data) => {
      written.push(data)
      output += '.'
    },
    getOutputLength: () => output.length,
    getOutputSince: (offset) => output.slice(offset),
    getTail: () => output,
    getScreen: screen,
    hasScreenDraft: draft,
    isBracketedPasteEnabled: () => true,
  }
  return { target, written }
}

const enters = (written: string[]) => written.filter((w) => w === '\r').length

describe('report paste safety: stale-composer dialogs', () => {
  const dialogBelowComposer = (composer: string) =>
    `FAKE READY\n› ${composer}\n  ? for shortcuts\n? Allow tool execution?\n❯ 1. Yes\n  2. No`

  it('detects a cursor menu drawn below a stale composer/footer for Codex and Claude', () => {
    for (const caps of [PUBLIC_CLI_CAPABILITIES.codex, PUBLIC_CLI_CAPABILITIES.claude]) {
      for (const composer of ['', MARKER]) {
        const state = analyzeInputScreen(dialogBelowComposer(composer), caps)
        expect(state.prompt?.label).toBeTruthy()
        expect(state.ready).toBe(false)
      }
      expect(analyzeInputScreen('FAKE READY\n› \n  ? for shortcuts', caps).ready).toBe(true)
    }
  })

  it('never sends Enter into a dialog that appears right after the paste', async () => {
    vi.useFakeTimers()
    try {
      let dialog = false
      const fake = createTarget(
        () => (dialog ? dialogBelowComposer(MARKER) : `› ${MARKER}\n  ? for shortcuts`),
        () => true
      )
      const writer = new NodeInputWriter(fake.target, PUBLIC_CLI_CAPABILITIES.codex ?? null)
      const submitting = writer.submitPromptNow(REPORT, { verifySubmit: 'owned' })
      await vi.advanceTimersByTimeAsync(10)
      expect(fake.written).toEqual([PASTE])
      dialog = true
      await vi.advanceTimersByTimeAsync(3000)
      expect(await submitting).toMatchObject({ pasted: true, blockedBy: expect.any(String) })
      expect(enters(fake.written)).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('report paste safety: owned retry after a swallowed Enter', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const run = async (screen: () => string, opts: { draft?: boolean; humanKey?: boolean } = {}) => {
    const fake = createTarget(screen, () => opts.draft ?? true)
    const writer = new NodeInputWriter(fake.target, PUBLIC_CLI_CAPABILITIES.codex ?? null)
    const submitting = writer.submitPromptNow(REPORT, { verifySubmit: 'owned' })
    await vi.advanceTimersByTimeAsync(10)
    if (opts.humanKey) writer.writeUserInput('h')
    await vi.advanceTimersByTimeAsync(4000)
    await submitting
    return fake.written
  }

  it('retries Enter exactly once while the composer still holds this paste', async () => {
    const written = await run(() => `› ${MARKER}\n  ? for shortcuts`)
    expect(written).toEqual([PASTE, '\r', '\r'])
  })

  it('does not retry on a size-mismatched marker, an empty composer, or a history echo', async () => {
    expect(enters(await run(() => '› [Pasted Content 12 chars]\n  ? for shortcuts'))).toBe(1)
    expect(enters(await run(() => '› \n  ? for shortcuts', { draft: false }))).toBe(1)
    expect(enters(await run(() => `› ${MARKER}\nworking…\n› \n  ? for shortcuts`))).toBe(1)
  })

  it('does not retry without a visible composer draft', async () => {
    expect(enters(await run(() => `› ${MARKER}\n  ? for shortcuts`, { draft: false }))).toBe(1)
  })

  it('keeps buffered human typing separate while a swallowed first Enter is retried', async () => {
    const fake = createTarget(
      () => (enters(fake.written) < 2 ? `› ${MARKER}\n  ? for shortcuts` : '› \n  ? for shortcuts'),
      () => enters(fake.written) < 2
    )
    const writer = new NodeInputWriter(fake.target, PUBLIC_CLI_CAPABILITIES.codex ?? null)
    const submitting = writer.submitPromptNow(REPORT, { verifySubmit: 'owned' })
    await vi.advanceTimersByTimeAsync(10)
    writer.writeUserInput('h')
    await vi.advanceTimersByTimeAsync(5000)
    expect(await submitting).toMatchObject({ blockedBy: null, submitted: true })
    expect(fake.written).toEqual([PASTE, '\r', '\r', 'h'])
  })

  it('reports an unconfirmed delivery if both Enter keys are swallowed', async () => {
    const fake = createTarget(
      () => `› ${MARKER}\n  ? for shortcuts`,
      () => true
    )
    const partial = vi.fn()
    fake.target.onPartialPaste = partial
    const writer = new NodeInputWriter(fake.target, PUBLIC_CLI_CAPABILITIES.codex ?? null)
    const submitting = writer.submitPromptNow(REPORT, { verifySubmit: 'owned' })
    await vi.advanceTimersByTimeAsync(5000)
    expect(await submitting).toMatchObject({ blockedBy: UNCONFIRMED_SUBMIT, pasted: true })
    expect(partial).toHaveBeenCalledTimes(1)
    expect(fake.written).toEqual([PASTE, '\r', '\r'])
  })

  it('does not mistake a size-matched marker with additional text for an owned paste', async () => {
    const written = await run(() => `› ${MARKER}h\n  ? for shortcuts`)
    expect(written).toEqual([PASTE, '\r'])
  })

  it('submits once after a short automatic dialog disappears', async () => {
    let dialog = false
    const fake = createTarget(
      () => {
        if (dialog) return '? Allow tool execution?\n❯ 1. Yes\n  2. No'
        return enters(fake.written) ? '› \n  ? for shortcuts' : `› ${MARKER}\n  ? for shortcuts`
      },
      () => enters(fake.written) === 0
    )
    const writer = new NodeInputWriter(fake.target, PUBLIC_CLI_CAPABILITIES.codex ?? null)
    const submitting = writer.submitPromptNow(REPORT, { verifySubmit: 'owned' })
    await vi.advanceTimersByTimeAsync(10)
    expect(fake.written).toEqual([PASTE])
    dialog = true
    await vi.advanceTimersByTimeAsync(300)
    expect(enters(fake.written)).toBe(0)
    dialog = false
    await vi.advanceTimersByTimeAsync(5000)
    expect(await submitting).toMatchObject({ blockedBy: null, submitted: true })
    expect(fake.written).toEqual([PASTE, '\r'])
  })

  it('matches Claude line-count markers and first-line echoes in the bottom composer only', () => {
    const lines = REPORT.split('\n').length - 1
    expect(composerHoldsPaste(`> [Pasted text #1 +${lines} lines]`, REPORT)).toBe(true)
    expect(composerHoldsPaste('> [Pasted text #1 +3 lines]', REPORT)).toBe(false)
    expect(composerHoldsPaste('› report line 1 with detail', REPORT)).toBe(true)
    expect(composerHoldsPaste('› report line 1 with detail\n› ', REPORT)).toBe(false)
  })
})
