import { createElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UnconfirmedUserMessage } from '../../src/renderer/src/unconfirmed-messages.ts'

const hookRuntime = vi.hoisted(() => {
  interface Slot {
    kind: string
    deps?: readonly unknown[]
    value?: unknown
    cleanup?: (() => void) | undefined
  }
  let slots: Slot[] = []
  let cursor = 0
  let rerender: (() => void) | null = null
  const sameDeps = (a?: readonly unknown[], b?: readonly unknown[]) =>
    Boolean(a && b && a.length === b.length && a.every((item, i) => Object.is(item, b[i])))
  return {
    reset: () => {
      for (const slot of slots) if (typeof slot?.cleanup === 'function') slot.cleanup()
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
    useCallback: <T>(fn: T, deps?: readonly unknown[]): T => {
      const index = cursor++
      const prev = slots[index]
      if (prev && prev.kind === 'callback' && sameDeps(prev.deps, deps)) return prev.value as T
      slots[index] = { kind: 'callback', deps, value: fn }
      return fn
    },
    useEffect: (effect: () => undefined | (() => void), deps?: readonly unknown[]) => {
      const index = cursor++
      const prev = slots[index]
      if (prev && prev.kind === 'effect' && sameDeps(prev.deps, deps)) return
      if (prev && typeof prev.cleanup === 'function') prev.cleanup()
      slots[index] = { kind: 'effect', deps, cleanup: effect() }
    },
  }
})

const harness = vi.hoisted(() => ({
  clicks: new Map<string, () => void>(),
  disabled: new Map<string, boolean>(),
  eventListeners: new Set<(event: Record<string, unknown>) => void>(),
  reconnectListeners: new Set<() => void>(),
  toast: { info: vi.fn(), error: vi.fn(), success: vi.fn(), dismiss: vi.fn() },
  api: {
    listUnconfirmedMessages: vi.fn(),
    resendMessage: vi.fn(),
    dismissMessage: vi.fn(),
    onEvent: vi.fn(),
  },
}))

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useState: hookRuntime.useState,
  useRef: hookRuntime.useRef,
  useEffect: hookRuntime.useEffect,
  useCallback: hookRuntime.useCallback,
}))
vi.mock('../../src/renderer/src/api.ts', () => ({ api: harness.api }))
vi.mock('../../src/renderer/src/bridge/runtime.ts', () => ({
  onKernelReconnect: (listener: () => void) => {
    harness.reconnectListeners.add(listener)
    return () => {
      harness.reconnectListeners.delete(listener)
    }
  },
}))
vi.mock('@/ui', () => ({
  useToast: () => harness.toast,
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
      },
      props.children as ReactNode
    )
  },
}))

const { ComposerUnconfirmedNotice } = await vi.importActual<{
  ComposerUnconfirmedNotice: (props: { nodeId: string }) => ReactElement | null
}>('../../src/renderer/src/components/chat/ComposerUnconfirmedNotice.tsx')

const NOTICE_TESTID = 'data-testid="composer-unconfirmed-notice"'
const RESEND_ID = 'composer-unconfirmed-resend'
const DISMISS_ID = 'composer-unconfirmed-dismiss'

const makeRow = (overrides: Partial<UnconfirmedUserMessage> = {}): UnconfirmedUserMessage => ({
  message_id: 'm-1',
  task_id: 't-1',
  node_id: 'n-1',
  body: '帮我重构登录模块',
  reason: 'not_in_session_log',
  created_at: 1_700_000_000_000,
  ...overrides,
})

const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

const emitEvent = (event: Record<string, unknown>) => {
  for (const listener of harness.eventListeners) listener(event)
}

const mountNotice = async (rows: UnconfirmedUserMessage[], nodeId = 'n-1') => {
  harness.api.listUnconfirmedMessages.mockResolvedValue(rows)
  const view = { html: '' }
  let renders = 0
  const renderOnce = () => {
    renders += 1
    if (renders > 50) throw new Error('runaway re-render loop in ComposerUnconfirmedNotice')
    hookRuntime.beginRender()
    view.html = renderToStaticMarkup(createElement(ComposerUnconfirmedNotice, { nodeId }))
    return view.html
  }
  hookRuntime.bindRerender(renderOnce)
  renderOnce()
  await flush()
  return view
}

