import { createElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type ComposerActionInput,
  isSendNowShortcut,
  resolveComposerAction,
  resolveSendNowMode,
  sendNowShortcutLabel,
} from '../../src/renderer/src/components/chat/composer-action.ts'
import { submitChatDraft } from '../../src/renderer/src/components/chat/composer-send.ts'
import {
  buildRichComposerHandlers,
  type RichComposerHandlerDeps,
} from '../../src/renderer/src/components/chat/rich-composer-handlers.ts'
import {
  DELIVERY_REQUEST_FAILED,
  describeDeliveryFailure,
  describeSendNowOutcome,
  isPtyDraftBlocked,
  PTY_DRAFT_BLOCKED_MESSAGE,
} from '../../src/renderer/src/message-delivery.ts'
import { patchChatNode } from '../../src/renderer/src/chat-store-state.ts'
import { getChatDraft, getNodeChatState, setChatDraft } from '../../src/renderer/src/store-chat.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'
import type { CommandPreset, MessageDeliveryResult } from '../../src/shared/types.ts'

interface MockButtonProps {
  children?: ReactNode
  disabled?: boolean
  onClick?: () => void
  'aria-label'?: string
  'data-testid'?: string
}

const harness = vi.hoisted(() => ({
  clicks: new Map<string, () => void>(),
  showTerminalView: vi.fn(),
}))

vi.mock('../../src/renderer/src/api.ts', () => ({ api: { interruptNode: vi.fn(async () => []) } }))
vi.mock('../../src/renderer/src/node-view-store.ts', () => ({
  showTerminalView: harness.showTerminalView,
}))
vi.mock('../../src/renderer/src/components/chat/ComposerVoiceAction.tsx', () => ({
  ComposerVoiceAction: () =>
    createElement('button', { type: 'button', 'data-testid': 'composer-voice-action' }),
}))
vi.mock('@/ui', () => {
  const MockButton = ({ children, onClick, disabled, ...attrs }: MockButtonProps) => {
    const label = attrs['data-testid'] ?? attrs['aria-label'] ?? String(children)
    if (!disabled && onClick) harness.clicks.set(label, onClick)
    return createElement('button', { type: 'button', ...attrs, disabled }, children)
  }
  return {
    Button: MockButton,
    IconButton: MockButton,
    cn: (...classes: Array<string | false>) => classes.filter(Boolean).join(' '),
  }
})

const { ComposerPtyDraftNotice } = await vi.importActual<{
  ComposerPtyDraftNotice: (props: { onDismiss: () => void }) => ReactElement
}>('../../src/renderer/src/components/chat/ComposerPtyDraftNotice.tsx')

type ToolbarProps = {
  action: ReturnType<typeof resolveComposerAction>
  onSend: () => void
  onSendNow: () => void
} & Record<string, unknown>

const { ComposerToolbar } = await vi.importActual<{
  ComposerToolbar: (props: ToolbarProps) => ReactElement
}>('../../src/renderer/src/components/chat/ChatComposerToolbar.tsx')

beforeEach(() => harness.clicks.clear())

type KeyDownEvent = Parameters<ReturnType<typeof buildRichComposerHandlers>['onKeyDown']>[0]
type Modifiers = Partial<{ metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }>

const keyPress = (key: string, mods: Modifiers = {}, native: Record<string, unknown> = {}) => {
  const preventDefault = vi.fn()
  const init = { metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...mods }
  const event = { key, ...init, nativeEvent: { key, ...native }, preventDefault }
  return { event: event as unknown as KeyDownEvent, preventDefault }
}

describe('send-now shortcut detection', () => {
  it('detects Cmd+Enter and Ctrl+Enter only, and labels the shortcut per platform', () => {
    expect(isSendNowShortcut(keyPress('Enter', { metaKey: true }).event)).toBe(true)
    expect(isSendNowShortcut(keyPress('Enter', { ctrlKey: true }).event)).toBe(true)
    const rejected: Array<[string, Modifiers]> = [
      ['Enter', {}],
      ['Enter', { shiftKey: true }],
      ['Enter', { altKey: true }],
      ['Enter', { metaKey: true, shiftKey: true }],
      ['a', { metaKey: true }],
    ]
    for (const [key, mods] of rejected) {
      expect(isSendNowShortcut(keyPress(key, mods).event)).toBe(false)
    }
    expect(sendNowShortcutLabel('darwin')).toBe('⌘Enter')
    for (const platform of ['win32', 'linux', undefined]) {
      expect(sendNowShortcutLabel(platform)).toBe('Ctrl+Enter')
    }
  })
})

