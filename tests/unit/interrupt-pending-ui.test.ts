import { createElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LocalChatEcho } from '../../src/renderer/src/components/chat/chat-echo.ts'
import {
  canInterruptPendingEcho,
  describeInterruptPendingOutcome,
  INTERRUPT_PENDING_LABEL,
  INTERRUPT_REQUEST_FAILED,
  pickNodeInterruptResult,
} from '../../src/renderer/src/components/chat/interrupt-pending.ts'
import {
  enqueueChatEcho,
  getNodeChatState,
  settleChatEcho,
} from '../../src/renderer/src/store-chat.ts'
import type { ClipboardPreviewScope } from '../../src/renderer/src/task-storage-path.ts'
import type { InterruptOutcome, NodeInterruptResult } from '../../src/shared/types.ts'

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
    interruptNode: vi.fn(),
    sendMessage: vi.fn(),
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

const SCOPE: ClipboardPreviewScope = { taskId: 't-interrupt', storageDir: null, legacyRoot: null }

const makeEcho = (overrides: Partial<LocalChatEcho> = {}): LocalChatEcho => ({
  local_id: 'local-1',
  text: 'already in the CLI queue',
  sent_at: 1_800_000_000_000,
  status: 'pending_sync',
  ...overrides,
})

const makeResult = (nodeId: string, interrupt: InterruptOutcome): NodeInterruptResult => ({
  node_id: nodeId,
  name: nodeId,
  interrupt,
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

const seedPendingSyncEcho = (nodeId: string): LocalChatEcho => {
  const localId = enqueueChatEcho(nodeId, 'already in the CLI queue')
  settleChatEcho(nodeId, localId, 'pending_sync')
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

describe('canInterruptPendingEcho and outcome copy', () => {
  it('allows interrupting only pending_sync echoes, with or without a message_id', () => {
    expect(canInterruptPendingEcho(makeEcho())).toBe(true)
    expect(canInterruptPendingEcho(makeEcho({ message_id: 'm-1' }))).toBe(true)
    expect(canInterruptPendingEcho(makeEcho({ status: 'queued', message_id: 'm-1' }))).toBe(false)
    expect(canInterruptPendingEcho(makeEcho({ status: 'sending' }))).toBe(false)
  })

  it('picks the target node result and falls back to the first entry', () => {
    const results = [makeResult('n-other', 'already_idle'), makeResult('n-target', 'interrupted')]
    expect(pickNodeInterruptResult(results, 'n-target')?.interrupt).toBe('interrupted')
    expect(pickNodeInterruptResult(results, 'n-missing')?.node_id).toBe('n-other')
    expect(pickNodeInterruptResult([], 'n-target')).toBeUndefined()
  })

  it('maps every interrupt outcome honestly without claiming a false interrupt', () => {
    const cases: Array<[InterruptOutcome, 'success' | 'info' | 'error', string]> = [
      ['interrupted', 'success', '已中断当前回合'],
      ['steered', 'success', '已中断当前回合'],
      ['already_idle', 'info', '当前回合已结束'],
      ['not_running', 'info', '当前回合已结束'],
      ['still_busy', 'error', '未能中断，节点仍在工作'],
      ['blocked', 'error', '无法中断，请检查终端'],
      ['queued', 'error', '未能中断，请检查终端'],
    ]
    for (const [outcome, tone, message] of cases) {
      expect(describeInterruptPendingOutcome(makeResult('n-1', outcome))).toEqual({ tone, message })
    }
    expect(describeInterruptPendingOutcome(undefined)).toEqual({
      tone: 'error',
      message: INTERRUPT_REQUEST_FAILED,
    })
  })
})

describe('ChatTimeline pending_sync interrupt button', () => {
  it('shows the interrupt action only for pending_sync echoes and never alongside Zap', () => {
    const html = renderEchoes([makeEcho()], 'n-visible')
    expect(html).toContain('data-testid="echo-interrupt-pending"')
    expect(html).toContain(`aria-label="${INTERRUPT_PENDING_LABEL}"`)
    expect(html).toContain(`title="${INTERRUPT_PENDING_LABEL}"`)
    expect(html).not.toContain('echo-steer-queued')

    const hidden: LocalChatEcho[][] = [
      [makeEcho({ status: 'queued', message_id: 'm-1' })],
      [makeEcho({ status: 'queued', queued_reason: 'still_busy' })],
      [makeEcho({ status: 'sending' })],
    ]
    for (const echoes of hidden) {
      expect(renderEchoes(echoes, 'n-hidden')).not.toContain('echo-interrupt-pending')
    }
    expect(renderEchoes([makeEcho()])).not.toContain('echo-interrupt-pending')

    const queuedHtml = renderEchoes([makeEcho({ status: 'queued', message_id: 'm-1' })], 'n-q')
    expect(queuedHtml).toContain('data-testid="echo-steer-queued"')
  })

  it('calls interruptNode once on double-click and never re-sends the message', async () => {
    const nodeId = 'n-double-interrupt'
    const echo = seedPendingSyncEcho(nodeId)
    let release: (results: NodeInterruptResult[]) => void = () => undefined
    harness.api.interruptNode.mockImplementation(
      () =>
        new Promise<NodeInterruptResult[]>((resolve) => {
          release = resolve
        })
    )
    const view = mountNode(nodeId)
    const click = harness.clicks.get('echo-interrupt-pending')
    expect(click).toBeDefined()
    click?.()
    expect(harness.disabled.get('echo-interrupt-pending')).toBe(true)
    expect(view.html()).toContain('animate-spin')
    click?.()
    expect(harness.api.interruptNode).toHaveBeenCalledExactlyOnceWith(SCOPE.taskId, nodeId)

    release([makeResult(nodeId, 'interrupted')])
    await flush()
    expect(harness.toast.success).toHaveBeenCalledExactlyOnceWith('已中断当前回合')
    expect(harness.disabled.get('echo-interrupt-pending')).toBe(false)
    expect(view.html()).not.toContain('animate-spin')
    expect(harness.api.sendMessage).not.toHaveBeenCalled()
    expect(harness.api.steerQueuedMessage).not.toHaveBeenCalled()
    expect(getNodeChatState(nodeId).echoes).toHaveLength(1)
    expect(getNodeChatState(nodeId).echoes[0]).toMatchObject({
      local_id: echo.local_id,
      status: 'pending_sync',
    })
    expect(bubbleCount(view.html())).toBe(1)
  })

  it('toasts honestly and always clears the spinner for every outcome and thrown errors', async () => {
    const cases: Array<
      [string, InterruptOutcome | 'empty' | Error, 'success' | 'info' | 'error', string]
    > = [
      ['interrupted', 'interrupted', 'success', '已中断当前回合'],
      ['steered', 'steered', 'success', '已中断当前回合'],
      ['idle', 'already_idle', 'info', '当前回合已结束'],
      ['not-running', 'not_running', 'info', '当前回合已结束'],
      ['still-busy', 'still_busy', 'error', '未能中断，节点仍在工作'],
      ['blocked', 'blocked', 'error', '无法中断，请检查终端'],
      ['queued', 'queued', 'error', '未能中断，请检查终端'],
      ['empty', 'empty', 'error', INTERRUPT_REQUEST_FAILED],
      ['reject', new Error('ipc down'), 'error', INTERRUPT_REQUEST_FAILED],
    ]
    for (const [tag, outcome, tone, message] of cases) {
      vi.clearAllMocks()
      harness.clicks.clear()
      hookRuntime.reset()
      const nodeId = `n-interrupt-${tag}`
      const echo = seedPendingSyncEcho(nodeId)
      if (outcome instanceof Error) {
        harness.api.interruptNode.mockRejectedValueOnce(outcome)
      } else if (outcome === 'empty') {
        harness.api.interruptNode.mockResolvedValueOnce([])
      } else {
        harness.api.interruptNode.mockResolvedValueOnce([makeResult(nodeId, outcome)])
      }
      const view = mountNode(nodeId)
      harness.clicks.get('echo-interrupt-pending')?.()
      await flush()

      expect(harness.toast[tone]).toHaveBeenCalledExactlyOnceWith(message)
      for (const other of ['success', 'info', 'error'] as const) {
        if (other !== tone) expect(harness.toast[other]).not.toHaveBeenCalled()
      }
      expect(harness.disabled.get('echo-interrupt-pending')).toBe(false)
      expect(view.html()).not.toContain('animate-spin')
      expect(harness.api.sendMessage).not.toHaveBeenCalled()
      expect(harness.api.steerQueuedMessage).not.toHaveBeenCalled()
      expect(getNodeChatState(nodeId).echoes).toHaveLength(1)
      expect(getNodeChatState(nodeId).echoes[0]).toMatchObject({
        local_id: echo.local_id,
        status: 'pending_sync',
      })
      expect(bubbleCount(view.html())).toBe(1)
    }
  })
})
