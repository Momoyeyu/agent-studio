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

const TEXT_NODE = 3
const ELEMENT_NODE = 1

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
import { getHostSelectionRange } from '../../src/renderer/src/components/chat/composer-dom.ts'
import type { ComposerEditorHandle } from '../../src/renderer/src/components/chat/composer-handle.ts'
import { insertTextAtSavedCaret } from '../../src/renderer/src/components/chat/composer-insert-text.ts'
import { resetLlmSettingsStoreForTest } from '../../src/renderer/src/llm-settings-store.ts'
import { setChatDraft } from '../../src/renderer/src/store-chat.ts'
import {
  clearVoicePolishRevert,
  getVoicePolishRevert,
  retainVoicePolishRevert,
} from '../../src/renderer/src/voice-polish-revert.ts'

interface FakeNode {
  nodeType: number
  parentNode: FakeNode | null
  childNodes: FakeNode[]
  data: string
  attrs: Set<string>
  readonly textContent: string
  hasAttribute: (name: string) => boolean
}

const makeText = (value: string): FakeNode => {
  const node: FakeNode = {
    nodeType: TEXT_NODE,
    parentNode: null,
    childNodes: [],
    data: value,
    attrs: new Set(),
    get textContent() {
      return node.data
    },
    hasAttribute: () => false,
  }
  return node
}

const makeElement = (attrs: string[], children: FakeNode[]): FakeNode => {
  const node: FakeNode = {
    nodeType: ELEMENT_NODE,
    parentNode: null,
    childNodes: children,
    data: '',
    attrs: new Set(attrs),
    get textContent() {
      return children.map((child) => child.textContent).join('')
    },
    hasAttribute: (name) => node.attrs.has(name),
  }
  for (const child of children) child.parentNode = node
  return node
}

const containsNode = (root: FakeNode, target: FakeNode): boolean => {
  let current: FakeNode | null = target
  while (current) {
    if (current === root) return true
    current = current.parentNode
  }
  return false
}

const createRange = (container: FakeNode, offset: number) => {
  const range = {
    startContainer: container,
    startOffset: offset,
    endContainer: container,
    endOffset: offset,
    get commonAncestorContainer() {
      return range.startContainer
    },
    selectNodeContents(node: FakeNode) {
      range.startContainer = node
      range.endContainer = node
      range.startOffset = 0
      range.endOffset = node.childNodes.length
    },
    collapse(toStart: boolean) {
      if (toStart) {
        range.endContainer = range.startContainer
        range.endOffset = range.startOffset
        return
      }
      range.startContainer = range.endContainer
      range.startOffset = range.endOffset
    },
    cloneRange: () => createRange(range.startContainer, range.startOffset),
  }
  return range
}

// Minimal contentEditable host: [Text('hello '), Chip(@Router), Text(' world')].
const createComposerHost = () => {
  const before = makeText('hello ')
  const chip = makeElement(['data-as-ref'], [makeText('@Router')])
  const after = makeText(' world')
  const ranges: Array<ReturnType<typeof createRange>> = []
  const selection = {
    get rangeCount() {
      return ranges.length
    },
    getRangeAt: (index: number) => ranges[index],
    removeAllRanges: () => {
      ranges.length = 0
    },
    addRange: (range: ReturnType<typeof createRange>) => {
      ranges.length = 0
      ranges.push(range)
    },
    get anchorNode() {
      return ranges[0]?.startContainer ?? null
    },
    get anchorOffset() {
      return ranges[0]?.startOffset ?? 0
    },
    get focusNode() {
      return ranges[0]?.endContainer ?? null
    },
    get focusOffset() {
      return ranges[0]?.endOffset ?? 0
    },
    get isCollapsed() {
      const range = ranges[0]
      return (
        !range ||
        (range.startContainer === range.endContainer && range.startOffset === range.endOffset)
      )
    },
  }
  const doc = {
    getSelection: () => selection,
    createRange: () => createRange(before, 0),
  }
  const host = makeElement([], [before, chip, after]) as FakeNode & {
    ownerDocument: typeof doc
    contains: (other: FakeNode) => boolean
    focus: ReturnType<typeof vi.fn<() => void>>
  }
  host.ownerDocument = doc
  host.contains = (other) => containsNode(host, other)
  host.focus = vi.fn<() => void>()

  const insertSegments = (target: FakeNode, segments: Array<{ type: string; text?: string }>) => {
    const range = getHostSelectionRange(target as unknown as HTMLElement) as unknown as ReturnType<
      typeof createRange
    > | null
    const text = segments.map((s) => (s.type === 'text' ? (s.text ?? '') : '')).join('')
    if (!range || !text) return
    if (range.startContainer === host) {
      const last = host.childNodes.at(-1)
      if (last && last.nodeType === TEXT_NODE) last.data += text
      return
    }
    const node = range.startContainer
    node.data = node.data.slice(0, range.startOffset) + text + node.data.slice(range.endOffset)
  }

  const handle: ComposerEditorHandle = {
    getElement: () => host as unknown as HTMLElement,
    focus: () => host.focus(),
    moveCaretToEnd: vi.fn(),
    insertReference: vi.fn(),
    insertText: (text, targetRange) => {
      insertTextAtSavedCaret(
        host as unknown as HTMLElement,
        text,
        targetRange,
        insertSegments as never
      )
    },
    setVoicePartial: vi.fn(),
    commitVoicePartial: (text, targetRange, raw) => {
      insertTextAtSavedCaret(
        host as unknown as HTMLElement,
        text,
        targetRange,
        insertSegments as never
      )
      if (raw) retainVoicePolishRevert('n-1', raw, text)
    },
    clearVoicePartial: vi.fn(),
    hasVoicePartial: vi.fn(() => false),
    revertVoicePolish: vi.fn(),
  }
  return { host, before, chip, after, selection, handle }
}

