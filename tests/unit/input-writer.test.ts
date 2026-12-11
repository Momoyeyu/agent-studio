import { describe, expect, it } from 'vitest'
import { NodeInputWriter, type WriterTarget } from '../../src/kernel/input-writer.ts'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const waitForCondition = async (predicate: () => boolean, timeoutMs = 1500) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(20)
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

describe('input-writer: QA-1 paste→Enter mutex & verifySubmit human-draft guard', () => {
  it('buffers human typing across paste→Enter, flushes right after CR, and never splices into paste', async () => {
    let busy = false
    const fake = createFakeWriterTarget({
      screen: () => (busy ? '✶ Thinking…\n❯ \n  esc to interrupt' : '❯ '),
    })
    const writer = new NodeInputWriter(fake.target, null)
    const seenOrder: string[] = []

    const submitting = writer.submitPromptNow('implement parser', { verifySubmit: true })
    await sleep(30)
    expect(fake.written).toEqual(['\u001b[200~implement parser\u001b[201~'])

    writer.writeUserInput('x', () => seenOrder.push('human:x'))
    writer.writeUserInput('y', () => seenOrder.push('human:y'))
    await sleep(80)
    expect(fake.written).toEqual(['\u001b[200~implement parser\u001b[201~'])

    fake.emitOutput('implement parser')
    await waitForCondition(() => fake.written.includes('\r'), 1500)
    busy = true

    // The mutex releases in `finally` immediately after the submit CR, BEFORE the 600ms verifySubmit sleep.
    expect(fake.written).toEqual(['\u001b[200~implement parser\u001b[201~', '\r', 'x', 'y'])
    expect(seenOrder).toEqual(['human:x', 'human:y'])
    await submitting
  })

  it('suppresses verifySubmit retry Enter when the human types during the post-Enter window', async () => {
    const fake = createFakeWriterTarget({ screen: () => '❯ hello world' })
    const writer = new NodeInputWriter(fake.target, null)

    const submitting = writer.submitPromptNow('hello world', { verifySubmit: true })
    await sleep(30)
    fake.emitOutput('hello world')
    await waitForCondition(() => fake.written.includes('\r'), 1500)

    writer.writeUserInput('!')
    await submitting
    expect(fake.written).toEqual(['\u001b[200~hello world\u001b[201~', '\r', '!'])
  })

  it('retries Enter once when the prompt stayed unsubmitted and no human input arrived', async () => {
    const fake = createFakeWriterTarget({ screen: () => '❯ hello world' })
    const writer = new NodeInputWriter(fake.target, null)

    const submitting = writer.submitPromptNow('hello world', { verifySubmit: true })
    await sleep(30)
    fake.emitOutput('hello world')
    await submitting

    expect(fake.written).toEqual(['\u001b[200~hello world\u001b[201~', '\r', '\r'])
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
    await sleep(30)
    writer.writeUserInput('human-key')
    blocked = true

    const result = await submitting
    expect(result.blockedBy).toBeTruthy()
    expect(fake.written).toEqual(['\u001b[200~do work\u001b[201~', 'human-key'])
  })

  it('serializes non-bracketed submit and flushes human input only after CR', async () => {
    const fake = createFakeWriterTarget({ bracketed: false })
    const writer = new NodeInputWriter(fake.target, null)

    const submitting = writer.submitPromptNow('line1\nline2')
    await sleep(20)
    writer.writeUserInput('z')
    expect(fake.written).toEqual(['line1  line2'])
    await submitting
    expect(fake.written).toEqual(['line1  line2', '\r', 'z'])
  })

  it('keeps interrupt() behind paste→Enter drain and flushes pending human input before Esc', async () => {
    const fake = createFakeWriterTarget()
    const writer = new NodeInputWriter(fake.target, null)

    const submitting = writer.submitPromptNow('long task')
    await sleep(30)
    writer.writeUserInput('q')
    const interrupting = writer.interrupt()
    await sleep(80)
    expect(fake.written).toEqual(['\u001b[200~long task\u001b[201~'])

    fake.emitOutput('long task')
    await Promise.all([submitting, interrupting])
    expect(fake.written).toEqual(['\u001b[200~long task\u001b[201~', '\r', 'q', '\u001b'])
  })
})
