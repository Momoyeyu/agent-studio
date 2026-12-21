import {
  Children,
  type ComponentType,
  createElement,
  isValidElement,
  type MemoExoticComponent,
  type ReactElement,
  type ReactNode,
} from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LocalChatEcho } from '../../src/renderer/src/components/chat/chat-echo.ts'
import { submitChatDraft } from '../../src/renderer/src/components/chat/composer-send.ts'
import {
  addChatAttachment,
  getChatAttachments,
  getChatDraft,
  getNodeChatState,
  setChatDraft,
} from '../../src/renderer/src/store-chat.ts'
import type { ClipboardPreviewScope } from '../../src/renderer/src/task-storage-path.ts'
import type { AgentNode, NodeInteractionState } from '../../src/shared/types.ts'

interface DropInput {
  dataTransfer: { types: string[]; files: object[] }
  preventDefault: () => void
}

const harness = vi.hoisted(() => ({
  api: {
    interruptNode: vi.fn(async () => []),
    terminalInput: vi.fn(async () => undefined),
    readClipboardImage: vi.fn(),
    sendMessage: vi.fn(),
    onEvent: vi.fn(() => () => undefined),
    subscribeChat: vi.fn(async () => ({ capability: 'waiting', segments: [] })),
    unsubscribeChat: vi.fn(async () => undefined),
    releaseClipboardImage: vi.fn(async () => true),
    previewClipboardImage: vi.fn(async (_input: { filePath: string }) => ({ dataUrl: null })),
  },
  toast: { info: vi.fn(), error: vi.fn() },
  clicks: new Map<string, (event?: { detail: number }) => void>(),
  showJump: false,
  focusTranscript: vi.fn(),
  jumpToLatest: vi.fn(),
  textareaKeys: vi.fn<(event: Record<string, unknown>) => void>(),
  cleanup: [] as (() => void)[],
  refs: [] as unknown[],
}))

vi.mock('../../src/renderer/src/api.ts', () => ({ api: harness.api }))
vi.mock('../../src/renderer/src/components/chat/use-chat-stick-to-bottom.ts', () => ({
  useChatStickToBottom: () => ({
    showJump: harness.showJump,
    scrollRef: { current: { focus: harness.focusTranscript } },
    jumpToLatest: harness.jumpToLatest,
  }),
}))
vi.mock('../../src/renderer/src/components/chat/ChatTakeoverCard.tsx', () => ({
  ChatTakeoverCard: () => null,
}))
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get(),
  useEffect: (run: () => undefined | (() => void)) => {
    const cleanup = run()
    if (cleanup) harness.cleanup.push(cleanup)
  },
  useMemo: <T>(read: () => T) => read(),
  useCallback: <T>(callback: T) => callback,
  useRef: (initial: unknown) => ({ current: harness.refs.shift() ?? initial }),
}))
vi.mock('@/ui', () => {
  const Button = (props: {
    children: ReactNode
    disabled?: boolean
    onClick?: (event?: { detail: number }) => void
    'aria-label'?: string
    'data-testid'?: string
  }) => {
    const label = props['data-testid'] ?? props['aria-label'] ?? String(props.children)
    if (!props.disabled && props.onClick) harness.clicks.set(label, props.onClick)
    return createElement('button', { type: 'button', disabled: props.disabled }, props.children)
  }
  return {
    Button,
    IconButton: Button,
    EmptyState: () => null,
    Textarea: ({ value, onKeyDown }: { value: string; onKeyDown: (e: object) => void }) => {
      harness.textareaKeys.mockImplementation(onKeyDown)
      return createElement('textarea', { value, readOnly: true })
    },
    cn: (...classes: string[]) => classes.filter(Boolean).join(' '),
    useCopy: () => ({ copied: false, copy: vi.fn() }),
    useToast: () => harness.toast,
  }
})