// Drains the host IPC hop plus the real `ensureLlmSettingsLoaded()` chain inside `runVoicePolish`.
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
    class StubDomNode {}
    Object.assign(StubDomNode, { TEXT_NODE, ELEMENT_NODE })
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
    // Caret sits inside the trailing text node at offset 2: ' w|orld' (NOT at the end).
    composer.selection.addRange(createRange(composer.after, 2))
    expect(render()).toContain('data-voice-state="idle"')

    harness.clicks.get('composer-voice-action')?.()
    await flush()
    const recordingHtml = render()
    expect(recordingHtml).toContain('data-voice-state="recording"')
    expect(recordingHtml).toContain('data-testid="composer-voice-cancel"')
    expect(recordingHtml).toContain('取消录音')
    expect(recordingHtml).toContain('aria-label="停止录音（⌘⇧M）"')

    // Neither the mic toggle nor Cancel may steal focus (and the caret) out of the contentEditable.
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
      capReached: false,
      error: null,
    })
    expect(render()).toContain('0:07')

    // Clicking the mic button blurs the composer, dropping the live selection.
    composer.selection.removeAllRanges()
    harness.clicks.get('composer-voice-action')?.()
    expect(render()).toContain('data-voice-state="transcribing"')
    expect(render()).toContain('正在识别…')
    await flush()

    expect(harness.api.voiceStop).toHaveBeenCalledWith('vs-1')
    expect(composer.before.data).toBe('hello ')
    expect(composer.after.data).toBe(' w语音内容orld')
    expect(composer.host.childNodes).toEqual([composer.before, composer.chip, composer.after])
    expect(composer.chip.hasAttribute('data-as-ref')).toBe(true)
    expect(composer.host.focus).toHaveBeenCalled()
    expect(harness.api.sendMessage).not.toHaveBeenCalled()
    expect(render()).toContain('data-voice-state="idle"')
  })

  it('falls back to end-of-draft when the saved caret was detached mid-recording', async () => {
    composer.selection.addRange(createRange(composer.after, 1))
    render()
    harness.clicks.get('composer-voice-action')?.()
    await flush()
    // Simulate a DOM rebuild (draft restore / node switch) replacing and detaching every child.
    for (const child of composer.host.childNodes) child.parentNode = null
    const rebuilt = makeText('rebuilt')
    rebuilt.parentNode = composer.host
    composer.host.childNodes = [rebuilt]
    composer.selection.removeAllRanges()
    harness.clicks.get('composer-voice-action')?.()
    await flush()
    expect(rebuilt.data).toBe('rebuilt语音内容')
    expect(composer.after.data).toBe(' world')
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
    expect(composer.after.data).toBe(' world')
    expect(render()).toContain('data-voice-state="idle"')
  })

  it('the explicit cancel button cancels recording and inserts nothing', async () => {
    render()
    harness.clicks.get('composer-voice-action')?.()
    await flush()
    render()
    harness.clicks.get('composer-voice-cancel')?.()
    expect(harness.api.voiceCancel).toHaveBeenCalledWith('vs-1')
    expect(composer.before.data).toBe('hello ')
    expect(composer.after.data).toBe(' world')
    expect(harness.api.voiceStop).not.toHaveBeenCalled()
    expect(render()).toContain('data-voice-state="idle"')
  })

  it('routes live partialText to the provisional span and holds it through transcribing', async () => {
    composer.selection.addRange(createRange(composer.after, 2))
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
      capReached: false,
      error: null,
    })
    expect(setPartial).toHaveBeenCalledTimes(1)
    expect(setPartial.mock.calls[0]?.[0]).toBe('实时')
    expect(render()).toContain('data-voice-state="recording"')

    // Duplicate identical partial on the next tick does not re-trigger DOM work.
    voice.emit({
      sessionId: 'vs-1',
      status: 'recording',
      elapsedMs: 1_000,
      level: 0.4,
      partialText: '实时',
      capReached: false,
      error: null,
    })
    expect(setPartial).toHaveBeenCalledTimes(1)

    harness.clicks.get('composer-voice-action')?.()
    // Span stays on screen during the final decode instead of blanking the composer.
    expect(render()).toContain('data-voice-state="transcribing"')
    expect(setPartial).toHaveBeenCalledTimes(1)
    await flush()
    expect(setPartial).toHaveBeenLastCalledWith('', null)
    expect(composer.after.data).toBe(' w语音内容orld')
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

  // `use-voice-input.ts` only passes `polish` once Dev-Lead wires the bridge, so stub the hook to
  // render the `'polishing'` / `'transcribing'` phases directly.
  const renderStubbedPhase = async (phase: 'polishing' | 'transcribing') => {
    const skipPolish = vi.fn()
    vi.resetModules()
    vi.doMock('../../src/renderer/src/components/chat/use-voice-input.ts', () => ({
      useVoiceInput: () => ({
        phase,
        elapsedMs: 0,
        level: 0,
        partialText: '',
        toggle: vi.fn(),
        cancel: vi.fn(),
        skipPolish,
      }),
    }))
    try {
      // Non-literal specifier: `tsconfig.node.json` has no `--jsx`, so TS must not resolve `.tsx`.
      const specifier = '../../src/renderer/src/components/chat/ComposerVoiceAction.tsx'
      const { ComposerVoiceAction: StubbedAction } = (await import(specifier)) as {
        ComposerVoiceAction: typeof ComposerVoiceAction
      }
      harness.clicks.clear()
      harness.mouseDowns.clear()
      const html = renderToStaticMarkup(
        createElement(StubbedAction, { nodeId: 'n-1', disabled: false, composerRef })
      )
      return { html, skipPolish }
    } finally {
      vi.doUnmock('../../src/renderer/src/components/chat/use-voice-input.ts')
      vi.resetModules()
    }
  }

  it('renders polishing with a distinct Sparkles icon and a focus-safe skip-polish control', async () => {
    const { html, skipPolish } = await renderStubbedPhase('polishing')
    expect(html).toContain('data-voice-state="polishing"')
    expect(html).toContain('aria-label="正在润色…"')
    expect(html).toContain('disabled=""')
    expect(html).toContain('motion-safe:animate-pulse')
    expect(html).not.toContain('motion-safe:animate-spin')
    expect(harness.clicks.has('composer-voice-action')).toBe(false)

    // The skip control is an icon button, so it stays usable below the 345px status-text cutoff.
    expect(html).toContain('data-testid="composer-voice-skip-polish"')
    expect(html).toContain('aria-label="跳过润色"')
    const preventDefault = vi.fn()
    harness.mouseDowns.get('composer-voice-skip-polish')?.({ preventDefault })
    expect(preventDefault).toHaveBeenCalledTimes(1)
    harness.clicks.get('composer-voice-skip-polish')?.()
    expect(skipPolish).toHaveBeenCalledTimes(1)
  })

  it('keeps the transcribing spinner without offering polish skip', async () => {
    const { html } = await renderStubbedPhase('transcribing')
    expect(html).toContain('data-voice-state="transcribing"')
    expect(html).toContain('aria-label="正在识别…"')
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

    it('renders an icon-only focus-safe button and swaps polished text back to raw once', () => {
      setChatDraft('n-1', `请查收：${POLISHED}`)
      retainVoicePolishRevert('n-1', RAW, POLISHED)

      const html = render()
      expect(html).toContain('data-testid="composer-voice-revert"')
      expect(html).toContain('aria-label="恢复原文"')
      expect(html).toContain('title="恢复原文"')
      // A native `<button type="button">` keeps Tab focus and Enter/Space activation intact.
      expect(html).toMatch(/<button[^>]*type="button"[^>]*data-testid="composer-voice-revert"/)

      const preventDefault = vi.fn()
      harness.mouseDowns.get('composer-voice-revert')?.({ preventDefault })
      expect(preventDefault).toHaveBeenCalledTimes(1)

      harness.clicks.get('composer-voice-revert')?.()
      expect(composer.handle.revertVoicePolish).toHaveBeenCalledTimes(1)
      expect(composer.handle.revertVoicePolish).toHaveBeenCalledWith(POLISHED, RAW)
      expect(getVoicePolishRevert('n-1')).toBeNull()
      expect(render()).not.toContain('composer-voice-revert')
    })

    it('hides immediately when the editor invalidates the insertion, even if the same text remains', () => {
      setChatDraft('n-1', POLISHED)
      retainVoicePolishRevert('n-1', RAW, POLISHED)
      expect(render()).toContain('composer-voice-revert')
      clearVoicePolishRevert('n-1')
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

      // A new dictation clears retention on start; re-retain to isolate the phase gate.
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
