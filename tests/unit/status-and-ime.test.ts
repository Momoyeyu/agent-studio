import { afterEach, describe, expect, it, vi } from 'vitest'
import { isAgentBusyScreen, isPromptReady } from '../../src/kernel/input-writer.ts'
import { attachTerminalImeContext } from '../../src/renderer/src/components/ime-context.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'

describe('status detection: isAgentBusyScreen & isPromptReady', () => {
  it('treats Claude Code busy screen as running even while prompt glyph remains visible', () => {
    const busyScreen = [
      '✶ Thinking… (12s · ↓ 450 tokens)',
      '────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────',
      '  ⏵⏵ accept edits on · esc to interrupt',
    ].join('\n')

    expect(isAgentBusyScreen(busyScreen, { preRendered: true })).toBe(true)
    expect(isPromptReady(busyScreen, PUBLIC_CLI_CAPABILITIES.claude, { preRendered: true })).toBe(
      false
    )
  })

  it('treats Claude Code completed summary with placeholder prompt as idle', () => {
    const idleScreen = [
      'All tests pass.',
      '✻ Worked for 1m 6s',
      '────────────────────────────────────────',
      '❯ Try "refactor auth.ts"',
      '────────────────────────────────────────',
      '  ⏵⏵ accept edits on · ? for shortcuts',
    ].join('\n')

    expect(isAgentBusyScreen(idleScreen, { preRendered: true })).toBe(false)
    expect(isPromptReady(idleScreen, PUBLIC_CLI_CAPABILITIES.claude, { preRendered: true })).toBe(
      true
    )
  })

  it('does not false-trigger busy when assistant prose mentions "esc to interrupt" in quotes', () => {
    const proseIdleScreen = [
      'Claude shows "esc to interrupt" in the footer while running.',
      'We handle `esc to interrupt` carefully.',
      '────────────────────────────────────────',
      '❯\u00a0',
      '────────────────────────────────────────',
    ].join('\n')

    expect(isAgentBusyScreen(proseIdleScreen, { preRendered: true })).toBe(false)
    expect(
      isPromptReady(proseIdleScreen, PUBLIC_CLI_CAPABILITIES.claude, { preRendered: true })
    ).toBe(true)
  })

  it('distinguishes Codex busy vs idle screens even though ? for shortcuts stays visible', () => {
    const busyCodex = ['• Working (6s • esc to interrupt)', '', '› ', '  ? for shortcuts'].join(
      '\n'
    )
    expect(isAgentBusyScreen(busyCodex, { preRendered: true })).toBe(true)
    expect(isPromptReady(busyCodex, PUBLIC_CLI_CAPABILITIES.codex, { preRendered: true })).toBe(
      false
    )

    const idleCodex = [
      'Done updating files.',
      '',
      '› Implement next step',
      '  ? for shortcuts',
    ].join('\n')
    expect(isAgentBusyScreen(idleCodex, { preRendered: true })).toBe(false)
    expect(isPromptReady(idleCodex, PUBLIC_CLI_CAPABILITIES.codex, { preRendered: true })).toBe(
      true
    )
  })

  it('handles AGY, Kimi, Gemini, Qwen, and OpenCode busy and idle screens', () => {
    const agyBusy = ['⠋ Running tool… (esc to cancel)', '> ', '────────────────────'].join('\n')
    const agyIdle = ['Completed.', '> Ask anything...', '────────────────────'].join('\n')
    expect(isAgentBusyScreen(agyBusy, { preRendered: true })).toBe(true)
    expect(isPromptReady(agyBusy, PUBLIC_CLI_CAPABILITIES.agy, { preRendered: true })).toBe(false)
    expect(isAgentBusyScreen(agyIdle, { preRendered: true })).toBe(false)
    expect(isPromptReady(agyIdle, PUBLIC_CLI_CAPABILITIES.agy, { preRendered: true })).toBe(true)

    const kimiBusy = ['⠙ Thinking...', 'Press Ctrl+C to interrupt', '│ > │'].join('\n')
    const kimiIdle = ['Done.', '│ > Type a message │'].join('\n')
    expect(isAgentBusyScreen(kimiBusy, { preRendered: true })).toBe(true)
    expect(isPromptReady(kimiBusy, PUBLIC_CLI_CAPABILITIES.kimi, { preRendered: true })).toBe(false)
    expect(isAgentBusyScreen(kimiIdle, { preRendered: true })).toBe(false)
    expect(isPromptReady(kimiIdle, PUBLIC_CLI_CAPABILITIES.kimi, { preRendered: true })).toBe(true)

    const geminiBusy = ['⠹ Thinking... (esc to cancel, 5s)', '│ > Type your message │'].join('\n')
    const geminiIdle = ['Answer ready.', '│ > Type your message │'].join('\n')
    expect(isPromptReady(geminiBusy, PUBLIC_CLI_CAPABILITIES.gemini, { preRendered: true })).toBe(
      false
    )
    expect(isPromptReady(geminiIdle, PUBLIC_CLI_CAPABILITIES.gemini, { preRendered: true })).toBe(
      true
    )
    expect(isPromptReady(geminiIdle, PUBLIC_CLI_CAPABILITIES.qwen, { preRendered: true })).toBe(
      true
    )

    const openCodeBusy = ['Generating...', 'esc interrupt · tab agents'].join('\n')
    const openCodeIdle = ['Done.', 'Ask anything'].join('\n')
    expect(
      isPromptReady(openCodeBusy, PUBLIC_CLI_CAPABILITIES.opencode, { preRendered: true })
    ).toBe(false)
    expect(
      isPromptReady(openCodeIdle, PUBLIC_CLI_CAPABILITIES.opencode, { preRendered: true })
    ).toBe(true)
  })

  it('rejects trust/login dialogs and recognizes generic POSIX shell prompts cleanly', () => {
    const trustDialog = ['Do you trust the files in this folder?', '❯ 1. Yes, proceed'].join('\n')
    expect(isPromptReady(trustDialog, PUBLIC_CLI_CAPABILITIES.claude, { preRendered: true })).toBe(
      false
    )

    expect(isPromptReady('user@build-host ~/repo % ', null, { preRendered: true })).toBe(true)
    expect(isPromptReady('bash-3.2$ ', null, { preRendered: true })).toBe(true)
    expect(isPromptReady('Building bundle: 50%', null, { preRendered: true })).toBe(false)
  })
})

