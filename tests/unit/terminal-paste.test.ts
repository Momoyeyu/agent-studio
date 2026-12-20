import { afterEach, describe, expect, it, vi } from 'vitest'

interface HarnessInput {
  platform?: 'darwin' | 'win32'
  wkWebView?: boolean
  kittyFlags?: number
  mouseTrackingMode?: string
  webReadText?: () => Promise<string>
  nativeText?: string | (() => Promise<string>)
  image?: { hasImage: boolean; filePath?: string; relativePath?: string }
  onNativeText?: () => void
  onReadImage?: () => void
  hasSelection?: boolean
  selection?: string
  writeText?: () => Promise<void>
}

const flush = async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
}

const loadHarness = async (input: HarnessInput) => {
  vi.resetModules()
  let current = true
  let active = true
  const readClipboardText = vi.fn(async () => {
    input.onNativeText?.()
    return typeof input.nativeText === 'function' ? input.nativeText() : (input.nativeText ?? '')
  })
  const readClipboardImage = vi.fn(async () => {
    input.onReadImage?.()
    return input.image ?? { hasImage: false }
  })
  const releaseClipboardImage = vi.fn(async () => true)
  const api: Record<string, unknown> = {
    platform: input.platform ?? 'darwin',
    readClipboardImage,
    readClipboardText,
    releaseClipboardImage,
  }
  vi.doMock('../../src/renderer/src/api.ts', () => ({ api }))
  const wkWebView = input.wkWebView ?? (input.platform ?? 'darwin') === 'darwin'
  vi.doMock('../../src/renderer/src/bridge/web-engine.ts', () => ({
    isWKWebView: () => wkWebView,
  }))
  vi.doMock('../../src/renderer/src/components/ime-context.ts', () => ({
    attachTerminalImeContext: () => ({
      handleKeyEvent: () => true,
      onTerminalData: () => undefined,
      reset: () => undefined,
      dispose: () => undefined,
    }),
  }))
  vi.stubGlobal('navigator', {
    clipboard:
      input.webReadText || input.writeText
        ? {
            ...(input.webReadText ? { readText: input.webReadText } : {}),
            ...(input.writeText ? { writeText: input.writeText } : {}),
          }
        : undefined,
  })

  const { attachTerminalInput } = await import(
    '../../src/renderer/src/components/terminal-input.ts'
  )
  const hostTarget = new EventTarget()
  const listenerOptions = new Map<string, unknown>()
  const host = {
    addEventListener: (type: string, listener: EventListener, options?: unknown) => {
      listenerOptions.set(type, options)
      hostTarget.addEventListener(type, listener, options as AddEventListenerOptions)
    },
    removeEventListener: hostTarget.removeEventListener.bind(hostTarget),
  }
  let keyHandler: ((event: unknown) => boolean) | null = null
  const paste = vi.fn()
  const clearSelection = vi.fn()
  const term = {
    element: null,
    textarea: null,
    modes: { mouseTrackingMode: input.mouseTrackingMode ?? 'none' },
    hasSelection: () => Boolean(input.hasSelection),
    getSelection: () => input.selection ?? '',
    clearSelection,
    focus: vi.fn(),
    paste,
    attachCustomKeyEventHandler: (handler: (event: unknown) => boolean) => {
      keyHandler = handler
    },
  }
  const sendInput = vi.fn()
  const session = {
    nodeId: 'n-1',
    host,
    term,
    kitty: { flags: input.kittyFlags ?? 0 },
    handledKeys: { handledKeys: new Set<string>(), pressedKeys: new Set<string>() },
    imeContext: null,
  }
  attachTerminalInput({
    session: session as unknown as Parameters<typeof attachTerminalInput>[0]['session'],
    isCurrent: () => current,
    isActive: () => active && current,
    getTarget: () => ({
      taskId: 't-1',
      cwd: '/repo',
      presetId: 'claude',
      startupCommand: 'claude',
    }),
    getPresets: () => undefined,
    getProjectRootDir: () => '/repo',
    sendInput,
  })

  const pressKey = async (modifiers: { meta?: boolean; ctrl?: boolean }) => {
    if (!keyHandler) throw new Error('key handler not attached')
    const preventDefault = vi.fn()
    keyHandler({
      type: 'keydown',
      key: 'v',
      code: 'KeyV',
      keyCode: 86,
      metaKey: Boolean(modifiers.meta),
      ctrlKey: Boolean(modifiers.ctrl),
      altKey: false,
      shiftKey: false,
      preventDefault,
      stopPropagation: vi.fn(),
    })
    await flush()
    return preventDefault.mock.calls.length > 0
  }

  const dispatchKey = (event: Record<string, unknown>) => {
    if (!keyHandler) throw new Error('key handler not attached')
    const preventDefault = vi.fn()
    const handled = keyHandler({
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      ...event,
      preventDefault,
      stopPropagation: vi.fn(),
    })
    return { handled, prevented: preventDefault.mock.calls.length > 0 }
  }

  return {
    setCurrent: (next: boolean) => {
      current = next
    },
    setActive: (next: boolean) => {
      active = next
    },
    pressCmdV: () => pressKey({ meta: true }),
    pressCtrlV: () => pressKey({ ctrl: true }),
    rightClick: async () => {
      let stopped = false
      const event = Object.assign(new Event('contextmenu', { cancelable: true }), {
        stopPropagation: () => {
          stopped = true
        },
      })
      hostTarget.dispatchEvent(event)
      await flush()
      return {
        defaultPrevented: event.defaultPrevented,
        stopped,
        capture: listenerOptions.get('contextmenu'),
      }
    },
    dispatchKey,
    dispatchPaste: async (
      clipboardData: { types: string[]; text: string; plainText?: string } | null
    ) => {
      let stopped = false
      const event = Object.assign(new Event('paste', { cancelable: true }), {
        clipboardData: clipboardData
          ? {
              types: clipboardData.types,
              // Real DataTransfer returns '' for absent types; `plainText` models WebKit HTML->text.
              getData: (kind: string) =>
                kind === 'text/plain' && clipboardData.plainText !== undefined
                  ? clipboardData.plainText
                  : clipboardData.types.includes(kind)
                    ? clipboardData.text
                    : '',
            }
          : null,
        stopPropagation: () => {
          stopped = true
        },
      })
      hostTarget.dispatchEvent(event)
      await flush()
      return {
        defaultPrevented: event.defaultPrevented,
        stopped,
        capture: listenerOptions.get('paste'),
      }
    },
    paste,
    clearSelection,
    sendInput,
    readClipboardText,
    readClipboardImage,
    releaseClipboardImage,
  }
}

