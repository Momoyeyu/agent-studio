/// <reference path="../../src/renderer/src/env.d.ts" />
import { beforeEach, describe, expect, it, vi } from 'vitest'

const harness = vi.hoisted(() => {
  let getSnapshot: (() => unknown) | null = null
  const persisted: Record<string, unknown> = { default_node_view: 'terminal' }
  const api = {
    getUiSettings: vi.fn(async () => persisted),
    updateUiSettings: vi.fn(async (patch: Record<string, unknown>) => {
      Object.assign(persisted, patch)
      return persisted
    }),
    getNodeView: vi.fn(),
    setNodeView: vi.fn(),
  }
  return {
    api,
    persisted,
    useSyncExternalStore: (_sub: (listener: () => void) => () => void, get: () => unknown) => {
      getSnapshot = get
      return get()
    },
    useCallback: <T>(fn: T) => fn,
    readSnapshot() {
      return getSnapshot?.()
    },
  }
})

vi.mock('react', () => ({
  useCallback: harness.useCallback,
  useEffect: () => undefined,
  useSyncExternalStore: harness.useSyncExternalStore,
}))

vi.mock('../../src/renderer/src/api.ts', () => ({ api: harness.api }))

import { StudioDb } from '../../src/kernel/db.ts'
import { getUiSettings, updateUiSettings } from '../../src/kernel/ui-settings.ts'
import { parseSystemDelivery } from '../../src/renderer/src/components/chat/chat-system.ts'
import {
  hasOpenChatOverlay,
  resolveComposerAction,
  resolveComposerPlaceholder,
  shouldInterruptOnEscape,
} from '../../src/renderer/src/components/chat/composer-action.ts'
import {
  isViewToggleShortcut,
  nextNodeView,
  useNodeView,
} from '../../src/renderer/src/node-view-store.ts'
import type { UiSettings } from '../../src/shared/ui-settings.ts'

describe('global node view mode', () => {
  beforeEach(() => {
    harness.persisted.default_node_view = 'terminal'
    vi.clearAllMocks()
  })

  it('persists view switches to ui_settings.default_node_view and never touches node_views RPC', async () => {
    const nodeA = useNodeView()
    expect(nodeA.view).toBe('terminal')

    await nodeA.setView('chat')
    expect(harness.api.updateUiSettings).toHaveBeenCalledWith({ default_node_view: 'chat' })
    expect(harness.persisted.default_node_view).toBe('chat')
    expect(harness.api.getNodeView).not.toHaveBeenCalled()
    expect(harness.api.setNodeView).not.toHaveBeenCalled()

    // Switching to another node reads the same global setting rather than snapping back to terminal.
    const nodeB = useNodeView()
    expect(nodeB.view).toBe('chat')
    expect((harness.readSnapshot() as { settings: UiSettings }).settings.default_node_view).toBe(
      'chat'
    )

    await nodeB.setView('terminal')
    expect(useNodeView().view).toBe('terminal')
  })

  it('round-trips default_node_view through kernel app_settings', () => {
    const db = new StudioDb(':memory:')
    try {
      expect(getUiSettings(db).default_node_view).toBe('terminal')
      updateUiSettings(db, { default_node_view: 'chat' })
      expect(getUiSettings(db).default_node_view).toBe('chat')
      const row = db.prepare("SELECT value FROM app_settings WHERE key = 'ui'").get() as {
        value: string
      }
      expect(JSON.parse(row.value).default_node_view).toBe('chat')
    } finally {
      db.close()
    }
  })

  it('toggles chat and terminal via Cmd/Ctrl+Shift+J only', () => {
    expect(nextNodeView('terminal')).toBe('chat')
    expect(nextNodeView('chat')).toBe('terminal')
    const base = {
      key: 'J',
      code: 'KeyJ',
      metaKey: true,
      ctrlKey: false,
      shiftKey: true,
      altKey: false,
    }
    expect(isViewToggleShortcut(base)).toBe(true)
    expect(isViewToggleShortcut({ ...base, metaKey: false, ctrlKey: true })).toBe(true)
    expect(isViewToggleShortcut({ ...base, shiftKey: false })).toBe(false)
    expect(isViewToggleShortcut({ ...base, altKey: true })).toBe(false)
    expect(isViewToggleShortcut({ ...base, code: 'KeyK', key: 'k' })).toBe(false)
  })
})

