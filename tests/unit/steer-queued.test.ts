import { createElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LocalChatEcho } from '../../src/renderer/src/components/chat/chat-echo.ts'
import { submitChatDraft } from '../../src/renderer/src/components/chat/composer-send.ts'
import {
  canSteerQueuedEcho,
  describeSteerQueuedOutcome,
  type SteerQueuedResult,
} from '../../src/renderer/src/components/chat/steer-queued.ts'
import { DELIVERY_REQUEST_FAILED } from '../../src/renderer/src/message-delivery.ts'
import {
  enqueueChatEcho,
  getNodeChatState,
  setChatDraft,
  settleChatEcho,
} from '../../src/renderer/src/store-chat.ts'
import type { ClipboardPreviewScope } from '../../src/renderer/src/task-storage-path.ts'
import type { MessageDeliveryResult } from '../../src/shared/types.ts'

const hookRuntime = vi.hoisted(() => {
  interface Slot {
    kind: string
    value?: unknown
  }
  let slots: Slot[] = []
  let cursor = 0
  let rerender: (() => void) | null = null
  return {
    reset: () => {
      slots = []
      cursor = 0
      rerender = null
    },
    bindRerender: (fn: () => void) => {
      rerender = fn
    },
    beginRender: () => {
      cursor = 0
    },
    useState: <T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] => {
      const index = cursor++
      if (!slots[index]) {
        const value = typeof initial === 'function' ? (initial as () => T)() : initial
        slots[index] = { kind: 'state', value }
      }
      const slot = slots[index]
      const setState = (next: T | ((prev: T) => T)) => {
        const current = slot.value as T
        slot.value = typeof next === 'function' ? (next as (prev: T) => T)(current) : next
        rerender?.()
      }
      return [slot.value as T, setState]
    },
    useRef: <T>(initial: T): { current: T } => {
      const index = cursor++
      const prev = slots[index]
      if (prev && prev.kind === 'ref') return prev.value as { current: T }
      const ref = { current: initial }
      slots[index] = { kind: 'ref', value: ref }
      return ref
    },
  }
})

const harness = vi.hoisted(() => ({
  clicks: new Map<string, () => void>(),
  disabled: new Map<string, boolean>(),
  toast: { info: vi.fn(), error: vi.fn(), success: vi.fn() },
  api: {
    steerQueuedMessage: vi.fn(),
    openExternal: vi.fn(async () => undefined),
    previewClipboardImage: vi.fn(async () => ({ dataUrl: null })),
  },
}))

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useState: hookRuntime.useState,
  useRef: hookRuntime.useRef,
  useMemo: <T>(read: () => T) => read(),
  useCallback: <T>(callback: T) => callback,
  useEffect: () => undefined,
}))
vi.mock('../../src/renderer/src/api.ts', () => ({ api: harness.api }))
vi.mock('@/ui', () => ({
  useToast: () => harness.toast,
  useCopy: () => ({ copied: false, copy: vi.fn() }),
  cn: (...classes: Array<string | false | undefined>) => classes.filter(Boolean).join(' '),
  IconButton: (props: Record<string, unknown>) => {
    const testId = String(props['data-testid'] ?? props['aria-label'] ?? '')
    harness.disabled.set(testId, Boolean(props.disabled))
    if (!props.disabled && typeof props.onClick === 'function') {
      harness.clicks.set(testId, props.onClick as () => void)
    }
    return createElement(
      'button',
      {
        type: 'button',
        disabled: Boolean(props.disabled),
        'data-testid': testId,
        'aria-label': props['aria-label'] as string | undefined,
        title: props.title as string | undefined,
      },
      props.children as ReactNode
    )
  },
}))

const { ChatTimeline } = await vi.importActual<{
  ChatTimeline: (props: {
    nodeId?: string
    items: []
    segments: []
    echoes: LocalChatEcho[]
    nodes: []
    clipboardScope: ClipboardPreviewScope
  }) => ReactElement
}>('../../src/renderer/src/components/chat/ChatTimeline.tsx')

const SCOPE: ClipboardPreviewScope = { taskId: 't-steer', storageDir: null, legacyRoot: null }

const makeEcho = (overrides: Partial<LocalChatEcho> = {}): LocalChatEcho => ({
  local_id: 'local-1',
  text: 'queued prompt',
  sent_at: 1_800_000_000_000,
  status: 'queued',
  message_id: 'm-1',
  queued_reason: 'preempted',
  ...overrides,
})

const makeResult = (overrides: Partial<SteerQueuedResult> = {}): SteerQueuedResult => ({
  message_id: 'm-1',
  node_id: 'n-steer',
  status: 'steered',
  delivery: 'delivered',
  ...overrides,
})