beforeEach(() => {
  hookRuntime.reset()
  harness.clicks.clear()
  harness.disabled.clear()
  harness.eventListeners.clear()
  harness.reconnectListeners.clear()
  harness.toast.info.mockReset()
  harness.toast.error.mockReset()
  harness.toast.success.mockReset()
  harness.api.listUnconfirmedMessages.mockReset()
  harness.api.resendMessage.mockReset()
  harness.api.dismissMessage.mockReset()
  harness.api.onEvent.mockReset()
  harness.api.onEvent.mockImplementation((listener: (event: Record<string, unknown>) => void) => {
    harness.eventListeners.add(listener)
    return () => {
      harness.eventListeners.delete(listener)
    }
  })
  harness.api.dismissMessage.mockResolvedValue({ ok: true })
})

afterEach(() => {
  hookRuntime.reset()
})

describe('ComposerUnconfirmedNotice silent-loss visibility', () => {
  it('renders an icon-only one-line card for not_in_session_log and kernel_restart', async () => {
    const notInLog = await mountNotice([makeRow({ reason: 'not_in_session_log' })])
    expect(notInLog.html).toContain(NOTICE_TESTID)
    expect(notInLog.html).toContain('role="status"')
    expect(notInLog.html).toContain('未送达 Agent')
    expect(notInLog.html).toContain('帮我重构登录模块')
    expect(notInLog.html).toContain('aria-label="重新发送"')
    expect(notInLog.html).toContain('aria-label="忽略"')

    hookRuntime.reset()
    harness.clicks.clear()
    const restarted = await mountNotice([
      makeRow({ message_id: 'm-2', reason: 'kernel_restart', body: '继续之前的任务' }),
    ])
    expect(restarted.html).toContain(NOTICE_TESTID)
    expect(restarted.html).toContain('重启中断，未送达')
    expect(restarted.html).toContain('继续之前的任务')
  })

  it('does not render a card for write-time failure reasons already surfaced inline', async () => {
    const view = await mountNotice([
      makeRow({ message_id: 'm-typing', reason: 'user_typing' }),
      makeRow({ message_id: 'm-pasted', reason: 'pasted_before_blocker' }),
      makeRow({ message_id: 'm-blocked', reason: 'interaction_blocked' }),
      makeRow({ message_id: 'm-null', reason: null }),
    ])
    expect(view.html).not.toContain(NOTICE_TESTID)
    expect(view.html).toBe('')
  })

  it('shows the oldest silent-loss row first and counts the remaining ones', async () => {
    const view = await mountNotice([
      makeRow({ message_id: 'm-old', body: '最早的一条', created_at: 10 }),
      makeRow({ message_id: 'm-new', body: '较晚的一条', created_at: 20 }),
    ])
    expect(view.html).toContain('最早的一条')
    expect(view.html).not.toContain('较晚的一条')
    expect(view.html).toContain('（还有 1 条）')
  })
})