const makeDeps = (overrides: Partial<RichComposerHandlerDeps> = {}): RichComposerHandlerDeps =>
  ({
    canSend: true,
    canSendNow: true,
    hasVoicePartial: () => false,
    composingRef: { current: false },
    composingEnterSeenRef: { current: false },
    confirmEnterPendingRef: { current: false },
    lastCompositionEndAtRef: { current: null },
    resetComposition: vi.fn(),
    pickerOpen: false,
    items: [{ kind: 'file', target: { kind: 'file', path: 'a.ts' }, path: 'a.ts', indices: [] }],
    selectMention: vi.fn(),
    onSend: vi.fn(),
    onSendNow: vi.fn(),
    ...overrides,
  }) as unknown as RichComposerHandlerDeps

describe('rich composer send-now keyboard routing', () => {
  it('routes Cmd/Ctrl+Enter to onSendNow when available and plain onSend otherwise', () => {
    for (const mods of [{ metaKey: true }, { ctrlKey: true }]) {
      const deps = makeDeps({ canSendNow: true })
      const press = keyPress('Enter', mods)
      buildRichComposerHandlers(deps).onKeyDown(press.event)
      expect(press.preventDefault).toHaveBeenCalledOnce()
      expect(deps.onSendNow).toHaveBeenCalledOnce()
      expect(deps.onSend).not.toHaveBeenCalled()
    }
    const idle = makeDeps({ canSendNow: false, canSend: true })
    const press = keyPress('Enter', { metaKey: true })
    buildRichComposerHandlers(idle).onKeyDown(press.event)
    expect(press.preventDefault).toHaveBeenCalledOnce()
    expect(idle.onSend).toHaveBeenCalledOnce()
    expect(idle.onSendNow).not.toHaveBeenCalled()
  })
  it('ignores Cmd+Enter during IME composition, native isComposing, and keyCode 229', () => {
    const cases: Array<[Partial<RichComposerHandlerDeps>, Record<string, unknown>]> = [
      [{ composingRef: { current: true } }, {}],
      [{}, { isComposing: true }],
      [{}, { keyCode: 229 }],
    ]
    for (const [overrides, native] of cases) {
      const deps = makeDeps(overrides)
      const press = keyPress('Enter', { metaKey: true }, native)
      buildRichComposerHandlers(deps).onKeyDown(press.event)
      expect(press.preventDefault).not.toHaveBeenCalled()
      expect(deps.onSendNow).not.toHaveBeenCalled()
      expect(deps.onSend).not.toHaveBeenCalled()
    }
  })
  it('selects the active mention on Cmd+Enter while the picker is open', () => {
    const deps = makeDeps({ pickerOpen: true, activeIndex: 0, canSendNow: true })
    const press = keyPress('Enter', { metaKey: true })
    buildRichComposerHandlers(deps).onKeyDown(press.event)
    expect(press.preventDefault).toHaveBeenCalledOnce()
    expect(deps.selectMention).toHaveBeenCalledWith(deps.items[0])
    expect(deps.onSendNow).not.toHaveBeenCalled()
    expect(deps.onSend).not.toHaveBeenCalled()
  })
})

const PRESET_DEFAULTS = { args: [], env: {}, created_at: 0, updated_at: 0 }
const makePreset = (id: string, base_preset_id: string | null = null): CommandPreset => ({
  ...PRESET_DEFAULTS,
  id,
  base_preset_id,
  display_name: id,
  command: base_preset_id ?? id,
  is_builtin: base_preset_id === null && id in PUBLIC_CLI_CAPABILITIES,
})

const busyReady = (overrides: Partial<ComposerActionInput> = {}): ComposerActionInput => ({
  isLive: true,
  isRunning: true,
  interactionPending: false,
  sending: false,
  hasContent: true,
  ...overrides,
})