interface ComposerProps {
  node: AgentNode
  interactionPending: boolean
  projectRootDir: null
  textareaRef: { current: null }
}

const { ChatComposer } = await vi.importActual<{
  ChatComposer: MemoExoticComponent<(props: ComposerProps) => ReactElement<{ children: ReactNode }>>
}>('../../src/renderer/src/components/chat/ChatComposer.tsx')

const { ChatView } = await vi.importActual<{
  ChatView: (props: {
    node: AgentNode
    nodes: AgentNode[]
    interaction?: NodeInteractionState
    projectRootDir: null
    onOpenTerminal: () => void
    onSelectNode: () => void
  }) => ReactElement
}>('../../src/renderer/src/components/chat/ChatView.tsx')

const { ChatTimeline } = await vi.importActual<{
  ChatTimeline: ComponentType<{
    items: []
    segments: []
    echoes: LocalChatEcho[]
    nodes: []
    clipboardScope: ClipboardPreviewScope
  }>
}>('../../src/renderer/src/components/chat/ChatTimeline.tsx')

const node = (id: string): AgentNode =>
  ({ id, name: id, task_id: 'chat-task', status: 'running', preset_id: 'claude' }) as AgentNode

const composerProps = (selected: AgentNode): ComposerProps => ({
  node: selected,
  interactionPending: false,
  projectRootDir: null,
  textareaRef: { current: null },
})

class ChatRoot extends EventTarget {
  contains(target: unknown): boolean {
    return target === this
  }
}

const mountEscapeListener = (selected: AgentNode, interaction?: NodeInteractionState) => {
  const root = new ChatRoot()
  harness.refs.push([], null, root)
  const querySelector = vi.fn()
  vi.stubGlobal('Node', ChatRoot)
  vi.stubGlobal('document', { querySelector })
  ChatView({
    node: selected,
    nodes: [selected],
    interaction,
    projectRootDir: null,
    onOpenTerminal: vi.fn(),
    onSelectNode: vi.fn(),
  })
  const pressEscape = (options: { isComposing?: boolean; prevented?: boolean } = {}) => {
    const event = Object.assign(new Event('keydown', { cancelable: true }), {
      key: 'Escape',
      isComposing: options.isComposing ?? false,
    })
    if (options.prevented) event.preventDefault()
    root.dispatchEvent(event)
    return event
  }
  return { root, querySelector, pressEscape }
}

beforeEach(() => {
  vi.clearAllMocks()
  harness.clicks.clear()
  harness.showJump = false
  harness.refs.length = 0
  vi.useFakeTimers()
})