describe('composer single primary action button', () => {
  const idle = {
    isLive: true,
    isRunning: false,
    interactionPending: false,
    sending: false,
    hasContent: false,
  }

  it('resolves a single primary action for idle empty and idle with content', () => {
    const hiddenSendNow = {
      visible: false,
      mode: 'interrupt',
      tooltip: '中断并发送（Ctrl+Enter）',
    }
    expect(resolveComposerAction(idle)).toEqual({
      primaryAction: 'disabled',
      tooltip: '发送',
      showRunningDot: false,
      sendNow: hiddenSendNow,
    })
    expect(resolveComposerAction({ ...idle, hasContent: true })).toEqual({
      primaryAction: 'send',
      tooltip: '发送（Enter）',
      showRunningDot: false,
      sendNow: hiddenSendNow,
    })
  })

  it('switches the same button between interrupt (running empty) and send (running with draft)', () => {
    const hiddenSendNow = {
      visible: false,
      mode: 'interrupt',
      tooltip: '中断并发送（Ctrl+Enter）',
    }
    expect(resolveComposerAction({ ...idle, isRunning: true })).toEqual({
      primaryAction: 'interrupt',
      tooltip: '中断当前回合 (Esc)',
      showRunningDot: true,
      sendNow: hiddenSendNow,
    })
    expect(resolveComposerAction({ ...idle, isRunning: true, hasContent: true })).toEqual({
      primaryAction: 'send',
      tooltip: '发送（Enter）· Esc 中断当前回合',
      showRunningDot: true,
      sendNow: { ...hiddenSendNow, visible: true },
    })
    expect(
      resolveComposerAction({ ...idle, isRunning: true, hasContent: true, sending: true })
    ).toEqual({
      primaryAction: 'disabled',
      tooltip: '发送',
      showRunningDot: true,
      sendNow: hiddenSendNow,
    })
  })

  it('disables the button when a takeover interaction is pending or the node is stopped', () => {
    const hiddenSendNow = {
      visible: false,
      mode: 'interrupt',
      tooltip: '中断并发送（Ctrl+Enter）',
    }
    expect(resolveComposerAction({ ...idle, isRunning: true, interactionPending: true })).toEqual({
      primaryAction: 'disabled',
      tooltip: '发送',
      showRunningDot: false,
      sendNow: hiddenSendNow,
    })
    expect(
      resolveComposerAction({ ...idle, isLive: false, isRunning: true, hasContent: true })
    ).toEqual({
      primaryAction: 'disabled',
      tooltip: '发送',
      showRunningDot: false,
      sendNow: hiddenSendNow,
    })
  })

  it('keeps the placeholder concise without queue microcopy', () => {
    const base = { nodeName: 'Worker', isLive: true, interactionPending: false }
    expect(resolveComposerPlaceholder(base)).toBe('发消息给 Worker…')
    expect(resolveComposerPlaceholder({ ...base, interactionPending: true })).toBe(
      'Agent 正在等待确认，请在上方终端中按键选择'
    )
    expect(resolveComposerPlaceholder({ ...base, isLive: false })).toBe('节点未在运行')
  })
})

describe('composer Esc interrupt priority', () => {
  const runningChat = {
    isLive: true,
    isRunning: true,
    interactionPending: false,
    focusInChat: true,
    overlayOpen: false,
  }

  it('interrupts the running turn only when focus is inside ChatView with no overlays', () => {
    expect(shouldInterruptOnEscape({ key: 'Escape' }, runningChat)).toBe(true)
    expect(shouldInterruptOnEscape({ key: 'Enter' }, runningChat)).toBe(false)
    expect(shouldInterruptOnEscape({ key: 'Escape' }, { ...runningChat, focusInChat: false })).toBe(
      false
    )
    expect(shouldInterruptOnEscape({ key: 'Escape' }, { ...runningChat, isRunning: false })).toBe(
      false
    )
    expect(shouldInterruptOnEscape({ key: 'Escape' }, { ...runningChat, isLive: false })).toBe(
      false
    )
  })

  it('never interrupts while IME composition is active', () => {
    expect(
      shouldInterruptOnEscape({ key: 'Escape', isComposing: true, keyCode: 229 }, runningChat)
    ).toBe(false)
    expect(shouldInterruptOnEscape({ key: 'Escape', isComposing: true }, runningChat)).toBe(false)
    expect(shouldInterruptOnEscape({ key: 'Escape', keyCode: 229 }, runningChat)).toBe(false)
  })

  it('leaves Esc to open overlays, the @ mention popup, or a pending TUI interaction', () => {
    expect(shouldInterruptOnEscape({ key: 'Escape', defaultPrevented: true }, runningChat)).toBe(
      false
    )
    expect(shouldInterruptOnEscape({ key: 'Escape' }, { ...runningChat, overlayOpen: true })).toBe(
      false
    )
    expect(
      shouldInterruptOnEscape({ key: 'Escape' }, { ...runningChat, interactionPending: true })
    ).toBe(false)
  })

  it('detects open dialogs, menus, @ mention listbox, reports overlay, and diff drawer', () => {
    expect(hasOpenChatOverlay({ querySelector: () => null })).toBe(false)
    let seenSelector = ''
    expect(
      hasOpenChatOverlay({
        querySelector: (selector) => {
          seenSelector = selector
          return {}
        },
      })
    ).toBe(true)
    expect(seenSelector).toContain('[role="dialog"]')
    expect(seenSelector).toContain('[data-testid="chat-mention-popup"]')
    expect(seenSelector).toContain('[data-reports-mode="overlay"]')
    expect(seenSelector).toContain('aside[aria-label="代码变更审阅"]')
  })
})

describe('system delivery parsing', () => {
  it('extracts sender and body from kernel delivery system rows', () => {
    expect(parseSystemDelivery('消息投递（Release-Eng）：第一行\n第二行')).toEqual({
      sender: 'Release-Eng',
      body: '第一行\n第二行',
    })
  })

  it('leaves other system notices untouched', () => {
    expect(parseSystemDelivery('上下文已压缩')).toBeNull()
    expect(parseSystemDelivery('普通提示消息投递（没有冒号）')).toBeNull()
  })
})