describe('send-now visibility and capability-aware tooltip', () => {
  it('shows send-now only while live, running, interactive, non-sending, and non-empty', () => {
    expect(resolveComposerAction(busyReady()).sendNow.visible).toBe(true)
    const blockers: Array<Partial<ComposerActionInput>> = [
      { isRunning: false },
      { hasContent: false },
      { sending: true },
      { interactionPending: true },
      { isLive: false },
    ]
    for (const blocker of blockers) {
      expect(resolveComposerAction(busyReady(blocker)).sendNow.visible).toBe(false)
    }
  })
  it('resolves capability mode and platform tooltip from preset, alias, or fallback', () => {
    const steerMac = '立即发送（⌘Enter）· 注入当前回合'
    const steerPc = '立即发送（Ctrl+Enter）· 注入当前回合'
    type Mode = ReturnType<typeof resolveSendNowMode>
    const cases: Array<[CommandPreset | undefined, string | undefined, Mode, string]> = [
      [makePreset('kimi'), 'darwin', 'steer', steerMac],
      [makePreset('kimi'), 'win32', 'steer', steerPc],
      [makePreset('qwen'), 'darwin', 'steer', steerMac],
      [makePreset('qwen'), undefined, 'steer', steerPc],
      [makePreset('team-kimi', 'kimi'), 'darwin', 'steer', steerMac],
      [makePreset('claude'), 'darwin', 'interrupt', '中断并发送（⌘Enter）'],
      [makePreset('custom-cli'), 'linux', 'interrupt', '中断并发送（Ctrl+Enter）'],
      [undefined, 'darwin', 'interrupt', '中断并发送（⌘Enter）'],
    ]
    for (const [preset, platform, mode, tooltip] of cases) {
      expect(resolveSendNowMode(preset)).toBe(mode)
      const sendNow = resolveComposerAction(busyReady({ preset, platform })).sendNow
      expect(sendNow).toEqual({ visible: true, mode, tooltip })
    }
  })

  it('falls back to the kernel-resolved brand when an alias preset row is missing', () => {
    expect(resolveSendNowMode(undefined, 'kimi')).toBe('steer')
    expect(resolveSendNowMode(undefined, 'claude')).toBe('interrupt')
    expect(resolveSendNowMode(undefined, 'unknown-cli')).toBe('interrupt')
    expect(resolveSendNowMode(makePreset('claude'), 'kimi')).toBe('interrupt')
    const sendNow = resolveComposerAction(
      busyReady({ preset: undefined, resolvedBrand: 'kimi', platform: 'darwin' })
    ).sendNow
    expect(sendNow).toEqual({
      visible: true,
      mode: 'steer',
      tooltip: '立即发送（⌘Enter）· 注入当前回合',
    })
  })
})

const delivery = (overrides: Partial<MessageDeliveryResult> = {}): MessageDeliveryResult => ({
  node_id: 'n-1',
  name: 'worker',
  delivery: 'delivered',
  ...overrides,
})

describe('honest post-send outcome copy', () => {
  it('maps send-now outcomes from delivery and interrupt without claiming false injection', () => {
    const cases: Array<[MessageDeliveryResult['interrupt'], string]> = [
      ['steered', '已注入当前回合'],
      ['interrupted', '已中断并发送'],
      ['already_idle', '节点已空闲，消息已发送'],
      [undefined, '已发送'],
      ['not_running', '已发送'],
    ]
    for (const [interrupt, copy] of cases) {
      expect(describeSendNowOutcome(delivery({ interrupt }))).toBe(copy)
    }
    for (const interrupt of [undefined, 'queued', 'steered', 'interrupted'] as const) {
      const copy = describeSendNowOutcome(delivery({ delivery: 'queued', interrupt }))
      expect(copy).toBe('节点暂时无法立即接收，消息已排队')
      expect(copy).not.toContain('注入')
    }
  })
  it('flags PTY draft blocking only for failed user_typing deliveries', () => {
    const blocked = delivery({ delivery: 'failed', reason: 'user_typing' })
    expect(isPtyDraftBlocked(blocked)).toBe(true)
    expect(describeDeliveryFailure(blocked)).toBe(PTY_DRAFT_BLOCKED_MESSAGE)
    const unblocked: Array<MessageDeliveryResult | undefined> = [
      delivery({ delivery: 'queued', reason: 'user_typing' }),
      delivery({ delivery: 'delivered', reason: 'user_typing' }),
      delivery({ delivery: 'failed', reason: 'timeout' }),
      delivery({ delivery: 'failed' }),
      undefined,
    ]
    for (const result of unblocked) expect(isPtyDraftBlocked(result)).toBe(false)
  })
})

