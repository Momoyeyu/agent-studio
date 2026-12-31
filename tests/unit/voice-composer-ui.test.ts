import {
  createElement,
  type MemoExoticComponent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { VoiceBridge } from '../../src/renderer/src/components/chat/voice-input-controller.ts'
import { createHostOrderedVoiceBridge } from './helpers/voice-bridge-fake.ts'

const hookRuntime = vi.hoisted(() => {
  interface Slot {
    kind: string
    deps?: readonly unknown[]
    value?: unknown
    cleanup?: (() => void) | undefined
  }
  let slots: Slot[] = []
  let cursor = 0
  const sameDeps = (a?: readonly unknown[], b?: readonly unknown[]) =>
    Boolean(a && b && a.length === b.length && a.every((item, i) => Object.is(item, b[i])))
  return {
    unmount: () => {
      for (const slot of slots) if (typeof slot?.cleanup === 'function') slot.cleanup()
      slots = []
      cursor = 0
    },
    beginRender: () => {
      cursor = 0
    },
    useMemo: <T>(factory: () => T, deps?: readonly unknown[]): T => {
      const index = cursor++
      const prev = slots[index]
      if (prev && prev.kind === 'memo' && sameDeps(prev.deps, deps)) return prev.value as T
      const value = factory()
      slots[index] = { kind: 'memo', deps, value }
      return value
    },
    useRef: <T>(initial: T): { current: T } => {
      const index = cursor++
      const prev = slots[index]
      if (prev && prev.kind === 'ref') return prev.value as { current: T }
      const ref = { current: initial }
      slots[index] = { kind: 'ref', value: ref }
      return ref
    },
    useEffect: (effect: () => undefined | (() => void), deps?: readonly unknown[]) => {
      const index = cursor++
      const prev = slots[index]
      if (prev && prev.kind === 'effect' && sameDeps(prev.deps, deps)) return
      if (prev && typeof prev.cleanup === 'function') prev.cleanup()
      slots[index] = { kind: 'effect', deps, cleanup: effect() }
    },
    useSyncExternalStore: <T>(
      subscribe: (onChange: () => void) => () => void,
      getSnapshot: () => T
    ): T => {
      const index = cursor++
      if (!slots[index]) slots[index] = { kind: 'store', cleanup: subscribe(() => undefined) }
      return getSnapshot()
    },
  }
})

const harness = vi.hoisted(() => ({
  clicks: new Map<string, () => void>(),
  mouseDowns: new Map<string, (event: { preventDefault: () => void }) => void>(),
  keydownListeners: new Set<(event: Record<string, unknown>) => void>(),
  mentionOpen: false,
  toast: { info: vi.fn(), error: vi.fn(), success: vi.fn(), dismiss: vi.fn() },
  api: {
    platform: 'darwin',
    voiceGetState: vi.fn<VoiceBridge['voiceGetState']>(),
    voiceStart: vi.fn<VoiceBridge['voiceStart']>(),
    voiceStop: vi.fn<VoiceBridge['voiceStop']>(),
    voiceCancel: vi.fn<VoiceBridge['voiceCancel']>(),
    onVoiceState: vi.fn<VoiceBridge['onVoiceState']>(),
    sendMessage: vi.fn(),
    interruptNode: vi.fn(async () => []),
    getLlmConfig: vi.fn(),
    getVoiceSettings: vi.fn(),
    polishVoiceTranscript: vi.fn(),
    cancelVoicePolish: vi.fn(async () => ({ cancelled: false })),
  },
}))

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useMemo: hookRuntime.useMemo,
  useCallback: <T>(fn: T) => fn,
  useRef: hookRuntime.useRef,
  useEffect: hookRuntime.useEffect,
  useSyncExternalStore: hookRuntime.useSyncExternalStore,
}))
vi.mock('../../src/renderer/src/api.ts', () => ({ api: harness.api }))
vi.mock('@/ui', () => ({
  cn: (...parts: Array<string | false | null | undefined>) => parts.filter(Boolean).join(' '),
  useToast: () => harness.toast,
  IconButton: (props: Record<string, unknown>) => {
    const testId = props['data-testid'] as string | undefined
    if (testId && !props.disabled && typeof props.onClick === 'function') {
      harness.clicks.set(testId, props.onClick as () => void)
    }
    if (testId && typeof props.onMouseDown === 'function') {
      harness.mouseDowns.set(
        testId,
        props.onMouseDown as (event: { preventDefault: () => void }) => void
      )
    }
    return createElement(
      'button',
      {
        type: 'button',
        disabled: Boolean(props.disabled),
        'aria-label': props['aria-label'] as string | undefined,
        title: props.tooltip as string | undefined,
        'data-testid': testId,
        'data-voice-state': props['data-voice-state'] as string | undefined,
        'data-action': props['data-action'] as string | undefined,
      },
      props.children as ReactNode
    )
  },
}))