describe('IME helper textarea synchronization timing', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const createTextareaStub = () => {
    const target = new EventTarget()
    const textarea = Object.assign(target, {
      value: '',
      selectionStart: 0,
      selectionEnd: 0,
      ownerDocument: { dispatchEvent: () => true },
      setSelectionRange(start: number, end: number) {
        textarea.selectionStart = start
        textarea.selectionEnd = end
      },
    })
    return textarea
  }

  it('mirrors full trailing version context synchronously before an immediate IME punctuation key', () => {
    vi.useFakeTimers()
    const textarea = createTextareaStub()
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    vi.stubGlobal('document', { activeElement: textarea })

    const handle = attachTerminalImeContext({ textarea } as unknown as Parameters<
      typeof attachTerminalImeContext
    >[0])
    try {
      for (const ch of ['\u001b[48;;48u', '\u001b[46;;46u', '\u001b[52;;52u']) {
        handle.onTerminalData(ch)
      }
      expect(textarea.value).toBe(' 0.4')
      expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([4, 4])

      handle.onTerminalData('\x7f')
      handle.onTerminalData('2')
      expect(textarea.value).toBe(' 0.2')
      expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([4, 4])

      // Whitespace clears surrounding context.
      handle.onTerminalData(' ')
      expect(textarea.value).toBe('')
      expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([0, 0])
    } finally {
      handle.dispose()
    }
  })

  it('defers textarea sync during native insertText input and normalizes after the event', async () => {
    vi.useFakeTimers()
    const textarea = createTextareaStub()
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    vi.stubGlobal('document', { activeElement: textarea })

    const handle = attachTerminalImeContext({ textarea } as unknown as Parameters<
      typeof attachTerminalImeContext
    >[0])
    try {
      handle.onTerminalData('0')
      expect(textarea.value).toBe(' 0')

      // Simulate macOS IME direct insertText(".") at the caret (no composition events).
      textarea.dispatchEvent(new Event('beforeinput'))
      textarea.value = ' 0.'
      textarea.setSelectionRange(3, 3)
      // xterm's capture input listener fires onData synchronously before our own input listener.
      handle.onTerminalData('.')
      expect(textarea.value).toBe(' 0.')
      textarea.dispatchEvent(new Event('input'))

      await vi.advanceTimersByTimeAsync(0)
      expect(textarea.value).toBe(' 0.')
      expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([3, 3])
    } finally {
      handle.dispose()
    }
  })

  it('does not clobber textarea while an IME composition or 229 key is being read by xterm', async () => {
    vi.useFakeTimers()
    const textarea = createTextareaStub()
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    vi.stubGlobal('document', { activeElement: textarea })

    const handle = attachTerminalImeContext({ textarea } as unknown as Parameters<
      typeof attachTerminalImeContext
    >[0])
    try {
      textarea.dispatchEvent(new Event('compositionstart'))
      handle.onTerminalData('draft')
      expect(textarea.value).toBe('')
      handle.reset()

      // Browser commits candidate "1" at compositionend; xterm reads it in a setTimeout(0).
      textarea.value = '1'
      textarea.setSelectionRange(1, 1)
      textarea.dispatchEvent(new Event('compositionend'))
      handle.onTerminalData('1')
      await vi.advanceTimersByTimeAsync(0)
      expect(textarea.value).toBe(' 1')
      expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([2, 2])

      // Chinese candidate keeps the Chinese character so following `。` stays full-width.
      textarea.dispatchEvent(new Event('compositionstart'))
      textarea.value = ' 1好'
      textarea.setSelectionRange(3, 3)
      textarea.dispatchEvent(new Event('compositionend'))
      handle.onTerminalData('好')
      await vi.advanceTimersByTimeAsync(0)
      expect(textarea.value).toBe(' 1好')
      expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([3, 3])
    } finally {
      handle.dispose()
    }
  })
})