const bubbleCount = (html: string): number => html.match(/data-chat-prompt-style=/g)?.length ?? 0

const renderEchoes = (echoes: LocalChatEcho[], nodeId?: string): string => {
  hookRuntime.beginRender()
  return renderToStaticMarkup(
    createElement(ChatTimeline, {
      ...(nodeId ? { nodeId } : {}),
      items: [],
      segments: [],
      echoes,
      nodes: [],
      clipboardScope: SCOPE,
    })
  )
}

const seedQueuedEcho = (nodeId: string, reason = 'preempted'): LocalChatEcho => {
  const localId = enqueueChatEcho(nodeId, 'queued prompt')
  settleChatEcho(nodeId, localId, 'queued', { message_id: `msg-${nodeId}`, queued_reason: reason })
  const echo = getNodeChatState(nodeId).echoes.find((item) => item.local_id === localId)
  if (!echo) throw new Error('echo missing')
  return echo
}

const mountNode = (nodeId: string) => {
  let html = ''
  const render = () => {
    html = renderEchoes(getNodeChatState(nodeId).echoes, nodeId)
    return html
  }
  hookRuntime.bindRerender(render)
  render()
  return { render, html: () => html }
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

beforeEach(() => {
  vi.clearAllMocks()
  harness.clicks.clear()
  harness.disabled.clear()
})

afterEach(() => {
  hookRuntime.reset()
})

describe('queued echo metadata from submitChatDraft', () => {
  it('records message_id and queued_reason when the kernel queues the prompt', async () => {
    const nodeId = 'n-queue-meta'
    setChatDraft(nodeId, 'hold this')
    const sendMessage = vi.fn(
      async (): Promise<MessageDeliveryResult[]> => [
        {
          node_id: nodeId,
          name: nodeId,
          delivery: 'queued',
          reason: 'preempted',
          message_id: 'm-77',
        } as MessageDeliveryResult,
      ]
    )
    expect(
      await submitChatDraft({
        taskId: 't-steer',
        nodeId,
        attachmentIds: [],
        imagePaths: [],
        sendMessage,
      })
    ).toBe(true)
    const [echo] = getNodeChatState(nodeId).echoes
    expect(echo).toMatchObject({
      status: 'queued',
      message_id: 'm-77',
      queued_reason: 'preempted',
    })
    expect(canSteerQueuedEcho(echo!)).toBe(true)
  })
})

describe('canSteerQueuedEcho and outcome copy', () => {
  it('allows steering only Studio-queued echoes that carry a message_id', () => {
    expect(canSteerQueuedEcho(makeEcho())).toBe(true)
    expect(canSteerQueuedEcho(makeEcho({ queued_reason: undefined }))).toBe(true)
    const blocked: Array<Partial<LocalChatEcho>> = [
      { queued_reason: 'still_busy' },
      { message_id: undefined },
      { message_id: '' },
      { status: 'sending' },
      { status: 'pending_sync' },
    ]
    for (const patch of blocked) expect(canSteerQueuedEcho(makeEcho(patch))).toBe(false)
  })

  it('describes every steer outcome honestly without claiming false injection', () => {
    expect(describeSteerQueuedOutcome(makeResult({ interrupt: 'steered' }))).toEqual({
      tone: 'success',
      message: '已注入当前回合',
    })
    expect(describeSteerQueuedOutcome(makeResult())).toEqual({ tone: 'success', message: '已发送' })
    expect(
      describeSteerQueuedOutcome(makeResult({ delivery: 'queued', reason: 'still_busy' }))
    ).toEqual({ tone: 'info', message: '节点仍在工作，消息已排队' })
    expect(describeSteerQueuedOutcome(makeResult({ status: 'already_delivering' }))).toEqual({
      tone: 'info',
      message: '消息正在投递中，请稍候',
    })
    expect(describeSteerQueuedOutcome(makeResult({ status: 'not_queued' }))).toEqual({
      tone: 'info',
      message: '消息已不在队列中',
    })
    expect(describeSteerQueuedOutcome(makeResult({ delivery: 'failed' }))).toEqual({
      tone: 'error',
      message: '插话失败，请重试',
    })
  })
})

describe('ChatTimeline queued-prompt steer button', () => {
  it('shows the Zap action only for steerable queued echoes', () => {
    const html = renderEchoes([makeEcho()], 'n-visible')
    expect(html).toContain('data-testid="echo-steer-queued"')
    expect(html).toContain('aria-label="立即插话"')
    expect(html).toContain('title="立即插话"')
    expect(html).toContain('>已排队</span>')

    const hidden: Array<[string, LocalChatEcho[]]> = [
      ['still_busy', [makeEcho({ queued_reason: 'still_busy' })]],
      ['no message_id', [makeEcho({ message_id: undefined })]],
      ['sending', [makeEcho({ status: 'sending' })]],
      ['pending_sync', [makeEcho({ status: 'pending_sync' })]],
    ]
    for (const [, echoes] of hidden) {
      expect(renderEchoes(echoes, 'n-hidden')).not.toContain('echo-steer-queued')
    }
    expect(renderEchoes([makeEcho()])).not.toContain('echo-steer-queued')
  })

  it('calls steerQueuedMessage once on double-click and shows a disabled spinner in flight', async () => {
    const nodeId = 'n-double'
    const echo = seedQueuedEcho(nodeId)
    let release: (result: SteerQueuedResult) => void = () => undefined
    harness.api.steerQueuedMessage.mockImplementation(
      () =>
        new Promise<SteerQueuedResult>((resolve) => {
          release = resolve
        })
    )
    const view = mountNode(nodeId)
    const click = harness.clicks.get('echo-steer-queued')
    expect(click).toBeDefined()
    click?.()
    expect(harness.disabled.get('echo-steer-queued')).toBe(true)
    expect(view.html()).toContain('animate-spin')
    click?.()
    expect(harness.api.steerQueuedMessage).toHaveBeenCalledExactlyOnceWith({
      messageId: echo.message_id,
    })

    release(makeResult({ node_id: nodeId, message_id: echo.message_id!, interrupt: 'steered' }))
    await flush()
    expect(getNodeChatState(nodeId).echoes[0]?.status).toBe('pending_sync')
    expect(harness.toast.success).toHaveBeenCalledExactlyOnceWith('已注入当前回合')
    expect(view.html()).not.toContain('echo-steer-queued')
    expect(bubbleCount(view.html())).toBe(1)
  })

  it('keeps the echo queued with the updated reason when a steer lands in the CLI queue', async () => {
    const nodeId = 'n-steer-busy'
    const echo = seedQueuedEcho(nodeId)
    harness.api.steerQueuedMessage.mockResolvedValue(
      makeResult({
        node_id: nodeId,
        message_id: echo.message_id!,
        delivery: 'queued',
        reason: 'still_busy',
      })
    )
    const view = mountNode(nodeId)
    harness.clicks.get('echo-steer-queued')?.()
    await flush()

    expect(getNodeChatState(nodeId).echoes[0]).toMatchObject({
      status: 'queued',
      message_id: echo.message_id,
      queued_reason: 'still_busy',
    })
    expect(harness.toast.info).toHaveBeenCalledExactlyOnceWith('节点仍在工作，消息已排队')
    expect(view.html()).not.toContain('echo-steer-queued')
    expect(bubbleCount(view.html())).toBe(1)
  })

  it('shows an honest toast and never duplicates the bubble for non-steered or failed outcomes', async () => {
    const cases: Array<[string, Partial<SteerQueuedResult> | Error, 'info' | 'error', string]> = [
      ['already', { status: 'already_delivering' }, 'info', '消息正在投递中，请稍候'],
      ['not-queued', { status: 'not_queued' }, 'info', '消息已不在队列中'],
      ['failed', { status: 'steered', delivery: 'failed' }, 'error', '插话失败，请重试'],
      ['reject', new Error('ipc down'), 'error', DELIVERY_REQUEST_FAILED],
    ]
    for (const [tag, outcome, tone, message] of cases) {
      vi.clearAllMocks()
      harness.clicks.clear()
      hookRuntime.reset()
      const nodeId = `n-outcome-${tag}`
      const echo = seedQueuedEcho(nodeId)
      if (outcome instanceof Error) {
        harness.api.steerQueuedMessage.mockRejectedValueOnce(outcome)
      } else {
        harness.api.steerQueuedMessage.mockResolvedValueOnce(
          makeResult({ node_id: nodeId, message_id: echo.message_id!, ...outcome })
        )
      }
      const view = mountNode(nodeId)
      harness.clicks.get('echo-steer-queued')?.()
      await flush()

      expect(harness.toast[tone]).toHaveBeenCalledExactlyOnceWith(message)
      expect(harness.toast.success).not.toHaveBeenCalled()
      expect(getNodeChatState(nodeId).echoes).toHaveLength(1)
      expect(getNodeChatState(nodeId).echoes[0]).toMatchObject({
        local_id: echo.local_id,
        status: 'queued',
      })
      expect(bubbleCount(view.html())).toBe(1)
    }
  })
})