type SendMessage = Parameters<typeof submitChatDraft>[0]['sendMessage']
type Reply = Partial<MessageDeliveryResult> | Error

const echoStatuses = (nodeId: string) => getNodeChatState(nodeId).echoes.map((echo) => echo.status)

const submitFor = (nodeId: string, reply: Reply, sendNow?: boolean) => {
  const cb = {
    onError: vi.fn<(message: string) => void>(),
    onQueued: vi.fn<(message: string) => void>(),
    onSendNowOutcome: vi.fn<(message: string) => void>(),
    onPtyDraftBlocked: vi.fn<(blocked: boolean) => void>(),
  }
  const sendMessage = vi.fn<SendMessage>(async () => {
    if (reply instanceof Error) throw reply
    return [delivery({ node_id: nodeId, ...reply })]
  })
  setChatDraft(nodeId, `draft-${nodeId}`)
  const done = submitChatDraft({
    taskId: 't-steer',
    nodeId,
    attachmentIds: [],
    imagePaths: [],
    sendMessage,
    ...(sendNow === undefined ? {} : { sendNow }),
    ...cb,
  })
  return { done, cb, sendMessage }
}

describe('submitChatDraft send-now and PTY draft blocking', () => {
  it('sends interrupt: true only for send-now and never reports outcome on plain sends', async () => {
    const base = { task_id: 't-steer', from_node_id: null, kind: 'user', auto_start: true }
    for (const sendNow of [true, undefined, false]) {
      const nodeId = `n-payload-${String(sendNow)}`
      const { done, cb, sendMessage } = submitFor(nodeId, {}, sendNow)
      expect(await done).toBe(true)
      const payload = sendMessage.mock.calls[0]?.[0]
      const extra = sendNow ? { interrupt: true } : {}
      expect(payload).toEqual({ ...base, targets: [nodeId], body: `draft-${nodeId}`, ...extra })
      expect(payload && 'interrupt' in payload).toBe(sendNow === true)
      expect(cb.onSendNowOutcome.mock.calls.length).toBe(sendNow === true ? 1 : 0)
      expect(cb.onPtyDraftBlocked).toHaveBeenCalledExactlyOnceWith(false)
    }
  })
  it('skips echoes for capabilities whose timeline ChatView hides', async () => {
    for (const capability of ['terminal_fallback', 'unsupported'] as const) {
      const nodeId = `n-cap-${capability}`
      patchChatNode(nodeId, { capability })
      expect(await submitFor(nodeId, {}).done).toBe(true)
      expect(echoStatuses(nodeId)).toEqual([])
    }
    const jsonlNode = 'n-cap-jsonl'
    patchChatNode(jsonlNode, { capability: 'jsonl' })
    expect(await submitFor(jsonlNode, {}).done).toBe(true)
    expect(echoStatuses(jsonlNode)).toEqual(['pending_sync'])
  })
  it('reports steered and queued send-now outcomes without calling onQueued', async () => {
    const steered = submitFor('n-steer-ok', { interrupt: 'steered' }, true)
    expect(await steered.done).toBe(true)
    expect(steered.cb.onSendNowOutcome).toHaveBeenCalledExactlyOnceWith('已注入当前回合')
    expect(steered.cb.onQueued).not.toHaveBeenCalled()
    expect(steered.cb.onError).not.toHaveBeenCalled()
    expect(steered.cb.onPtyDraftBlocked).toHaveBeenCalledExactlyOnceWith(false)
    expect(echoStatuses('n-steer-ok')).toEqual(['pending_sync'])
    expect(getChatDraft('n-steer-ok')).toBe('')

    const queued = submitFor('n-steer-queued', { delivery: 'queued' }, true)
    expect(await queued.done).toBe(true)
    expect(queued.cb.onSendNowOutcome).toHaveBeenCalledExactlyOnceWith(
      '节点暂时无法立即接收，消息已排队'
    )
    expect(queued.cb.onQueued).not.toHaveBeenCalled()
    expect(queued.cb.onPtyDraftBlocked).toHaveBeenCalledExactlyOnceWith(false)
    expect(echoStatuses('n-steer-queued')).toEqual(['queued'])
  })
  it('restores the draft and flags PTY draft block on user_typing for send-now and plain sends', async () => {
    for (const sendNow of [true, undefined]) {
      const nodeId = `n-typing-${String(sendNow)}`
      const { done, cb } = submitFor(nodeId, { delivery: 'failed', reason: 'user_typing' }, sendNow)
      expect(await done).toBe(false)
      expect(cb.onPtyDraftBlocked).toHaveBeenCalledExactlyOnceWith(true)
      expect(cb.onError).not.toHaveBeenCalled()
      expect(getChatDraft(nodeId)).toBe(`draft-${nodeId}`)
    }
  })
  it('calls onError without flagging PTY draft block for other failures and rejections', async () => {
    const failed = submitFor('n-fail', { delivery: 'failed', reason: 'timeout' }, true)
    expect(await failed.done).toBe(false)
    expect(failed.cb.onError).toHaveBeenCalledExactlyOnceWith('消息发送失败，请重试')
    expect(failed.cb.onPtyDraftBlocked).not.toHaveBeenCalled()
    const rejected = submitFor('n-reject', new Error('ipc down'))
    expect(await rejected.done).toBe(false)
    expect(rejected.cb.onError).toHaveBeenCalledExactlyOnceWith(DELIVERY_REQUEST_FAILED)
    expect(rejected.cb.onPtyDraftBlocked).not.toHaveBeenCalled()
  })
})