describe('ComposerUnconfirmedNotice explicit-click actions', () => {
  it('never re-sends or dismisses automatically on mount or on a messages event', async () => {
    await mountNotice([makeRow()])
    emitEvent({ type: 'messages', task_id: 't-1', node_id: 'n-1' })
    emitEvent({ type: 'messages', task_id: 't-1' })
    await flush()

    expect(harness.api.listUnconfirmedMessages).toHaveBeenCalledTimes(3)
    expect(harness.api.resendMessage).not.toHaveBeenCalled()
    expect(harness.api.dismissMessage).not.toHaveBeenCalled()
  })

  it('clicking Re-send calls message.resend once and clears the card on success', async () => {
    harness.api.resendMessage.mockResolvedValue({
      node_id: 'n-1',
      name: 'Worker',
      delivery: 'delivered',
    })
    const view = await mountNotice([makeRow({ message_id: 'm-42' })])
    expect(view.html).toContain(NOTICE_TESTID)
    // After a successful resend the row is no longer delivery='failed', so the re-query is empty.
    harness.api.listUnconfirmedMessages.mockResolvedValue([])

    harness.clicks.get(RESEND_ID)?.()
    await flush()

    expect(harness.api.resendMessage).toHaveBeenCalledTimes(1)
    expect(harness.api.resendMessage).toHaveBeenCalledWith('m-42')
    expect(harness.toast.success).toHaveBeenCalledWith('已重新发送')
    expect(harness.api.dismissMessage).not.toHaveBeenCalled()
    expect(view.html).not.toContain(NOTICE_TESTID)
  })

  it('reports queued and failed resend outcomes honestly without claiming delivery', async () => {
    harness.api.resendMessage.mockResolvedValueOnce({
      node_id: 'n-1',
      name: 'Worker',
      delivery: 'queued',
      reason: 'still_busy',
    })
    await mountNotice([makeRow({ message_id: 'm-queued' })])
    harness.clicks.get(RESEND_ID)?.()
    await flush()
    expect(harness.toast.info).toHaveBeenCalledWith('节点仍在工作，消息已排队')
    expect(harness.toast.success).not.toHaveBeenCalled()

    hookRuntime.reset()
    harness.clicks.clear()
    harness.toast.info.mockReset()
    harness.api.resendMessage.mockResolvedValueOnce({
      node_id: 'n-1',
      name: 'Worker',
      delivery: 'failed',
      reason: 'interaction_blocked',
    })
    const failed = await mountNotice([makeRow({ message_id: 'm-failed' })])
    harness.clicks.get(RESEND_ID)?.()
    await flush()
    expect(harness.toast.error).toHaveBeenCalledWith('终端正在等待确认，请先在终端处理后再发送')
    expect(harness.toast.success).not.toHaveBeenCalled()
    expect(failed.html).toContain(NOTICE_TESTID)
  })

  it('ignores late actions after switching to another composer, including the old refresh', async () => {
    let finish!: () => void
    harness.api.resendMessage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ node_id: 'n-1', name: 'First', delivery: 'delivered' })
        })
    )
    await mountNotice([makeRow({ message_id: 'old' })])
    harness.clicks.get(RESEND_ID)?.()
    hookRuntime.reset()
    const view = await mountNotice(
      [makeRow({ node_id: 'n-2', message_id: 'new', body: '第二条' })],
      'n-2'
    )
    finish()
    await flush()
    expect(view.html).toContain('第二条')
    expect(harness.api.listUnconfirmedMessages).toHaveBeenLastCalledWith({ nodeId: 'n-2' })
    expect(harness.toast.success).not.toHaveBeenCalled()
  })

  it('does not resurrect a dismissed message from an earlier pending refresh', async () => {
    const row = makeRow({ message_id: 'old' })
    const view = await mountNotice([row])
    let finish!: () => void
    harness.api.listUnconfirmedMessages.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve([row])
        })
    )
    emitEvent({ type: 'messages', task_id: 't-1', node_id: 'n-1' })
    harness.clicks.get(DISMISS_ID)?.()
    await flush()
    finish()
    await flush()
    expect(view.html).not.toContain(NOTICE_TESTID)
  })

  it('clicking Dismiss calls message.dismiss and clears the card without marking anything delivered', async () => {
    const view = await mountNotice([makeRow({ message_id: 'm-7' })])
    harness.api.listUnconfirmedMessages.mockClear()
    expect(view.html).toContain(NOTICE_TESTID)

    harness.clicks.get(DISMISS_ID)?.()
    await flush()

    expect(harness.api.dismissMessage).toHaveBeenCalledTimes(1)
    expect(harness.api.dismissMessage).toHaveBeenCalledWith('m-7')
    expect(view.html).not.toContain(NOTICE_TESTID)
    expect(harness.api.resendMessage).not.toHaveBeenCalled()
    expect(harness.toast.success).not.toHaveBeenCalled()
  })
})

describe('ComposerUnconfirmedNotice messages event routing', () => {
  it('re-queries for task-wide and matching-node events, and ignores another node', async () => {
    await mountNotice([])
    expect(harness.api.listUnconfirmedMessages).toHaveBeenCalledTimes(1)
    expect(harness.api.listUnconfirmedMessages).toHaveBeenLastCalledWith({ nodeId: 'n-1' })

    emitEvent({ type: 'messages', task_id: 't-1', node_id: 'n-2' })
    await flush()
    expect(harness.api.listUnconfirmedMessages).toHaveBeenCalledTimes(1)

    emitEvent({ type: 'reports', task_id: 't-1' })
    await flush()
    expect(harness.api.listUnconfirmedMessages).toHaveBeenCalledTimes(1)

    emitEvent({ type: 'messages', task_id: 't-1' })
    await flush()
    expect(harness.api.listUnconfirmedMessages).toHaveBeenCalledTimes(2)

    emitEvent({ type: 'messages', task_id: 't-1', node_id: 'n-1' })
    await flush()
    expect(harness.api.listUnconfirmedMessages).toHaveBeenCalledTimes(3)
  })

  it('surfaces a card that arrives via a messages event after an empty mount', async () => {
    const view = await mountNotice([])
    expect(view.html).not.toContain(NOTICE_TESTID)

    harness.api.listUnconfirmedMessages.mockResolvedValue([makeRow({ message_id: 'm-late' })])
    emitEvent({ type: 'messages', task_id: 't-1', node_id: 'n-1' })
    await flush()

    expect(view.html).toContain(NOTICE_TESTID)
    expect(harness.api.resendMessage).not.toHaveBeenCalled()
  })
})