interface VoiceActionProps {
  nodeId: string
  disabled: boolean
  composerRef: RefObject<ComposerEditorHandle | null>
}

interface ToolbarProps extends VoiceActionProps {
  action: ReturnType<typeof resolveComposerAction>
  taskId: string
  onPasteImage: () => void
  onSend: () => void
}

const { ComposerToolbar } = await vi.importActual<{
  ComposerToolbar: (props: ToolbarProps) => ReactElement
}>('../../src/renderer/src/components/chat/ChatComposerToolbar.tsx')
const { ComposerVoiceAction } = await vi.importActual<{
  ComposerVoiceAction: MemoExoticComponent<(props: VoiceActionProps) => ReactElement>
}>('../../src/renderer/src/components/chat/ComposerVoiceAction.tsx')

import { resolveComposerAction } from '../../src/renderer/src/components/chat/composer-action.ts'
import { parseComposerWire } from '../../src/renderer/src/components/chat/composer-doc.ts'
import { buildExternalDraftDispatch } from '../../src/renderer/src/components/chat/composer-editor-bindings.ts'
import type {
  ComposerCaret,
  ComposerEditorHandle,
} from '../../src/renderer/src/components/chat/composer-handle.ts'
import { resetLlmSettingsStoreForTest } from '../../src/renderer/src/llm-settings-store.ts'
import {
  formatReferenceToken,
  type ReferenceTarget,
} from '../../src/renderer/src/reference-tokens.ts'
import { setChatDraft } from '../../src/renderer/src/store-chat.ts'
import {
  clearVoicePolishRevert,
  getVoicePolishRevert,
  retainVoicePolishRevert,
} from '../../src/renderer/src/voice-polish-revert.ts'
import { createHeadlessComposer } from './helpers/cm-headless-editor.ts'

const ROUTER_TARGET: ReferenceTarget = { kind: 'node', nodeId: 'n-router', fallbackName: 'Router' }

// Backs voice UX tests with a real headless CM6 composer (real EditorState/transactions/session);
// handle methods delegate to the real implementation with spies where tests assert call routing.
const createComposerHost = () => {
  const token = formatReferenceToken(ROUTER_TARGET)
  const prefix = 'hello '
  const initialDoc = `${prefix}${token} world`
  const afterStart = prefix.length + token.length
  const headless = createHeadlessComposer({ nodeId: 'n-1', doc: initialDoc })
  const base = headless.handle
  const setVoicePartial = vi.fn<ComposerEditorHandle['setVoicePartial']>((text, caret) =>
    base.setVoicePartial(text, caret)
  )
  const revertVoicePolish = vi.fn<ComposerEditorHandle['revertVoicePolish']>((polished, raw) =>
    base.revertVoicePolish(polished, raw)
  )
  const handle: ComposerEditorHandle = {
    ...base,
    setVoicePartial,
    revertVoicePolish,
  }
  const placeCaretInAfter = (offset: number) => {
    headless.setCaret(afterStart + offset)
    headless.rawView.hasFocus = true
  }
  const placeCaretAt = (offset: number) => {
    headless.setCaret(offset)
    headless.rawView.hasFocus = true
  }
  const clearSelection = () => {
    headless.rawView.hasFocus = false
  }
  const replaceDraftExternally = (text: string) => {
    const doc = headless.text()
    const spec = buildExternalDraftDispatch({ doc, length: doc.length, hasFocus: false }, text)
    if (spec) headless.rawView.dispatch(spec)
  }
  return {
    headless,
    handle,
    initialDoc,
    token,
    afterStart,
    placeCaretInAfter,
    placeCaretAt,
    clearSelection,
    replaceDraftExternally,
    text: () => headless.text(),
    afterText: () => headless.text().slice(afterStart),
    beforeText: () => headless.text().slice(0, prefix.length),
    refsInDraft: () => parseComposerWire(headless.text()).filter((s) => s.type === 'ref'),
    focusSpy: () => headless.rawView.focus,
    hasPreview: () => headless.hasPreview(),
    commitDictatedPolished: (atPos: number, polished: string, raw: string) => {
      const caret: ComposerCaret = {
        nodeId: 'n-1',
        pos: atPos,
        generation: headless.voice.syncGeneration(),
      }
      headless.voice.commitPreview(polished, caret, raw)
    },
  }
}

