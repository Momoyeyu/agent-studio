import { afterEach, describe, expect, it, vi } from 'vitest'
import { isAgentBusyScreen, isPromptReady } from '../../src/kernel/input-writer.ts'
import {
  advanceImeContext,
  attachTerminalImeContext,
  getTextareaContextValue,
  shouldDeferKeyToBeforeInput,
} from '../../src/renderer/src/components/ime-context.ts'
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

describe('IME textarea surrounding context tracking', () => {
  it('tracks digits, punctuation, Chinese text, and multi-step backspace accurately', () => {
    let ctx = ''
    ctx = advanceImeContext(ctx, '1') ?? ctx
    expect(ctx).toBe('1')
    expect(getTextareaContextValue(ctx)).toBe(' 1')

    ctx = advanceImeContext(ctx, '2') ?? ctx
    expect(ctx).toBe('12')
    expect(getTextareaContextValue(ctx)).toBe(' 12')

    // Deleting '2' restores '1' so typing '.' right after still has digit context.
    ctx = advanceImeContext(ctx, '\x7f') ?? ctx
    expect(ctx).toBe('1')
    expect(getTextareaContextValue(ctx)).toBe(' 1')

    ctx = advanceImeContext(ctx, '.') ?? ctx
    expect(ctx).toBe('1.')
    expect(getTextareaContextValue(ctx)).toBe(' 1.')

    // Deleting '.' then '1' leaves empty context.
    ctx = advanceImeContext(ctx, '\x7f\x7f') ?? ctx
    expect(ctx).toBe('')
    expect(getTextareaContextValue(ctx)).toBe('')

    // Version numbers keep the full trailing token so macOS Pinyin sees numeric context.
    ctx = advanceImeContext('', '0.4') ?? ctx
    expect(getTextareaContextValue(ctx)).toBe(' 0.4')
    ctx = advanceImeContext(ctx, '.1') ?? ctx
    expect(getTextareaContextValue(ctx)).toBe(' 0.4.1')

    // Chinese text followed by digit keeps both so following punctuation matches the last token.
    ctx = advanceImeContext('', '你好') ?? ctx
    expect(getTextareaContextValue(ctx)).toBe(' 你好')
    ctx = advanceImeContext(ctx, '0.4.1') ?? ctx
    expect(getTextareaContextValue(ctx)).toBe(' 你好0.4.1')
  })

  it('resets context on whitespace, enter, control keys, and cursor navigation', () => {
    expect(advanceImeContext('1', ' ')).toBe('')
    expect(advanceImeContext('1', '\r')).toBe('')
    expect(advanceImeContext('1', '\n')).toBe('')
    expect(advanceImeContext('1', '\u001b\r')).toBe('')
    expect(advanceImeContext('1', '\u001b[13;2u')).toBe('')
    expect(advanceImeContext('1', '\u0003')).toBe('')
    expect(advanceImeContext('1', '\u001b')).toBe('')
    expect(advanceImeContext('1', '\u001b[D')).toBe('')
    expect(advanceImeContext('1', '\u001b[A')).toBe('')
  })

  it('ignores terminal protocol replies and handles bracketed paste and emoji safely', () => {
    expect(advanceImeContext('1', '\u001b[12;4R')).toBeNull()
    expect(advanceImeContext('1', '\u001b[?1;2c')).toBeNull()
    expect(advanceImeContext('1', '\u001b[I')).toBeNull()
    expect(advanceImeContext('1', '\u001b[<0;10;5M')).toBeNull()

    const pasted = advanceImeContext('', '\u001b[200~line1\nitem 42\u001b[201~')
    expect(pasted).toBe('42')
    expect(getTextareaContextValue(pasted ?? '')).toBe(' 42')

    const pastedTrailingSpace = advanceImeContext('1', '\u001b[200~42 \u001b[201~')
    expect(pastedTrailingSpace).toBe('')

    // Emoji surrogate pair pops cleanly as a single code point.
    const withEmoji = advanceImeContext('1', '😀') ?? ''
    expect(getTextareaContextValue(withEmoji)).toBe(' 1😀')
    const afterBackspace = advanceImeContext(withEmoji, '\x7f') ?? ''
    expect(afterBackspace).toBe('1')
    expect(getTextareaContextValue(afterBackspace)).toBe(' 1')
  })

  it('decodes Kitty CSI-u digits with associated text, shifted keys, and backspace', () => {
    // Flag 8|16 (REPORT_ALL_KEYS_AS_ESCAPE_CODES | REPORT_ASSOCIATED_TEXT) emits `\x1b[49;;49u`.
    let ctx = advanceImeContext('', '\u001b[49;;49u') ?? ''
    expect(ctx).toBe('1')
    expect(getTextareaContextValue(ctx)).toBe(' 1')

    // Key release must not clear or duplicate context.
    expect(advanceImeContext(ctx, '\u001b[49;1:3u')).toBeNull()
    expect(advanceImeContext(ctx, '\u001b[49;;49u\u001b[49;1:3u')).toBe('11')

    // Explicit modifier=1 and alternate shifted key (Shift+1 -> '!').
    ctx = advanceImeContext('1', '\u001b[50;1u') ?? ''
    expect(ctx).toBe('12')
    ctx = advanceImeContext(ctx, '\u001b[49:33;2;33u') ?? ''
    expect(ctx).toBe('12!')
    expect(getTextareaContextValue(ctx)).toBe(' 12!')

    // Plain and CapsLock-modified Kitty backspace pop a single code point; Shift+Backspace resets.
    ctx = advanceImeContext('12', '\u001b[127u') ?? ''
    expect(ctx).toBe('1')
    ctx = advanceImeContext(ctx, '\u001b[127;65u') ?? ''
    expect(ctx).toBe('')
    expect(advanceImeContext('12', '\u001b[127;2u')).toBe('')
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

describe('IME direct-commit punctuation via beforeinput (macOS SCIM)', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const keyEvent = (overrides: Partial<KeyboardEvent> & { key: string }): KeyboardEvent => {
    const ev: Record<string, unknown> = {
      type: 'keydown',
      keyCode: 0,
      isComposing: false,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      shiftKey: false,
      defaultPrevented: false,
      ...overrides,
    }
    ev.preventDefault = () => {
      ev.defaultPrevented = true
    }
    return ev as unknown as KeyboardEvent
  }

  const beforeInputEvent = (data: string, inputType = 'insertText') =>
    Object.assign(new Event('beforeinput', { cancelable: true }), { data, inputType })

  it('defers only unmodified single non-ASCII keydowns outside composition', () => {
    expect(shouldDeferKeyToBeforeInput({ key: '。', keyCode: 190 })).toBe(true)
    expect(shouldDeferKeyToBeforeInput({ key: '？', keyCode: 191, shiftKey: true })).toBe(true)
    expect(shouldDeferKeyToBeforeInput({ key: 'é', keyCode: 0 })).toBe(true)
    expect(shouldDeferKeyToBeforeInput({ key: '😀', keyCode: 0 })).toBe(true)

    expect(shouldDeferKeyToBeforeInput({ key: '.', keyCode: 190 })).toBe(false)
    expect(shouldDeferKeyToBeforeInput({ key: '1', keyCode: 49 })).toBe(false)
    expect(shouldDeferKeyToBeforeInput({ key: 'Enter', keyCode: 13 })).toBe(false)
    expect(shouldDeferKeyToBeforeInput({ key: 'Dead', keyCode: 0 })).toBe(false)
    expect(shouldDeferKeyToBeforeInput({ key: 'Process', keyCode: 229 })).toBe(false)
    expect(shouldDeferKeyToBeforeInput({ key: '。', keyCode: 229 })).toBe(false)
    expect(shouldDeferKeyToBeforeInput({ key: '。', keyCode: 190, isComposing: true })).toBe(false)
    expect(shouldDeferKeyToBeforeInput({ key: '。', keyCode: 190, metaKey: true })).toBe(false)
    expect(shouldDeferKeyToBeforeInput({ key: '。', keyCode: 190, ctrlKey: true })).toBe(false)
    expect(shouldDeferKeyToBeforeInput({ key: '≥', keyCode: 190, altKey: true })).toBe(false)
  })

  it('uses the IME-committed beforeinput text instead of the pre-translated keydown.key', async () => {
    vi.useFakeTimers()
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
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    vi.stubGlobal('document', { activeElement: textarea })

    const termStub = {
      textarea,
      input: (data: string) => handle.onTerminalData(data),
    }
    const handle = attachTerminalImeContext(
      termStub as unknown as Parameters<typeof attachTerminalImeContext>[0]
    )
    const inputSpy = vi.spyOn(termStub, 'input')
    try {
      handle.onTerminalData('0.4')
      expect(textarea.value).toBe(' 0.4')

      // SCIM pre-translates NSEvent.characters to '。', so keydown.key is '。' even after a digit,
      // while SCIM's TSM handler commits '.' via insertText -> beforeinput.
      const down = keyEvent({ key: '。', keyCode: 190 })
      expect(handle.handleKeyEvent(down)).toBe(false)
      expect(down.defaultPrevented).toBe(false)
      expect(inputSpy).not.toHaveBeenCalled()

      const beforeInput = beforeInputEvent('.')
      textarea.dispatchEvent(beforeInput)
      expect(beforeInput.defaultPrevented).toBe(true)
      expect(inputSpy).toHaveBeenCalledTimes(1)
      expect(inputSpy).toHaveBeenCalledWith('.', true)

      await vi.advanceTimersByTimeAsync(0)
      expect(inputSpy).toHaveBeenCalledTimes(1)
      expect(textarea.value).toBe(' 0.4.')
      expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([5, 5])

      // After Chinese text, SCIM commits '。' via insertText.
      handle.onTerminalData(' ')
      handle.onTerminalData('好')
      await vi.advanceTimersByTimeAsync(0)
      expect(handle.handleKeyEvent(keyEvent({ key: '。', keyCode: 190 }))).toBe(false)
      textarea.dispatchEvent(beforeInputEvent('。'))
      expect(inputSpy).toHaveBeenCalledTimes(2)
      expect(inputSpy).toHaveBeenLastCalledWith('。', true)
      await vi.advanceTimersByTimeAsync(0)
      expect(textarea.value).toBe(' 好。')
    } finally {
      handle.dispose()
    }
  })

  it('falls back to keydown.key when beforeinput never arrives, and avoids double-send on keypress layouts', async () => {
    vi.useFakeTimers()
    const target = new EventTarget()
    const textarea = Object.assign(target, {
      value: '',
      selectionStart: 0,
      selectionEnd: 0,
      setSelectionRange() {},
    })
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    vi.stubGlobal('document', { activeElement: textarea })

    const inputSpy = vi.fn()
    const handle = attachTerminalImeContext({
      textarea,
      input: inputSpy,
    } as unknown as Parameters<typeof attachTerminalImeContext>[0])
    try {
      // Fallback: keydown not followed by beforeinput or keypress.
      expect(handle.handleKeyEvent(keyEvent({ key: '。', keyCode: 190 }))).toBe(false)
      await vi.advanceTimersByTimeAsync(0)
      expect(inputSpy).toHaveBeenCalledTimes(1)
      expect(inputSpy).toHaveBeenCalledWith('。', true)

      // International keyboard layout (e.g. Cyrillic): keypress carries charCode and xterm handles it.
      expect(handle.handleKeyEvent(keyEvent({ key: 'й', keyCode: 81 }))).toBe(false)
      const press = keyEvent({
        type: 'keypress',
        key: 'й',
        charCode: 1081,
      } as Partial<KeyboardEvent> & {
        key: string
      })
      expect(handle.handleKeyEvent(press)).toBe(true)
      expect(press.defaultPrevented).toBe(false)
      const beforeInput = beforeInputEvent('й')
      textarea.dispatchEvent(beforeInput)
      expect(beforeInput.defaultPrevented).toBe(false)
      await vi.advanceTimersByTimeAsync(0)
      expect(inputSpy).toHaveBeenCalledTimes(1)
    } finally {
      handle.dispose()
    }
  })
})
