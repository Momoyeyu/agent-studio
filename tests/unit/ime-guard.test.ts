import { afterEach, describe, expect, it, vi } from 'vitest'
import { shouldInterruptOnEscape } from '../../src/renderer/src/components/chat/composer-action.ts'
import { attachTerminalImeContext } from '../../src/renderer/src/components/ime-context.ts'
import {
  IME_COMPOSITION_GRACE_MS,
  isImeComposingKey,
} from '../../src/renderer/src/components/ime-guard.ts'

const ELECTRON_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) agent-studio/0.8.0 Chrome/142.0.0.0 Electron/43.7.7 Safari/537.36'
const WKWEBVIEW_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)'

describe('isImeComposingKey', () => {
  it('detects direct composition signals from the event or caller ref', () => {
    expect(isImeComposingKey({ key: 'Enter', keyCode: 13, isComposing: true })).toBe(true)
    expect(isImeComposingKey({ key: 'Enter', keyCode: 13 }, { composing: true })).toBe(true)
    expect(isImeComposingKey({ key: 'Enter', keyCode: 229 })).toBe(true)
    expect(isImeComposingKey({ key: 'Process', keyCode: 0 })).toBe(true)
    expect(isImeComposingKey({ key: 'Enter', keyCode: 13, isComposing: false })).toBe(false)
    expect(
      isImeComposingKey({ key: 'Enter', keyCode: 13 }, { lastCompositionEndAt: null, now: 1_000 })
    ).toBe(false)
  })

  it('guards WebKit compositionend -> keydown(Enter, isComposing:false, keyCode:13) within 100ms only', () => {
    const endedAt = 10_000
    const confirmEnter = { key: 'Enter', keyCode: 13, isComposing: false }
    expect(isImeComposingKey(confirmEnter, { lastCompositionEndAt: endedAt, now: endedAt })).toBe(
      true
    )
    expect(
      isImeComposingKey(confirmEnter, { lastCompositionEndAt: endedAt, now: endedAt + 50 })
    ).toBe(true)
    expect(
      isImeComposingKey(confirmEnter, {
        lastCompositionEndAt: endedAt,
        now: endedAt + IME_COMPOSITION_GRACE_MS - 1,
      })
    ).toBe(true)
    expect(
      isImeComposingKey(confirmEnter, {
        lastCompositionEndAt: endedAt,
        now: endedAt + IME_COMPOSITION_GRACE_MS,
      })
    ).toBe(false)
    expect(
      isImeComposingKey(confirmEnter, { lastCompositionEndAt: endedAt, now: endedAt + 250 })
    ).toBe(false)
  })

  it('guards WebKit candidate-cancel Escape (keyCode:27) within 100ms grace and releases after', () => {
    const endedAt = 5_000
    const escapeKey = { key: 'Escape', keyCode: 27, isComposing: false }
    expect(isImeComposingKey(escapeKey, { lastCompositionEndAt: endedAt, now: endedAt + 99 })).toBe(
      true
    )
    expect(
      isImeComposingKey(escapeKey, { lastCompositionEndAt: endedAt, now: endedAt + 100 })
    ).toBe(false)
  })

  it('ignores backwards clock jumps and honors a custom grace window', () => {
    const key = { key: 'Enter', keyCode: 13 }
    expect(isImeComposingKey(key, { lastCompositionEndAt: 2_000, now: 1_999 })).toBe(false)
    expect(isImeComposingKey(key, { lastCompositionEndAt: 1_000, now: 1_040, graceMs: 30 })).toBe(
      false
    )
    expect(isImeComposingKey(key, { lastCompositionEndAt: 1_000, now: 1_020, graceMs: 30 })).toBe(
      true
    )
  })
})

describe('shouldInterruptOnEscape with compositionEndedRecently', () => {
  const runningChat = {
    isLive: true,
    isRunning: true,
    interactionPending: false,
    focusInChat: true,
    overlayOpen: false,
  }

  it('suppresses Esc interrupt right after compositionend even when isComposing is false', () => {
    const escapeKey = { key: 'Escape', keyCode: 27, isComposing: false }
    expect(
      shouldInterruptOnEscape(escapeKey, { ...runningChat, compositionEndedRecently: true })
    ).toBe(false)
    expect(
      shouldInterruptOnEscape(escapeKey, { ...runningChat, compositionEndedRecently: false })
    ).toBe(true)
    expect(shouldInterruptOnEscape(escapeKey, runningChat)).toBe(true)
    expect(
      shouldInterruptOnEscape(
        { key: 'Enter', keyCode: 13 },
        { ...runningChat, compositionEndedRecently: true }
      )
    ).toBe(false)
  })
})