const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve()
}

const dispatchEscape = () => {
  const event: Record<string, unknown> = {
    key: 'Escape',
    defaultPrevented: false,
    propagationStopped: false,
  }
  event.preventDefault = () => {
    event.defaultPrevented = true
  }
  event.stopPropagation = () => {
    event.propagationStopped = true
  }
  for (const listener of [...harness.keydownListeners]) listener(event)
  return event
}

describe('composer voice input UX', () => {
  let composer: ReturnType<typeof createComposerHost>
  let composerRef: { current: ComposerEditorHandle | null }
  let voice: ReturnType<typeof createHostOrderedVoiceBridge>

  const render = () => {
    harness.clicks.clear()
    harness.mouseDowns.clear()
    hookRuntime.beginRender()
    return renderToStaticMarkup(
      createElement(ComposerVoiceAction, { nodeId: 'n-1', disabled: false, composerRef })
    )
  }

  beforeEach(() => {
    vi.clearAllMocks()
    harness.mentionOpen = false
    harness.keydownListeners.clear()
    resetLlmSettingsStoreForTest()
    clearVoicePolishRevert('n-1')
    setChatDraft('n-1', '')
    voice = createHostOrderedVoiceBridge({
      transcript: '语音内容',
      durationMs: 1500,
      elapsedMs: 90,
    })
    Object.assign(harness.api, voice.bridge)
    harness.api.getLlmConfig.mockResolvedValue({
      base_url: '',
      model: '',
      has_api_key: false,
      api_key_hint: null,
      endpoint_kind: 'unset',
      configured: false,
    })
    harness.api.getVoiceSettings.mockResolvedValue({
      polish_enabled: false,
      polish_active: false,
      llm_configured: false,
    })
    composer = createComposerHost()
    composerRef = { current: composer.handle }
    function StubDomNode() {}
    Object.assign(StubDomNode, { TEXT_NODE: 3, ELEMENT_NODE: 1 })
    vi.stubGlobal('Node', StubDomNode)
    vi.stubGlobal('window', {
      addEventListener: (type: string, fn: (event: Record<string, unknown>) => void) => {
        if (type === 'keydown') harness.keydownListeners.add(fn)
      },
      removeEventListener: (type: string, fn: (event: Record<string, unknown>) => void) => {
        if (type === 'keydown') harness.keydownListeners.delete(fn)
      },
    })
    vi.stubGlobal('document', {
      querySelector: (selector: string) =>
        harness.mentionOpen && selector.includes('[data-testid="chat-mention-popup"]') ? {} : null,
    })
  })

  afterEach(() => {
    hookRuntime.unmount()
    vi.unstubAllGlobals()
  })

  it('renders the mic button immediately left of Send and disabled when the gate is disabled', () => {
    const action = resolveComposerAction({
      isLive: true,
      isRunning: false,
      interactionPending: false,
      sending: false,
      hasContent: true,
    })
    hookRuntime.beginRender()
    const html = renderToStaticMarkup(
      createElement(ComposerToolbar, {
        disabled: false,
        action,
        taskId: 't-1',
        nodeId: 'n-1',
        composerRef,
        onPasteImage: vi.fn(),
        onSend: vi.fn(),
      })
    )
    const micIndex = html.indexOf('data-testid="composer-voice-action"')
    const sendIndex = html.indexOf('data-testid="composer-primary-action"')
    expect(micIndex).toBeGreaterThan(-1)
    expect(sendIndex).toBeGreaterThan(micIndex)
    const micEnd = html.indexOf('</button>', micIndex)
    const sendStart = html.lastIndexOf('<button', sendIndex)
    expect(html.slice(micEnd + '</button>'.length, sendStart)).not.toContain('<button')
    expect(html).toContain('data-voice-state="idle"')
    expect(html).toContain('aria-label="语音输入（⌘⇧M）"')
    expect(html).toContain('title="语音输入（⌘⇧M）"')

    hookRuntime.unmount()
    hookRuntime.beginRender()
    const disabledHtml = renderToStaticMarkup(
      createElement(ComposerVoiceAction, { nodeId: 'n-1', disabled: true, composerRef })
    )
    expect(disabledHtml).toContain('disabled=""')
  })

  it('records, shows m:ss timer, and inserts the transcript at the saved caret without clobbering text or @ chips', async () => {
    composer.placeCaretInAfter(2)
    expect(render()).toContain('data-voice-state="idle"')

    harness.clicks.get('composer-voice-action')?.()
    await flush()
    const recordingHtml = render()
    expect(recordingHtml).toContain('data-voice-state="recording"')
    expect(recordingHtml).toContain('data-testid="composer-voice-cancel"')
    expect(recordingHtml).toContain('取消录音')
    expect(recordingHtml).toContain('aria-label="停止录音（⌘⇧M）"')

    for (const id of ['composer-voice-action', 'composer-voice-cancel']) {
      const preventDefault = vi.fn()
      harness.mouseDowns.get(id)?.({ preventDefault })
      expect(preventDefault).toHaveBeenCalledTimes(1)
    }

    voice.emit({
      sessionId: 'vs-1',
      status: 'recording',
      elapsedMs: 7_000,
      level: 0.5,
      partialText: '',
      error: null,
    })
    expect(render()).toContain('0:07')

    voice.emit({
      sessionId: 'vs-1',
      status: 'recording',
      elapsedMs: 185_000,
      level: 0.5,
      partialText: '',
      error: null,
    })
    expect(render()).toContain('3:05')

    composer.clearSelection()
    harness.clicks.get('composer-voice-action')?.()
    expect(render()).toContain('data-voice-state="transcribing"')
    expect(render()).toContain('正在识别…')
    await flush()

    expect(harness.api.voiceStop).toHaveBeenCalledWith('vs-1')
    expect(composer.beforeText()).toBe('hello ')
    expect(composer.afterText()).toBe(' w语音内容orld')
    expect(composer.refsInDraft()).toHaveLength(1)
    expect(composer.headless.wire()).toContain(composer.token)
    expect(composer.focusSpy()).toHaveBeenCalled()
    expect(harness.api.sendMessage).not.toHaveBeenCalled()
    expect(render()).toContain('data-voice-state="idle"')
  })

  it('falls back to end-of-draft when the draft was externally rebuilt mid-recording (detached caret)', async () => {
    composer.placeCaretInAfter(1)
    render()
    harness.clicks.get('composer-voice-action')?.()
    await flush()
    composer.replaceDraftExternally('rebuilt')
    composer.clearSelection()
    harness.clicks.get('composer-voice-action')?.()
    await flush()
    expect(composer.text()).toBe('rebuilt语音内容')
  })

  it('Escape cancels recording with no overlay, but yields to an open @ mention popup', async () => {
    render()
    harness.clicks.get('composer-voice-action')?.()
    await flush()
    render()

    harness.mentionOpen = true
    const ignored = dispatchEscape()
    expect(ignored.defaultPrevented).toBe(false)
    expect(harness.api.voiceCancel).not.toHaveBeenCalled()

    harness.mentionOpen = false
    const handled = dispatchEscape()
    expect(handled.defaultPrevented).toBe(true)
    expect(handled.propagationStopped).toBe(true)
    expect(harness.api.voiceCancel).toHaveBeenCalledWith('vs-1')
    expect(composer.text()).toBe(composer.initialDoc)
    expect(render()).toContain('data-voice-state="idle"')
  })

  it('the explicit cancel button cancels recording and inserts nothing', async () => {
    render()
    harness.clicks.get('composer-voice-action')?.()
    await flush()
    render()
    harness.clicks.get('composer-voice-cancel')?.()
    expect(harness.api.voiceCancel).toHaveBeenCalledWith('vs-1')
    expect(composer.text()).toBe(composer.initialDoc)
    expect(composer.hasPreview()).toBe(false)
    expect(harness.api.voiceStop).not.toHaveBeenCalled()
    expect(render()).toContain('data-voice-state="idle"')
  })

  it('routes live partialText to the provisional preview and holds it through transcribing', async () => {
    composer.placeCaretInAfter(2)
    render()
    harness.clicks.get('composer-voice-action')?.()
    await flush()

    const setPartial = vi.mocked(composer.handle.setVoicePartial)
    voice.emit({
      sessionId: 'vs-1',
      status: 'recording',
      elapsedMs: 900,
      level: 0.4,
      partialText: '实时',
      error: null,
    })
    expect(setPartial).toHaveBeenCalledTimes(1)
    expect(setPartial.mock.calls[0]?.[0]).toBe('实时')
    expect(render()).toContain('data-voice-state="recording"')

    voice.emit({
      sessionId: 'vs-1',
      status: 'recording',
      elapsedMs: 1_000,
      level: 0.4,
      partialText: '实时',
      error: null,
    })
    expect(setPartial).toHaveBeenCalledTimes(1)

    harness.clicks.get('composer-voice-action')?.()
    expect(render()).toContain('data-voice-state="transcribing"')
    expect(setPartial).toHaveBeenCalledTimes(1)
    await flush()
    expect(setPartial).toHaveBeenLastCalledWith('', null)
    expect(composer.afterText()).toBe(' w语音内容orld')
    expect(composer.hasPreview()).toBe(false)
    expect(harness.api.sendMessage).not.toHaveBeenCalled()
  })

  it('unmounting mid-recording cancels the session so the mic is never left open', async () => {
    render()
    harness.clicks.get('composer-voice-action')?.()
    await flush()
    hookRuntime.unmount()
    expect(harness.api.voiceCancel).toHaveBeenCalledWith('vs-1')
    expect(voice.hasSubscribers()).toBe(false)
    expect(harness.keydownListeners.size).toBe(0)
  })

  const renderStubbedPhase = async (phase: 'polishing' | 'transcribing') => {
    const skipPolish = vi.fn()
    const toggle = vi.fn()
    vi.resetModules()
    vi.doMock('../../src/renderer/src/components/chat/use-voice-input.ts', () => ({
      useVoiceInput: () => ({
        phase,
        elapsedMs: 0,
        level: 0,
        partialText: '',
        toggle,
        cancel: vi.fn(),
        skipPolish,
      }),
    }))
    try {
      const specifier = '../../src/renderer/src/components/chat/ComposerVoiceAction.tsx'
      const { ComposerVoiceAction: StubbedAction } = (await import(specifier)) as {
        ComposerVoiceAction: typeof ComposerVoiceAction
      }
      harness.clicks.clear()
      harness.mouseDowns.clear()
      const html = renderToStaticMarkup(
        createElement(StubbedAction, { nodeId: 'n-1', disabled: false, composerRef })
      )
      return { html, skipPolish, toggle }
    } finally {
      vi.doUnmock('../../src/renderer/src/components/chat/use-voice-input.ts')
      vi.resetModules()
    }
  }

  it('renders polishing with Sparkles, an enabled shortcut-skip mic button (tooltip/aria) and the Skip control', async () => {
    const { html, skipPolish, toggle } = await renderStubbedPhase('polishing')
    expect(html).toContain('data-voice-state="polishing"')
    expect(html).toContain('aria-label="跳过润色（⌘⇧M）"')
    expect(html).toContain('正在润色…')
    expect(html).not.toContain('disabled=""')
    expect(html).toContain('motion-safe:animate-pulse')
    expect(html).not.toContain('motion-safe:animate-spin')
    expect(harness.clicks.has('composer-voice-action')).toBe(true)
    harness.clicks.get('composer-voice-action')?.()
    expect(toggle).toHaveBeenCalledTimes(1)

    expect(html).toContain('data-testid="composer-voice-skip-polish"')
    expect(html).toContain('aria-label="跳过润色"')
    const preventDefault = vi.fn()
    harness.mouseDowns.get('composer-voice-skip-polish')?.({ preventDefault })
    expect(preventDefault).toHaveBeenCalledTimes(1)
    harness.clicks.get('composer-voice-skip-polish')?.()
    expect(skipPolish).toHaveBeenCalledTimes(1)
  })

  it('keeps the transcribing spinner disabled without offering polish skip', async () => {
    const { html } = await renderStubbedPhase('transcribing')
    expect(html).toContain('data-voice-state="transcribing"')
    expect(html).toContain('aria-label="正在识别…"')
    expect(html).toContain('disabled=""')
    expect(html).toContain('motion-safe:animate-spin')
    expect(html).not.toContain('motion-safe:animate-pulse')
    expect(html).not.toContain('composer-voice-skip-polish')
    expect(harness.clicks.has('composer-voice-skip-polish')).toBe(false)
  })

  describe('raw/polished revert button', () => {
    const RAW = '我们明天开个会'
    const POLISHED = '我们明天开个会。'

    const renderDisabled = () => {
      harness.clicks.clear()
      harness.mouseDowns.clear()
      hookRuntime.beginRender()
      return renderToStaticMarkup(
        createElement(ComposerVoiceAction, { nodeId: 'n-1', disabled: true, composerRef })
      )
    }

    it('stays hidden when no polished dictation is retained', () => {
      expect(render()).not.toContain('composer-voice-revert')
      expect(harness.clicks.has('composer-voice-revert')).toBe(false)
    })

    it('renders an icon-only focus-safe button and swaps polished text back to raw through the editor', () => {
      const editorPrefix = '请查收：'
      composer.replaceDraftExternally(editorPrefix)
      composer.commitDictatedPolished(editorPrefix.length, POLISHED, RAW)
      setChatDraft('n-1', `${editorPrefix}${POLISHED}`)
      expect(getVoicePolishRevert('n-1')).toEqual({ raw: RAW, polished: POLISHED })

      const html = render()
      expect(html).toContain('data-testid="composer-voice-revert"')
      expect(html).toContain('aria-label="恢复原文"')
      expect(html).toContain('title="恢复原文"')
      expect(html).toMatch(/<button[^>]*type="button"[^>]*data-testid="composer-voice-revert"/)

      const preventDefault = vi.fn()
      harness.mouseDowns.get('composer-voice-revert')?.({ preventDefault })
      expect(preventDefault).toHaveBeenCalledTimes(1)

      harness.clicks.get('composer-voice-revert')?.()
      expect(composer.handle.revertVoicePolish).toHaveBeenCalledTimes(1)
      expect(composer.handle.revertVoicePolish).toHaveBeenCalledWith(POLISHED, RAW)
      expect(composer.text()).toBe(`${editorPrefix}${RAW}`)
      expect(getVoicePolishRevert('n-1')).toBeNull()
      expect(render()).not.toContain('composer-voice-revert')
    })

    it('hides immediately when the editor invalidates the insertion, even if identical text remains', () => {
      const doc = POLISHED.repeat(2)
      composer.replaceDraftExternally(doc)
      composer.commitDictatedPolished(POLISHED.length, POLISHED, RAW)
      setChatDraft('n-1', POLISHED.repeat(3))
      expect(render()).toContain('composer-voice-revert')
      // User deletes the inserted (second) copy; an identical original remains at the start.
      composer.headless.rawView.dispatch({
        changes: { from: POLISHED.length, to: POLISHED.length * 2 },
      })
      expect(getVoicePolishRevert('n-1')).toBeNull()
      expect(render()).not.toContain('composer-voice-revert')
    })

    it('disables the button when the composer gate is disabled', () => {
      setChatDraft('n-1', POLISHED)
      retainVoicePolishRevert('n-1', RAW, POLISHED)
      const html = renderDisabled()
      expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="composer-voice-revert"/)
      expect(harness.clicks.has('composer-voice-revert')).toBe(false)
    })

    it('hides while recording, transcribing, or polishing', async () => {
      setChatDraft('n-1', POLISHED)
      retainVoicePolishRevert('n-1', RAW, POLISHED)
      expect(render()).toContain('composer-voice-revert')

      render()
      harness.clicks.get('composer-voice-action')?.()
      await flush()
      expect(render()).toContain('data-voice-state="recording"')
      expect(render()).not.toContain('composer-voice-revert')

      retainVoicePolishRevert('n-1', RAW, POLISHED)
      expect((await renderStubbedPhase('transcribing')).html).not.toContain('composer-voice-revert')
      expect((await renderStubbedPhase('polishing')).html).not.toContain('composer-voice-revert')
    })

    it('surfaces after a real polished dictation commits through useVoiceInput', async () => {
      harness.api.getVoiceSettings.mockResolvedValue({
        polish_enabled: true,
        polish_active: true,
        llm_configured: true,
      })
      harness.api.polishVoiceTranscript.mockImplementation(
        async (input: { request_id: string; text: string }) => ({
          request_id: input.request_id,
          text: POLISHED,
          polished: true,
          reason: null,
          elapsed_ms: 40,
        })
      )

      render()
      harness.clicks.get('composer-voice-action')?.()
      await flush()
      render()
      harness.clicks.get('composer-voice-action')?.()
      await flush()

      expect(getVoicePolishRevert('n-1')).toEqual({ raw: '语音内容', polished: POLISHED })
      setChatDraft('n-1', POLISHED)
      const html = render()
      expect(html).toContain('data-voice-state="idle"')
      expect(html).toContain('data-testid="composer-voice-revert"')
    })
  })
})
