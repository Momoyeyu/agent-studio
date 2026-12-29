import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NodeInputWriter, type WriterTarget } from '../../src/kernel/input-writer.ts'
import { SCREEN_PENDING } from '../../src/kernel/screen-pending.ts'

const advanceUntil = async (predicate: () => boolean, maxMs = 3000, stepMs = 20) => {
  for (let elapsed = 0; elapsed <= maxMs; elapsed += stepMs) {
    if (predicate()) return
    await vi.advanceTimersByTimeAsync(stepMs)
  }
  throw new Error('Timed out waiting for condition')
}

const createFakeWriterTarget = (options: { bracketed?: boolean; screen?: () => string } = {}) => {
  const written: string[] = []
  let output = ''
  let alive = true
  const target: WriterTarget = {
    isAlive: () => alive,
    write: (data) => {
      written.push(data)
    },
    getOutputLength: () => output.length,
    getOutputSince: (offset) => output.slice(offset),
    getTail: () => output.slice(-2048),
    getScreen: options.screen ?? (() => ''),
    isBracketedPasteEnabled: () => options.bracketed ?? true,
  }
  return {
    target,
    written,
    emitOutput(text: string) {
      output += text
    },
    kill() {
      alive = false
    },
  }
}

describe('input-writer: paste→Enter mutex & verifySubmit human-draft guard', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('buffers human typing across paste→Enter, flushes right after CR, and never splices into paste', async () => {
    let busy = false
    const fake = createFakeWriterTarget({
      screen: () => (busy ? '✶ Thinking…\n❯ \n  esc to interrupt' : '❯ '),
    })
    const writer = new NodeInputWriter(fake.target, null)
    const seenOrder: string[] = []

    const submitting = writer.submitPromptNow('implement parser', { verifySubmit: true })
    await vi.advanceTimersByTimeAsync(30)
    expect(fake.written).toEqual(['\u001b[200~implement parser\u001b[201~'])

    writer.writeUserInput('x', () => seenOrder.push('human:x'))
    writer.writeUserInput('y', () => seenOrder.push('human:y'))
    await vi.advanceTimersByTimeAsync(80)
    expect(fake.written).toEqual(['\u001b[200~implement parser\u001b[201~'])

    fake.emitOutput('implement parser')
    await advanceUntil(() => fake.written.includes('\r'))
    busy = true

    // The mutex releases in `finally` immediately after the submit CR, BEFORE the 600ms verifySubmit sleep.
    expect(fake.written).toEqual(['\u001b[200~implement parser\u001b[201~', '\r', 'x', 'y'])
    expect(seenOrder).toEqual(['human:x', 'human:y'])
    await vi.advanceTimersByTimeAsync(1200)
    await submitting
  })

  it('acknowledges explicit paste-ACK markers and waits for the post-ACK guard before CR', async () => {
    let busy = false
    const fake = createFakeWriterTarget({
      screen: () => (busy ? '✶ Thinking…\n❯ \n  esc to interrupt' : '❯ [Pasted text #1 +11 chars]'),
    })
    const writer = new NodeInputWriter(fake.target, null)

    const submitting = writer.submitPromptNow('hello world')
    fake.emitOutput('[Pasted text #1 +11 chars]')
    await vi.advanceTimersByTimeAsync(200)
    expect(fake.written).toEqual(['\u001b[200~hello world\u001b[201~'])
    busy = true
    await vi.advanceTimersByTimeAsync(60)
    expect(fake.written).toEqual(['\u001b[200~hello world\u001b[201~', '\r'])
    await submitting
  })

  it('suppresses verifySubmit retry Enter when the human types just before the 600ms post-Enter cutoff', async () => {
    const fake = createFakeWriterTarget({ screen: () => '❯ hello world' })
    const writer = new NodeInputWriter(fake.target, null)

    const submitting = writer.submitPromptNow('hello world', { verifySubmit: true })
    fake.emitOutput('hello world')
    await advanceUntil(() => fake.written.includes('\r'))

    await vi.advanceTimersByTimeAsync(590)
    writer.writeUserInput('!')
    await vi.advanceTimersByTimeAsync(1100)
    await submitting
    expect(fake.written).toEqual(['\u001b[200~hello world\u001b[201~', '\r', '!'])
  })

  it('retries Enter once after 600ms when the prompt stayed unsubmitted and no human input arrived', async () => {
    const fake = createFakeWriterTarget({ screen: () => '❯ hello world' })
    const writer = new NodeInputWriter(fake.target, null)

    const submitting = writer.submitPromptNow('hello world', { verifySubmit: true })
    fake.emitOutput('hello world')
    await advanceUntil(() => fake.written.includes('\r'))
    expect(fake.written).toEqual(['\u001b[200~hello world\u001b[201~', '\r'])

    await vi.advanceTimersByTimeAsync(590)
    expect(fake.written).toEqual(['\u001b[200~hello world\u001b[201~', '\r'])
    await vi.advanceTimersByTimeAsync(600)
    await submitting

    expect(fake.written).toEqual(['\u001b[200~hello world\u001b[201~', '\r', '\r'])
  })

  it('does not press Enter if a previously unrecognized chooser replaces the composer after paste', async () => {
    let viewport = '❯ '
    const fake = createFakeWriterTarget({ bracketed: false, screen: () => viewport })
    const writer = new NodeInputWriter(fake.target, null)
    const submitting = writer.submitPromptNow('review', { guardBlocker: true })
    await advanceUntil(() => fake.written.length === 1)
    viewport = 'Pick a workspace\n❯ Staging east\n  Production west\nEnter to\nselect'
    await vi.advanceTimersByTimeAsync(500)
    expect(fake.written).toEqual(['review'])
    expect(await submitting).toMatchObject({ pasted: true, blockedBy: '交互确认弹窗' })
    expect(writer.currentBlocker()).toBeNull()
  })

  it('flushes buffered human input when a pre-Enter interactive blocker aborts the submit', async () => {
    let blocked = false
    const fake = createFakeWriterTarget({
      screen: () =>
        blocked
          ? 'Do you trust the files in this folder?\n❯ No, exit\n  Yes, I trust this folder'
          : '❯ ',
    })
    const writer = new NodeInputWriter(fake.target, null)

    const submitting = writer.submitPromptNow('do work', { verifySubmit: true })
    await vi.advanceTimersByTimeAsync(20)
    writer.writeUserInput('human-key')
    blocked = true
    await vi.advanceTimersByTimeAsync(60)

    const result = await submitting
    expect(result.blockedBy).toBeTruthy()
    expect(fake.written).toEqual(['\u001b[200~do work\u001b[201~', 'human-key'])
  })

  it('submits a pasted report while the receiver keeps redrawing (screen always pending)', async () => {
    // Codex-style receivers redraw continuously; reading the screen flushes a fresh chunk each time.
    const fake = createFakeWriterTarget({ screen: () => '› ' })
    const target = { ...fake.target, syncScreen: async () => {}, hasPendingScreen: () => true }
    const writer = new NodeInputWriter(target, null)

    const submitting = writer.submitPromptNow('line 1\nline 2', { guardBlocker: true })
    fake.emitOutput('line 1')
    await advanceUntil(() => fake.written.includes('\r'))
    const result = await submitting
    expect(result.blockedBy).toBeNull()
    expect(fake.written).toEqual(['\u001b[200~line 1\nline 2\u001b[201~', '\r'])
  })

  it('still stops before Enter when a real prompt is visible behind a pending screen', async () => {
    let blocked = false
    const fake = createFakeWriterTarget({
      screen: () =>
        blocked
          ? 'Do you trust the files in this folder?\n❯ No, exit\n  Yes, I trust this folder'
          : '❯ ',
    })
    const target = { ...fake.target, syncScreen: async () => {}, hasPendingScreen: () => true }
    const writer = new NodeInputWriter(target, null)

    const submitting = writer.submitPromptNow('report', { guardBlocker: true })
    await advanceUntil(() => fake.written.length === 1)
    blocked = true
    await vi.advanceTimersByTimeAsync(400)
    const result = await submitting
    expect(result).toMatchObject({ pasted: true })
    expect(result.blockedBy).toBeTruthy()
    expect(fake.written).toEqual(['\u001b[200~report\u001b[201~'])
  })

  it('keeps a pending screen blocked when the parse barrier times out', async () => {
    const fake = createFakeWriterTarget({ screen: () => '› ' })
    const target = { ...fake.target, syncScreen: async () => false, hasPendingScreen: () => true }
    const writer = new NodeInputWriter(target, null)

    const submitting = writer.submitPromptNow('report', { guardBlocker: true })
    await vi.advanceTimersByTimeAsync(200)
    expect(await submitting).toMatchObject({ pasted: false, blockedBy: expect.any(String) })
    expect(fake.written).toEqual([])
  })

  it('returns from waitForPrompt on timeout when only a redraw (pending screen) is blocking', async () => {
    const fake = createFakeWriterTarget({ screen: () => '› ' })
    const target = { ...fake.target, syncScreen: async () => false, hasPendingScreen: () => true }
    const writer = new NodeInputWriter(target, null)

    const waiting = writer.waitForPrompt({ timeoutMs: 500 })
    await vi.advanceTimersByTimeAsync(1000)
    await expect(waiting).resolves.toBeUndefined()
    expect(writer.currentBlocker()).toBe(SCREEN_PENDING)
  })

  it('still throws on waitForPrompt timeout for strictReady waits when only a redraw is blocking', async () => {
    const fake = createFakeWriterTarget({ screen: () => '› ' })
    const target = { ...fake.target, syncScreen: async () => false, hasPendingScreen: () => true }
    const writer = new NodeInputWriter(target, null)

    const waiting = writer.waitForPrompt({ timeoutMs: 500, strictReady: true })
    const assertion = expect(waiting).rejects.toThrow('新会话启动超时')
    await vi.advanceTimersByTimeAsync(1000)
    await assertion
  })

  it('serializes non-bracketed submit over 150ms and flushes human input only after CR', async () => {
    const fake = createFakeWriterTarget({ bracketed: false })
    const writer = new NodeInputWriter(fake.target, null)

    const submitting = writer.submitPromptNow('line1\nline2')
    await vi.advanceTimersByTimeAsync(20)
    writer.writeUserInput('z')
    await vi.advanceTimersByTimeAsync(120)
    expect(fake.written).toEqual(['line1  line2'])
    await vi.advanceTimersByTimeAsync(20)
    await submitting
    expect(fake.written).toEqual(['line1  line2', '\r', 'z'])
  })

  it('keeps interrupt() behind paste→Enter drain and flushes pending human input before Esc', async () => {
    const fake = createFakeWriterTarget()
    const writer = new NodeInputWriter(fake.target, null)

    const submitting = writer.submitPromptNow('long task')
    await vi.advanceTimersByTimeAsync(30)
    writer.writeUserInput('q')
    const interrupting = writer.interrupt()
    await vi.advanceTimersByTimeAsync(80)
    expect(fake.written).toEqual(['\u001b[200~long task\u001b[201~'])

    fake.emitOutput('long task')
    await advanceUntil(() => fake.written.includes('\u001b'))
    await vi.advanceTimersByTimeAsync(300)
    await Promise.all([submitting, interrupting])
    expect(fake.written).toEqual(['\u001b[200~long task\u001b[201~', '\r', 'q', '\u001b'])
  })
})
