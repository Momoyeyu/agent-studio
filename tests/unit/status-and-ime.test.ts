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

type TextareaStub = ReturnType<typeof createTextareaStub>

const termStub = (textarea: TextareaStub, input: () => undefined = () => undefined) =>
  ({ textarea, input }) as unknown as Parameters<typeof attachTerminalImeContext>[0]

const attachMirror = (textarea: TextareaStub, input?: () => undefined) => {
  const handle = attachTerminalImeContext(termStub(textarea, input))
  if (!handle) throw new Error('expected IME mirror handle')
  return handle
}

describe('IME helper textarea synchronization timing', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('mirrors full trailing version context synchronously before an immediate IME punctuation key', () => {
    vi.useFakeTimers()
    const textarea = createTextareaStub()
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    vi.stubGlobal('document', { activeElement: textarea })

    const handle = attachMirror(textarea)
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

    const handle = attachMirror(textarea)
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

    const handle = attachMirror(textarea)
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

describe('IME mirror across Tauri host platforms', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const setupFocusedMirror = () => {
    vi.useFakeTimers()
    const textarea = createTextareaStub()
    const inputSpy = vi.fn()
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    vi.stubGlobal('document', { activeElement: textarea })
    return { textarea, inputSpy, handle: attachMirror(textarea, inputSpy) }
  }

  const dispatchKeydown = (
    textarea: TextareaStub,
    init: { key: string; keyCode: number; isComposing?: boolean }
  ) => {
    const event = Object.assign(new Event('keydown', { cancelable: true }), {
      isComposing: false,
      ...init,
    })
    textarea.dispatchEvent(event)
    return event
  }

  const dispatchDirectInsert = (textarea: TextareaStub, data: string, nextValue: string) => {
    const beforeInput = Object.assign(new Event('beforeinput', { cancelable: true }), {
      data,
      inputType: 'insertText',
    })
    textarea.dispatchEvent(beforeInput)
    textarea.value = nextValue
    textarea.setSelectionRange(nextValue.length, nextValue.length)
    textarea.dispatchEvent(new Event('input'))
    return beforeInput
  }

  it('macOS WKWebView: leaves direct-commit punctuation uncanceled while mirroring 0.4.1', async () => {
    const { textarea, inputSpy, handle } = setupFocusedMirror()
    try {
      handle.onTerminalData('0')
      expect(textarea.value).toBe(' 0')

      // SCIM reads trailing " 0" via NSTextInputClient and commits half-width "." directly.
      const firstDot = dispatchDirectInsert(textarea, '.', ' 0.')
      handle.onTerminalData('.')
      expect(firstDot.defaultPrevented).toBe(false)
      await vi.advanceTimersByTimeAsync(0)
      expect(textarea.value).toBe(' 0.')

      handle.onTerminalData('4')
      expect(textarea.value).toBe(' 0.4')
      const secondDot = dispatchDirectInsert(textarea, '.', ' 0.4.')
      handle.onTerminalData('.')
      expect(secondDot.defaultPrevented).toBe(false)
      await vi.advanceTimersByTimeAsync(0)
      handle.onTerminalData('1')
      expect(textarea.value).toBe(' 0.4.1')
      expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([6, 6])

      // After a Chinese character, SCIM commits full-width "。" — also never canceled or re-sent.
      handle.onTerminalData(' ')
      handle.onTerminalData('好')
      expect(textarea.value).toBe(' 好')
      const fullStop = dispatchDirectInsert(textarea, '。', ' 好。')
      handle.onTerminalData('。')
      expect(fullStop.defaultPrevented).toBe(false)
      await vi.advanceTimersByTimeAsync(0)
      expect(textarea.value).toBe(' 好。')
      expect(inputSpy).not.toHaveBeenCalled()
    } finally {
      handle.dispose()
    }
  })

  it('macOS WKWebView: guards 229 keydowns, consecutive compositions, and non-BMP commits', async () => {
    const { textarea, handle } = setupFocusedMirror()
    try {
      handle.onTerminalData('0')
      expect(textarea.value).toBe(' 0')

      // A 229 keydown marks IME input pending: focus must not clobber the IME-owned textarea.
      dispatchKeydown(textarea, { key: 'Process', keyCode: 229 })
      textarea.value = ' 0n'
      textarea.dispatchEvent(new Event('focus'))
      await vi.advanceTimersByTimeAsync(0)
      expect(textarea.value).toBe(' 0n')
      // Without terminal data, the 60ms settle fallback schedules a deferred restore of the context.
      await vi.advanceTimersByTimeAsync(59)
      expect(textarea.value).toBe(' 0n')
      await vi.advanceTimersByTimeAsync(2)
      expect(textarea.value).toBe(' 0')

      // Two back-to-back compositions with no idle gap between them; xterm emits only at commit.
      dispatchKeydown(textarea, { key: 'Process', keyCode: 229, isComposing: true })
      textarea.dispatchEvent(new Event('compositionstart'))
      textarea.value = ' 0ni'
      textarea.dispatchEvent(new Event('focus'))
      await vi.advanceTimersByTimeAsync(0)
      expect(textarea.value).toBe(' 0ni')
      textarea.value = ' 0你'
      textarea.setSelectionRange(3, 3)
      textarea.dispatchEvent(new Event('compositionend'))
      handle.onTerminalData('你')
      textarea.dispatchEvent(new Event('compositionstart'))
      textarea.value = ' 0你hao'
      await vi.advanceTimersByTimeAsync(0)
      expect(textarea.value).toBe(' 0你hao')
      textarea.value = ' 0你好'
      textarea.setSelectionRange(4, 4)
      textarea.dispatchEvent(new Event('compositionend'))
      handle.onTerminalData('好')
      await vi.advanceTimersByTimeAsync(2)
      expect(textarea.value).toBe(' 0你好')
      expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([4, 4])

      // Non-BMP candidate keeps the full surrogate pair with the caret after it; Backspace erases it whole.
      handle.onTerminalData(' ')
      expect(textarea.value).toBe('')
      textarea.dispatchEvent(new Event('compositionstart'))
      textarea.value = '😀'
      textarea.setSelectionRange(2, 2)
      textarea.dispatchEvent(new Event('compositionend'))
      handle.onTerminalData('😀')
      await vi.advanceTimersByTimeAsync(2)
      expect(textarea.value).toBe(' 😀')
      expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([3, 3])
      handle.onTerminalData('\x7f')
      expect(textarea.value).toBe('')
    } finally {
      handle.dispose()
    }
  })

  it('macOS WKWebView: clears mirrored context on blur and re-syncs on focus', () => {
    const { textarea, handle } = setupFocusedMirror()
    try {
      handle.onTerminalData('0.4')
      expect(textarea.value).toBe(' 0.4')

      vi.stubGlobal('document', { activeElement: null })
      textarea.dispatchEvent(new Event('blur'))
      handle.onTerminalData('9')
      expect(textarea.value).toBe(' 0.4')

      vi.stubGlobal('document', { activeElement: textarea })
      textarea.dispatchEvent(new Event('focus'))
      expect(textarea.value).toBe(' 9')
      expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([2, 2])
    } finally {
      handle.dispose()
    }
  })

  it('dispose unbinds mirror listeners and ignores later terminal data', async () => {
    const { textarea, handle } = setupFocusedMirror()
    handle.onTerminalData('0')
    expect(textarea.value).toBe(' 0')

    handle.dispose()
    handle.onTerminalData('1')
    handle.reset()
    textarea.dispatchEvent(new Event('blur'))
    textarea.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(100)
    expect(textarea.value).toBe(' 0')
  })

  it('Windows WebView2 / Linux (enabled = false) returns null and never binds textarea listeners', () => {
    const textarea = createTextareaStub()
    const addListener = vi.spyOn(textarea, 'addEventListener')
    expect(attachTerminalImeContext(termStub(textarea), false)).toBeNull()
    expect(addListener).not.toHaveBeenCalled()

    const withoutTextarea = { textarea: undefined } as unknown as Parameters<
      typeof attachTerminalImeContext
    >[0]
    expect(attachTerminalImeContext(withoutTextarea, true)).toBeNull()
  })
})