const rejectReadText = async (): Promise<string> => {
  throw new Error('NotAllowedError')
}

const IMAGE = { hasImage: true, filePath: '/tmp/shot.png', relativePath: '.agent-studio/shot.png' }

describe('terminal clipboard paste', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.doUnmock('../../src/renderer/src/api.ts')
    vi.doUnmock('../../src/renderer/src/bridge/web-engine.ts')
    vi.doUnmock('../../src/renderer/src/components/ime-context.ts')
    vi.restoreAllMocks()
  })

  it('pastes navigator.clipboard text directly on non-WKWebView hosts without calling native', async () => {
    const h = await loadHarness({
      platform: 'win32',
      wkWebView: false,
      webReadText: async () => 'from web',
      nativeText: 'native',
    })
    expect(await h.pressCtrlV()).toBe(true)
    expect(h.paste.mock.calls).toEqual([['from web']])
    expect(h.readClipboardText).not.toHaveBeenCalled()
    expect(h.readClipboardImage).not.toHaveBeenCalled()

    const denied = await loadHarness({
      platform: 'win32',
      wkWebView: false,
      webReadText: rejectReadText,
      nativeText: 'native fallback',
    })
    await denied.pressCtrlV()
    expect(denied.readClipboardText).toHaveBeenCalledTimes(1)
    expect(denied.paste.mock.calls).toEqual([['native fallback']])
  })

  it('reads clipboard text natively on WKWebView without calling navigator.clipboard.readText', async () => {
    const webReadText = vi.fn(async () => 'web must not be read')
    const h = await loadHarness({ platform: 'darwin', webReadText, nativeText: 'echo hello' })
    await h.pressCmdV()
    await h.rightClick()
    expect(webReadText).not.toHaveBeenCalled()
    expect(h.readClipboardText).toHaveBeenCalledTimes(2)
    expect(h.paste.mock.calls).toEqual([['echo hello'], ['echo hello']])
    expect(h.readClipboardImage).not.toHaveBeenCalled()
    expect(h.sendInput).not.toHaveBeenCalled()
  })

  it('falls through to the image branch when neither web nor native text exists', async () => {
    const h = await loadHarness({ webReadText: async () => '', nativeText: '', image: IMAGE })
    await h.pressCmdV()
    expect(h.readClipboardText).toHaveBeenCalledTimes(1)
    expect(h.readClipboardImage).toHaveBeenCalledWith({ taskId: 't-1' })
    expect(h.sendInput.mock.calls).toEqual([['\u0016']])
    expect(h.paste).not.toHaveBeenCalled()
    expect(h.releaseClipboardImage).toHaveBeenCalledWith({ filePath: '/tmp/shot.png' })
  })

  it('falls through to the image branch when native readClipboardText rejects', async () => {
    const h = await loadHarness({
      webReadText: rejectReadText,
      nativeText: rejectReadText,
      image: IMAGE,
    })
    await h.pressCmdV()
    expect(h.readClipboardText).toHaveBeenCalledTimes(1)
    expect(h.sendInput.mock.calls).toEqual([['\u0016']])
    expect(h.paste).not.toHaveBeenCalled()
  })

  it('intercepts contextmenu in capture phase before xterm right-click word selection', async () => {
    const h = await loadHarness({ webReadText: rejectReadText, nativeText: 'echo hi' })
    const res = await h.rightClick()
    expect(res.capture).toBe(true)
    expect(res.defaultPrevented).toBe(true)
    expect(res.stopped).toBe(true)
    expect(h.paste.mock.calls).toEqual([['echo hi']])

    const mouse = await loadHarness({ nativeText: 'echo hi', mouseTrackingMode: 'x10' })
    const mouseRes = await mouse.rightClick()
    expect(mouseRes.defaultPrevented).toBe(false)
    expect(mouseRes.stopped).toBe(false)
  })

  it('drops the paste when another node becomes active mid-read, even while the session stays cached', async () => {
    const afterText = await loadHarness({
      webReadText: rejectReadText,
      nativeText: 'secret for node A',
      onNativeText: () => afterText.setActive(false),
    })
    await afterText.pressCmdV()
    expect(afterText.paste).not.toHaveBeenCalled()
    expect(afterText.sendInput).not.toHaveBeenCalled()

    const afterImage = await loadHarness({
      webReadText: async () => '',
      nativeText: '',
      image: IMAGE,
      onReadImage: () => afterImage.setActive(false),
    })
    await afterImage.pressCmdV()
    expect(afterImage.paste).not.toHaveBeenCalled()
    expect(afterImage.sendInput).not.toHaveBeenCalled()
    expect(afterImage.releaseClipboardImage).toHaveBeenCalledWith({ filePath: '/tmp/shot.png' })
  })

  it('pastes native text on right-click contextmenu, and skips paste in mouse-tracking TUIs', async () => {
    const h = await loadHarness({ webReadText: rejectReadText, nativeText: 'ls -la' })
    await h.rightClick()
    expect(h.paste.mock.calls).toEqual([['ls -la']])

    const mouse = await loadHarness({
      webReadText: rejectReadText,
      nativeText: 'ls -la',
      mouseTrackingMode: 'x10',
    })
    await mouse.rightClick()
    expect(mouse.paste).not.toHaveBeenCalled()
    expect(mouse.readClipboardText).not.toHaveBeenCalled()
  })

  it('sends Ctrl+V fallbackData on PC only when text and image are both absent', async () => {
    const empty = await loadHarness({
      platform: 'win32',
      webReadText: async () => '',
      nativeText: '',
    })
    await empty.pressCtrlV()
    expect(empty.sendInput.mock.calls).toEqual([['\u0016']])
    expect(empty.paste).not.toHaveBeenCalled()

    const kitty = await loadHarness({
      platform: 'win32',
      kittyFlags: 1,
      webReadText: async () => '',
      nativeText: '',
    })
    await kitty.pressCtrlV()
    expect(kitty.sendInput.mock.calls).toEqual([['\u001b[118;5u']])

    const text = await loadHarness({
      platform: 'win32',
      webReadText: rejectReadText,
      nativeText: 'dir',
    })
    await text.pressCtrlV()
    expect(text.paste.mock.calls).toEqual([['dir']])
    expect(text.sendInput).not.toHaveBeenCalled()

    const img = await loadHarness({
      platform: 'win32',
      webReadText: async () => '',
      nativeText: '',
      image: IMAGE,
    })
    await img.pressCtrlV()
    expect(img.sendInput.mock.calls).toEqual([['\u001bv']])
    expect(img.releaseClipboardImage).toHaveBeenCalledWith({ filePath: '/tmp/shot.png' })
  })

  it('leaves DOM paste with non-empty text/plain to xterm without intercepting or double-pasting', async () => {
    const h = await loadHarness({ nativeText: 'should not be read' })
    const res = await h.dispatchPaste({ types: ['text/plain', 'text/html'], text: 'hello' })
    expect(res.defaultPrevented).toBe(false)
    expect(res.stopped).toBe(false)
    expect(h.paste).not.toHaveBeenCalled()
    expect(h.sendInput).not.toHaveBeenCalled()
    expect(h.readClipboardText).not.toHaveBeenCalled()
    expect(h.readClipboardImage).not.toHaveBeenCalled()

    const htmlOnly = await h.dispatchPaste({
      types: ['text/html'],
      text: '<b>converted</b>',
      plainText: 'converted',
    })
    expect(htmlOnly.defaultPrevented).toBe(false)
    expect(h.readClipboardImage).not.toHaveBeenCalled()

    const htmlWithoutPlain = await h.dispatchPaste({ types: ['text/html'], text: '<b>x</b>' })
    expect(htmlWithoutPlain.defaultPrevented).toBe(true)
  })

  it('intercepts image-only DOM paste (native Edit > Paste), even with an empty text flavor', async () => {
    const h = await loadHarness({ nativeText: 'ignored', image: IMAGE })
    const files = await h.dispatchPaste({ types: ['Files'], text: '' })
    expect(files.capture).toBe(true)
    expect(files.defaultPrevented).toBe(true)
    expect(files.stopped).toBe(true)

    const emptyTextFlavor = await h.dispatchPaste({ types: ['text/plain', 'image/png'], text: '' })
    expect(emptyTextFlavor.defaultPrevented).toBe(true)
    expect(emptyTextFlavor.stopped).toBe(true)

    expect(h.readClipboardText).not.toHaveBeenCalled()
    expect(h.readClipboardImage).toHaveBeenCalledTimes(2)
    expect(h.sendInput.mock.calls).toEqual([['\u0016'], ['\u0016']])
    expect(h.paste).not.toHaveBeenCalled()
  })

  it('ignores DOM paste without clipboardData', async () => {
    const h = await loadHarness({ nativeText: 'ignored' })
    const res = await h.dispatchPaste(null)
    expect(res.defaultPrevented).toBe(false)
    expect(res.stopped).toBe(false)
    expect(h.readClipboardImage).not.toHaveBeenCalled()
  })

  it('drops the paste if the session stops being current during async clipboard reads', async () => {
    const afterText = await loadHarness({
      webReadText: rejectReadText,
      nativeText: 'stale',
      onNativeText: () => afterText.setCurrent(false),
    })
    await afterText.pressCmdV()
    expect(afterText.paste).not.toHaveBeenCalled()
    expect(afterText.sendInput).not.toHaveBeenCalled()

    const afterImage = await loadHarness({
      webReadText: async () => '',
      nativeText: '',
      image: IMAGE,
      onReadImage: () => afterImage.setCurrent(false),
    })
    await afterImage.pressCmdV()
    expect(afterImage.paste).not.toHaveBeenCalled()
    expect(afterImage.sendInput).not.toHaveBeenCalled()
  })

  it('clears the selection after copy only when clipboard.writeText succeeds', async () => {
    const failing = await loadHarness({
      hasSelection: true,
      selection: 'copy me',
      writeText: async () => {
        throw new Error('NotAllowedError')
      },
    })
    await failing.rightClick()
    expect(failing.clearSelection).not.toHaveBeenCalled()
    expect(failing.paste).not.toHaveBeenCalled()

    const ok = await loadHarness({
      hasSelection: true,
      selection: 'copy me',
      writeText: async () => undefined,
    })
    await ok.rightClick()
    expect(ok.clearSelection).toHaveBeenCalledTimes(1)
  })

  it('suppresses orphan Kitty keyup (flag 2) when the native menu consumed the keydown', async () => {
    const kitty = await loadHarness({ kittyFlags: 7 })
    const orphan = kitty.dispatchKey({ type: 'keyup', key: 'v', code: 'KeyV', keyCode: 86 })
    expect(orphan).toEqual({ handled: false, prevented: true })

    const down = kitty.dispatchKey({ type: 'keydown', key: 'a', code: 'KeyA', keyCode: 65 })
    const up = kitty.dispatchKey({ type: 'keyup', key: 'a', code: 'KeyA', keyCode: 65 })
    expect(down.handled).toBe(true)
    expect(up.handled).toBe(true)

    const noFlag2 = await loadHarness({ kittyFlags: 1 })
    const allowed = noFlag2.dispatchKey({ type: 'keyup', key: 'v', code: 'KeyV', keyCode: 86 })
    expect(allowed).toEqual({ handled: true, prevented: false })
  })
})