describe('attachTerminalImeContext with deferredKeys: false (WKWebView)', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const keyEvent = (overrides: Partial<KeyboardEvent> & { key: string }): KeyboardEvent =>
    ({
      type: 'keydown',
      keyCode: 0,
      isComposing: false,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      shiftKey: false,
      defaultPrevented: false,
      preventDefault() {},
      ...overrides,
    }) as unknown as KeyboardEvent

  it('passes non-ASCII keys and beforeinput straight to xterm while keeping the textarea mirror', async () => {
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

    const inputSpy = vi.fn()
    const handle = attachTerminalImeContext(
      { textarea, input: inputSpy } as unknown as Parameters<typeof attachTerminalImeContext>[0],
      true,
      () => 31,
      { deferredKeys: false }
    )
    try {
      // WebKit direct commits must reach xterm untouched: no keydown deferral, no beforeinput cancel.
      expect(handle.handleKeyEvent(keyEvent({ key: '？', keyCode: 191, code: 'Slash' }))).toBe(true)
      expect(handle.handleKeyEvent(keyEvent({ key: '。', keyCode: 190, code: 'Period' }))).toBe(
        true
      )
      const beforeInput = Object.assign(new Event('beforeinput', { cancelable: true }), {
        data: '。',
        inputType: 'insertText',
      })
      textarea.dispatchEvent(beforeInput)
      expect(beforeInput.defaultPrevented).toBe(false)
      expect(handle.handleKeyEvent(keyEvent({ type: 'keypress', key: '。', keyCode: 190 }))).toBe(
        true
      )
      expect(
        handle.handleKeyEvent(keyEvent({ type: 'keyup', key: '。', keyCode: 190, code: 'Period' }))
      ).toBe(true)
      await vi.advanceTimersByTimeAsync(10)
      expect(inputSpy).not.toHaveBeenCalled()

      // Mirror context stays active for NSTextInputClient surrounding text.
      handle.onTerminalData('0.4')
      expect(textarea.value).toBe(' 0.4')
      expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([4, 4])

      textarea.dispatchEvent(new Event('compositionstart'))
      textarea.value = 'ni'
      handle.onTerminalData('你')
      expect(textarea.value).toBe('ni')
    } finally {
      handle.dispose()
    }
  })
})

describe('attachTerminalInput deferred key routing gate', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.doUnmock('../../src/renderer/src/api.ts')
    vi.doUnmock('../../src/renderer/src/components/ime-context.ts')
    vi.resetModules()
  })

  const attachWithUserAgent = async (userAgent: string) => {
    vi.resetModules()
    const attachIme = vi.fn(
      (
        _term: unknown,
        _enabled?: boolean,
        _getKittyFlags?: () => number,
        _options?: { deferredKeys?: boolean }
      ) => ({
        handleKeyEvent: () => true,
        onTerminalData: () => undefined,
        reset: () => undefined,
        dispose: () => undefined,
      })
    )
    vi.doMock('../../src/renderer/src/api.ts', () => ({ api: { platform: 'darwin' } }))
    vi.doMock('../../src/renderer/src/components/ime-context.ts', () => ({
      attachTerminalImeContext: attachIme,
    }))
    vi.stubGlobal('navigator', { userAgent })
    const { attachTerminalInput } = await import(
      '../../src/renderer/src/components/terminal-input.ts'
    )
    const session = {
      nodeId: 'node-ime-gate',
      term: { element: null, textarea: null, attachCustomKeyEventHandler: vi.fn() },
      host: { addEventListener: vi.fn() },
      kitty: { flags: 0 },
      imeContext: null,
    } as unknown as Parameters<typeof attachTerminalInput>[0]['session']
    attachTerminalInput({
      session,
      isCurrent: () => true,
      getTarget: () => null,
      getPresets: () => undefined,
      getProjectRootDir: () => null,
      sendInput: () => undefined,
    })
    return attachIme.mock.calls[0]
  }

  it('keeps the exact 3-argument call on Electron/Chromium', async () => {
    const call = await attachWithUserAgent(ELECTRON_UA)
    expect(call).toHaveLength(3)
    expect(call?.[1]).toBe(true)
  })

  it('disables deferred keys on WKWebView while keeping the mirror context enabled', async () => {
    const call = await attachWithUserAgent(WKWEBVIEW_UA)
    expect(call).toHaveLength(4)
    expect(call?.[1]).toBe(true)
    expect(call?.[3]).toEqual({ deferredKeys: false })
  })
})