afterEach(() => {
  for (const cleanup of harness.cleanup.splice(0).reverse()) cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Chat input actions', () => {
  it('returns keyboard focus to the transcript before dismissing its jump button', () => {
    const selected = node('n-jump')
    harness.showJump = true
    renderToStaticMarkup(
      createElement(ChatView, {
        node: selected,
        nodes: [selected],
        projectRootDir: null,
        onOpenTerminal: vi.fn(),
        onSelectNode: vi.fn(),
      })
    )
    const jump = harness.clicks.get('有新回复，回到底部')
    expect(jump).toBeDefined()
    jump?.({ detail: 1 })
    expect(harness.focusTranscript).not.toHaveBeenCalled()
    jump?.({ detail: 0 })
    expect(harness.focusTranscript).toHaveBeenCalledWith({ preventScroll: true })
    expect(harness.jumpToLatest).toHaveBeenCalledTimes(2)
  })

  it('keeps attachments intact while the composer is read-only', () => {
    const selected = node('n-attachment-lock')
    const attachment = { filePath: '/fixture/only.png', name: 'only.png' }
    addChatAttachment(selected.id, attachment)
    const props = composerProps(selected)
    renderToStaticMarkup(createElement(ChatComposer, { ...props, interactionPending: true }))
    expect(harness.clicks.has('移除图片 1')).toBe(false)
    expect(getChatAttachments(selected.id)).toEqual([attachment])

    renderToStaticMarkup(createElement(ChatComposer, props))
    const remove = harness.clicks.get('移除图片 1')
    expect(remove).toBeDefined()
    remove?.()
    expect(getChatAttachments(selected.id)).toEqual([])
    expect(harness.api.releaseClipboardImage).toHaveBeenCalledWith({
      filePath: attachment.filePath,
    })
  })

  it('rejects file drops and leaves text drops native without reading the clipboard', async () => {
    const selected = node('n-drop')
    const props = composerProps(selected)
    const root = ChatComposer.type(props)
    const form = Children.toArray(root.props.children).find(
      (child): child is ReactElement<{ onDrop: (event: DropInput) => void }> =>
        isValidElement(child) && child.type === 'form'
    )
    expect(form).toBeDefined()
    const clipboardImage = '/tmp/clipboard-B.png'
    harness.api.readClipboardImage.mockResolvedValue({ hasImage: true, filePath: clipboardImage })
    const fileDrop = { dataTransfer: { types: ['Files'], files: [{}] }, preventDefault: vi.fn() }
    const textDrop = { dataTransfer: { types: ['text/plain'], files: [] }, preventDefault: vi.fn() }
    form!.props.onDrop(fileDrop)
    form!.props.onDrop(textDrop)

    expect(fileDrop.preventDefault).toHaveBeenCalledOnce()
    expect(textDrop.preventDefault).not.toHaveBeenCalled()
    expect(harness.api.readClipboardImage).not.toHaveBeenCalled()
    expect(getChatAttachments(selected.id)).toEqual([])

    renderToStaticMarkup(createElement(ChatComposer, props))
    harness.clicks.get('粘贴图片')?.()
    await Promise.resolve()
    expect(harness.api.readClipboardImage.mock.calls).toEqual([[{ taskId: selected.task_id }]])
    expect(getChatAttachments(selected.id)).toEqual([
      expect.objectContaining({ filePath: clipboardImage }),
    ])
  })

  it('uses the pure interrupt RPC for a toolbar click and sends ordinary Enter as a message', async () => {
    const selected = node('n-input')
    const props = composerProps(selected)
    renderToStaticMarkup(createElement(ChatComposer, props))
    harness.clicks.get('composer-primary-action')?.()
    expect(harness.api.interruptNode.mock.calls).toEqual([[selected.task_id, selected.id]])
    expect(harness.api.terminalInput).not.toHaveBeenCalled()

    setChatDraft(selected.id, '继续普通发送')
    harness.api.sendMessage.mockResolvedValue([
      { node_id: selected.id, name: selected.name, delivery: 'delivered' },
    ])
    renderToStaticMarkup(createElement(ChatComposer, props))
    const preventDefault = vi.fn()
    harness.textareaKeys({ key: 'Enter', nativeEvent: { key: 'Enter' }, preventDefault })

    expect(preventDefault).toHaveBeenCalledOnce()
    expect(harness.api.sendMessage.mock.calls).toEqual([
      [
        {
          task_id: selected.task_id,
          from_node_id: null,
          targets: [selected.id],
          body: '继续普通发送',
          kind: 'user',
          auto_start: true,
        },
      ],
    ])
    expect(harness.api.interruptNode).toHaveBeenCalledOnce()
    expect(harness.api.terminalInput).not.toHaveBeenCalled()
  })

  it('gives composition, recent composition end, open overlays and handled Esc priority', () => {
    const selected = node('n-escape')
    const { root, querySelector, pressEscape } = mountEscapeListener(selected)
    pressEscape({ isComposing: true })
    root.dispatchEvent(new Event('compositionend'))
    pressEscape()
    vi.advanceTimersByTime(200)
    querySelector.mockReturnValueOnce({})
    pressEscape()
    pressEscape({ prevented: true })
    expect(harness.api.interruptNode).not.toHaveBeenCalled()

    expect(pressEscape().defaultPrevented).toBe(true)
    expect(harness.api.interruptNode.mock.calls).toEqual([[selected.task_id, selected.id]])
    expect(harness.api.sendMessage).not.toHaveBeenCalled()
    expect(harness.api.terminalInput).not.toHaveBeenCalled()
  })

  it('leaves Esc to the terminal interaction while confirmation is pending', () => {
    const selected = node('n-confirmation')
    const { pressEscape } = mountEscapeListener(selected, {
      kind: 'permission',
    } as NodeInteractionState)
    expect(pressEscape().defaultPrevented).toBe(false)
    expect(harness.api.interruptNode).not.toHaveBeenCalled()
  })

  it('shows a recoverable half-pasted draft without filling or submitting the composer', async () => {
    const selected = node('n-partial')
    setChatDraft(selected.id, 'check the terminal first')
    harness.api.sendMessage.mockResolvedValue([
      {
        node_id: selected.id,
        name: selected.name,
        delivery: 'failed',
        reason: 'pasted_before_blocker',
      },
    ])
    await submitChatDraft({
      taskId: selected.task_id,
      nodeId: selected.id,
      imagePaths: [],
      sendMessage: harness.api.sendMessage,
    })
    const html = renderToStaticMarkup(createElement(ChatComposer, composerProps(selected)))

    expect(html).toContain('已贴未提交，请检查终端')
    expect(html).toContain('check the terminal first')
    expect(getChatDraft(selected.id)).toBe('')
    harness.clicks.get('恢复草稿')?.()
    expect(getChatDraft(selected.id)).toBe('check the terminal first')
    expect(harness.api.sendMessage).toHaveBeenCalledOnce()
  })

  it('renders queued messages with a visible queue label in the timeline', async () => {
    const selected = node('n-queued-view')
    setChatDraft(selected.id, 'queued text')
    harness.api.sendMessage.mockResolvedValue([
      { node_id: selected.id, name: selected.name, delivery: 'queued', reason: 'still_busy' },
    ])
    await submitChatDraft({
      taskId: selected.task_id,
      nodeId: selected.id,
      imagePaths: [],
      sendMessage: harness.api.sendMessage,
    })
    const html = renderToStaticMarkup(
      createElement(ChatTimeline, {
        echoes: getNodeChatState(selected.id).echoes,
        items: [],
        segments: [],
        nodes: [],
        clipboardScope: { taskId: selected.task_id, storageDir: null, legacyRoot: null },
      })
    )
    expect(html).toContain('queued text')
    expect(html).toContain('>已排队</span>')
    expect(html).not.toContain('已发送，等待记录同步')
  })

  it('requests scoped previews for legacy and central clipboard references without trusting prompt paths', () => {
    const text = [
      '@.agent-studio/tasks/chat-task/clipboard/20261220-090000-abcd1234.png',
      '@"/old home/tasks/chat-task/clipboard/20261220-090001-abcdef12.png"',
      '/private/sensitive.png',
      '/other/tasks/different/clipboard/20261220-090000-abcd1234.png',
    ].join('\n')
    const html = renderToStaticMarkup(
      createElement(ChatTimeline, {
        echoes: [{ local_id: 'image-echo', text, sent_at: Date.now(), status: 'pending_sync' }],
        items: [],
        segments: [],
        nodes: [],
        clipboardScope: {
          taskId: 'chat-task',
          storageDir: '/trusted/tasks/chat-task',
          legacyRoot: '/old',
        },
      })
    )
    expect(harness.api.previewClipboardImage.mock.calls).toEqual([
      [{ filePath: '/trusted/tasks/chat-task/clipboard/20261220-090000-abcd1234.png' }],
      [{ filePath: '/trusted/tasks/chat-task/clipboard/20261220-090001-abcdef12.png' }],
    ])
    expect(html).toContain('20261220-090001-abcdef12.png')
  })
})