describe('ComposerPtyDraftNotice', () => {
  it('renders the draft-block message and routes terminal switch and dismiss clicks', () => {
    const onDismiss = vi.fn()
    const html = renderToStaticMarkup(createElement(ComposerPtyDraftNotice, { onDismiss }))
    expect(html).toContain(PTY_DRAFT_BLOCKED_MESSAGE)
    expect(html).toContain('切换到终端')
    expect(html).toContain('aria-label="关闭提示"')
    harness.clicks.get('切换到终端')?.()
    expect(harness.showTerminalView).toHaveBeenCalledOnce()
    harness.clicks.get('关闭提示')?.()
    expect(onDismiss).toHaveBeenCalledOnce()
  })
})

describe('ComposerToolbar send-now Zap action', () => {
  const renderToolbar = (action: ToolbarProps['action'], onSendNow = vi.fn(), onSend = vi.fn()) =>
    renderToStaticMarkup(
      createElement(ComposerToolbar, {
        disabled: false,
        action,
        taskId: 't-steer',
        nodeId: 'n-toolbar',
        composerRef: { current: null },
        onPasteImage: vi.fn(),
        onSend,
        onSendNow,
      })
    )

  it('renders composer-send-now between voice and primary actions and invokes onSendNow', () => {
    const action = resolveComposerAction(busyReady({ preset: makePreset('kimi') }))
    const onSend = vi.fn()
    const onSendNow = vi.fn()
    const html = renderToolbar(action, onSendNow, onSend)
    const voice = html.indexOf('data-testid="composer-voice-action"')
    const sendNow = html.indexOf('data-testid="composer-send-now"')
    const primary = html.indexOf('data-testid="composer-primary-action"')
    expect(voice).toBeGreaterThan(-1)
    expect(sendNow).toBeGreaterThan(voice)
    expect(primary).toBeGreaterThan(sendNow)
    expect(html).toContain(`aria-label="${action.sendNow.tooltip}"`)
    harness.clicks.get('composer-send-now')?.()
    expect(onSendNow).toHaveBeenCalledOnce()
    expect(onSend).not.toHaveBeenCalled()
  })
  it('omits composer-send-now when send-now is hidden', () => {
    const html = renderToolbar(resolveComposerAction(busyReady({ isRunning: false })))
    expect(html).not.toContain('composer-send-now')
    expect(html).toContain('data-testid="composer-primary-action"')
    expect(harness.clicks.has('composer-send-now')).toBe(false)
  })
})
