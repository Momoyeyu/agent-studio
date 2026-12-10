import { afterEach, describe, expect, it, vi } from 'vitest'
import { isAgentBusyScreen, isPromptReady } from '../../src/kernel/input-writer.ts'
import {
  advanceImeContext,
  attachTerminalImeContext,
  encodeDeferredKittyKey,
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

  it('falls back to keydown.key when beforeinput never arrives, and commits keypress layouts via beforeinput', async () => {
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

      // International keyboard layout (e.g. Cyrillic): skip xterm's raw _keyPress without
      // canceling the event so beforeinput commits once without a transient dirty textarea write.
      expect(handle.handleKeyEvent(keyEvent({ key: 'й', keyCode: 81, code: 'KeyQ' }))).toBe(false)
      const press = keyEvent({
        type: 'keypress',
        key: 'й',
        code: 'KeyQ',
        charCode: 1081,
      } as Partial<KeyboardEvent> & {
        key: string
      })
      expect(handle.handleKeyEvent(press)).toBe(false)
      expect(press.defaultPrevented).toBe(false)
      const beforeInput = beforeInputEvent('й')
      textarea.dispatchEvent(beforeInput)
      expect(beforeInput.defaultPrevented).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(inputSpy).toHaveBeenCalledTimes(2)
      expect(inputSpy).toHaveBeenLastCalledWith('й', true)
    } finally {
      handle.dispose()
    }
  })

  it('emits paired Kitty CSI-u press/repeat/release under flags=31 with no raw printables or orphan releases', async () => {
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

    let kittyFlags = 31
    const chunks: string[] = []
    const handle = attachTerminalImeContext(
      {
        textarea,
        input: (data: string) => chunks.push(data),
      } as unknown as Parameters<typeof attachTerminalImeContext>[0],
      true,
      () => kittyFlags
    )

    const auditKittyBytes = (stream: string[]) => {
      const rawPrintable: string[] = []
      const presses: string[] = []
      const repeats: string[] = []
      const orphanReleases: string[] = []
      const pressedKeys: number[] = []
      const csiU = new RegExp(`${'\u001b'}\\[([\\d;:]*)u`, 'g')
      for (const chunk of stream) {
        const csiMatches = [...chunk.matchAll(csiU)]
        const stripped = chunk.replace(csiU, '')
        if (stripped) rawPrintable.push(stripped)
        for (const match of csiMatches) {
          const fields = (match[1] ?? '').split(';')
          const key = Number(fields[0]?.split(':')[0])
          const modParts = (fields[1] ?? '').split(':')
          const eventType = modParts[1] ? Number(modParts[1]) : 1
          if (eventType === 3) {
            if (!pressedKeys.includes(key)) orphanReleases.push(match[0])
          } else {
            pressedKeys.push(key)
            if (eventType === 2) repeats.push(match[0])
            else presses.push(match[0])
          }
        }
      }
      return { rawPrintable, presses, repeats, orphanReleases }
    }

    try {
      // SCIM `0.4.1`: '.' is pre-translated to '。' on keydown/keyup but committed as '.'.
      chunks.length = 0
      for (const ch of ['0', '.', '4', '.', '1']) {
        const isDot = ch === '.'
        const code = isDot ? 'Period' : `Digit${ch}`
        const keyCode = isDot ? 190 : ch.charCodeAt(0)
        const key = isDot ? '。' : ch
        if (isDot) {
          expect(handle.handleKeyEvent(keyEvent({ key, code, keyCode }))).toBe(false)
          textarea.dispatchEvent(beforeInputEvent(ch))
        } else {
          chunks.push(`\u001b[${ch.charCodeAt(0)};;${ch.charCodeAt(0)}u`)
        }
        if (isDot) {
          expect(handle.handleKeyEvent(keyEvent({ type: 'keyup', key, code, keyCode }))).toBe(false)
        } else {
          chunks.push(`\u001b[${ch.charCodeAt(0)};1:3u`)
        }
      }
      await vi.advanceTimersByTimeAsync(0)
      expect(chunks).toEqual([
        '\u001b[48;;48u',
        '\u001b[48;1:3u',
        '\u001b[46;;46u',
        '\u001b[46;1:3u',
        '\u001b[52;;52u',
        '\u001b[52;1:3u',
        '\u001b[46;;46u',
        '\u001b[46;1:3u',
        '\u001b[49;;49u',
        '\u001b[49;1:3u',
      ])
      const scimAudit = auditKittyBytes(chunks)
      expect(scimAudit.rawPrintable).toEqual([])
      expect(scimAudit.orphanReleases).toEqual([])

      // SCIM `。` (after Chinese) and Shift+/ `？`.
      chunks.length = 0
      expect(handle.handleKeyEvent(keyEvent({ key: '。', code: 'Period', keyCode: 190 }))).toBe(
        false
      )
      textarea.dispatchEvent(beforeInputEvent('。'))
      expect(
        handle.handleKeyEvent(keyEvent({ type: 'keyup', key: '。', code: 'Period', keyCode: 190 }))
      ).toBe(false)
      expect(
        handle.handleKeyEvent(keyEvent({ key: '？', code: 'Slash', keyCode: 191, shiftKey: true }))
      ).toBe(false)
      textarea.dispatchEvent(beforeInputEvent('？'))
      expect(
        handle.handleKeyEvent(
          keyEvent({ type: 'keyup', key: '？', code: 'Slash', keyCode: 191, shiftKey: true })
        )
      ).toBe(false)
      await vi.advanceTimersByTimeAsync(0)
      expect(chunks).toEqual([
        '\u001b[12290;;12290u',
        '\u001b[12290;1:3u',
        '\u001b[65311:65311;2;65311u',
        '\u001b[65311:65311;2:3u',
      ])
      const punctAudit = auditKittyBytes(chunks)
      expect(punctAudit.rawPrintable).toEqual([])
      expect(punctAudit.orphanReleases).toEqual([])

      // German `ü` long-press: 1 press + 3 autorepeats + 1 release.
      chunks.length = 0
      for (let i = 0; i < 4; i += 1) {
        expect(
          handle.handleKeyEvent(
            keyEvent({ key: 'ü', code: 'BracketLeft', keyCode: 186, repeat: i > 0 })
          )
        ).toBe(false)
        textarea.dispatchEvent(beforeInputEvent('ü'))
      }
      expect(
        handle.handleKeyEvent(
          keyEvent({ type: 'keyup', key: 'ü', code: 'BracketLeft', keyCode: 186 })
        )
      ).toBe(false)
      await vi.advanceTimersByTimeAsync(0)
      const deAudit = auditKittyBytes(chunks)
      expect(deAudit.rawPrintable).toEqual([])
      expect(deAudit.orphanReleases).toEqual([])
      expect(deAudit.presses).toEqual(['\u001b[252;;252u'])
      expect(deAudit.repeats).toEqual([
        '\u001b[252;1:2;252u',
        '\u001b[252;1:2;252u',
        '\u001b[252;1:2;252u',
      ])
      expect(chunks[4]).toBe('\u001b[252;1:3u')

      // Without associated-text flag (flags=15), repeat is encoded as `:2u`.
      kittyFlags = 15
      chunks.length = 0
      expect(
        handle.handleKeyEvent(
          keyEvent({ key: 'ü', code: 'BracketLeft', keyCode: 186, repeat: true })
        )
      ).toBe(false)
      textarea.dispatchEvent(beforeInputEvent('ü'))
      expect(chunks).toEqual(['\u001b[252;1:2u'])
    } finally {
      handle.dispose()
    }
  })

  it('preserves full non-BMP code points when keypress carries a >0xFFFF charCode', async () => {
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
      // With beforeinput following keypress.
      expect(handle.handleKeyEvent(keyEvent({ key: '😀', code: 'KeyE', keyCode: 69 }))).toBe(false)
      const press = keyEvent({
        type: 'keypress',
        key: '😀',
        code: 'KeyE',
        charCode: 0x1f600,
      } as Partial<KeyboardEvent> & {
        key: string
      })
      expect(handle.handleKeyEvent(press)).toBe(false)
      expect(press.defaultPrevented).toBe(true)
      textarea.dispatchEvent(beforeInputEvent('😀'))
      expect(handle.handleKeyEvent(keyEvent({ type: 'keyup', key: '😀', code: 'KeyE' }))).toBe(
        false
      )
      await vi.advanceTimersByTimeAsync(0)
      expect(inputSpy).toHaveBeenCalledTimes(1)
      expect(inputSpy).toHaveBeenCalledWith('😀', true)
      expect(inputSpy).not.toHaveBeenCalledWith('', true)

      // Without beforeinput (canceling keypress suppresses native insertion): 0ms fallback sends '😀'.
      inputSpy.mockClear()
      expect(handle.handleKeyEvent(keyEvent({ key: '😀', code: 'KeyE', keyCode: 69 }))).toBe(false)
      expect(handle.handleKeyEvent(press)).toBe(false)
      await vi.advanceTimersByTimeAsync(0)
      expect(inputSpy).toHaveBeenCalledTimes(1)
      expect(inputSpy).toHaveBeenCalledWith('😀', true)
    } finally {
      handle.dispose()
    }
  })

  it('does not fall back to keydown.key on empty-string insertText commits', async () => {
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
    const handle = attachTerminalImeContext(
      { textarea, input: inputSpy } as unknown as Parameters<typeof attachTerminalImeContext>[0],
      true,
      () => 31
    )
    try {
      expect(handle.handleKeyEvent(keyEvent({ key: '。', code: 'Period', keyCode: 190 }))).toBe(
        false
      )
      textarea.dispatchEvent(beforeInputEvent(''))
      await vi.advanceTimersByTimeAsync(0)
      expect(inputSpy).not.toHaveBeenCalled()
      // No press was emitted, so keyup must not emit an orphan release either.
      expect(
        handle.handleKeyEvent(keyEvent({ type: 'keyup', key: '。', code: 'Period', keyCode: 190 }))
      ).toBe(false)
      expect(inputSpy).not.toHaveBeenCalled()
    } finally {
      handle.dispose()
    }
  })

  it('leaves 229 / composing Japanese and Korean first keys on xterm native composition path', async () => {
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
      // Japanese Kotoeri kana input and Roman input both mark the first key with keyCode 229.
      expect(shouldDeferKeyToBeforeInput({ key: 'ち', keyCode: 229 })).toBe(false)
      expect(handle.handleKeyEvent(keyEvent({ key: 'ち', keyCode: 229, code: 'KeyA' }))).toBe(true)
      expect(shouldDeferKeyToBeforeInput({ key: 'a', keyCode: 229 })).toBe(false)
      expect(handle.handleKeyEvent(keyEvent({ key: 'a', keyCode: 229, code: 'KeyA' }))).toBe(true)

      // Korean 2-set composing keydown (isComposing) stays native.
      expect(shouldDeferKeyToBeforeInput({ key: 'ㅗ', keyCode: 72, isComposing: true })).toBe(false)
      expect(
        handle.handleKeyEvent(keyEvent({ key: 'ㅗ', keyCode: 72, code: 'KeyH', isComposing: true }))
      ).toBe(true)

      // Cold-load non-229 keydown immediately followed by compositionstart cancels deferral.
      expect(handle.handleKeyEvent(keyEvent({ key: 'ㅗ', keyCode: 72, code: 'KeyH' }))).toBe(false)
      textarea.dispatchEvent(new Event('compositionstart'))
      await vi.advanceTimersByTimeAsync(0)
      expect(inputSpy).not.toHaveBeenCalled()
    } finally {
      handle.dispose()
    }
  })

  it('matches xterm Kitty CSI-u encoding across flag combinations', () => {
    expect(encodeDeferredKittyKey({ key: 'ü' }, 0, 1)).toBeNull()
    expect(encodeDeferredKittyKey({ key: 'ü' }, 1, 1)).toBe('ü')
    expect(encodeDeferredKittyKey({ key: 'ü' }, 1, 3)).toBeNull()
    expect(encodeDeferredKittyKey({ key: 'ü' }, 3, 1)).toBe('ü')
    expect(encodeDeferredKittyKey({ key: 'ü' }, 3, 3)).toBe('\u001b[252;1:3u')
    expect(encodeDeferredKittyKey({ key: 'ü' }, 9, 1)).toBe('\u001b[252u')
    expect(encodeDeferredKittyKey({ key: 'ü' }, 9, 3)).toBeNull()
    expect(encodeDeferredKittyKey({ key: 'Ф', code: 'KeyA', shiftKey: true }, 31, 1)).toBe(
      '\u001b[97:1060;2;1060u'
    )
    expect(encodeDeferredKittyKey({ key: '！', code: 'Digit1', shiftKey: true }, 31, 1)).toBe(
      '\u001b[49:65281;2;65281u'
    )
    expect(encodeDeferredKittyKey({ key: '😀' }, 31, 1)).toBeNull()
  })
})
