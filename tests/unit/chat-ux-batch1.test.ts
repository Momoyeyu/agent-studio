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
  resolveComposerAction,
  resolveComposerPlaceholder,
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

describe('composer send while running with separate interrupt button', () => {
  const idle = {
    isLive: true,
    isRunning: false,
    interactionPending: false,
    sending: false,
    hasContent: false,
  }

  it('disables send when empty and enables it once text or an attachment exists', () => {
    expect(resolveComposerAction(idle)).toEqual({
      disabled: true,
      label: '发送',
      showRunningDot: false,
      canInterrupt: false,
      showSend: true,
    })
    expect(resolveComposerAction({ ...idle, hasContent: true })).toEqual({
      disabled: false,
      label: '发送',
      showRunningDot: false,
      canInterrupt: false,
      showSend: true,
    })
  })

  it('keeps send enabled while running so messages queue, with a separate interrupt button', () => {
    const runningEmpty = resolveComposerAction({ ...idle, isRunning: true })
    expect(runningEmpty).toEqual({
      disabled: true,
      label: '发送',
      showRunningDot: true,
      canInterrupt: true,
      showSend: false,
    })

    const runningWithDraft = resolveComposerAction({ ...idle, isRunning: true, hasContent: true })
    expect(runningWithDraft).toEqual({
      disabled: false,
      label: '发送',
      showRunningDot: true,
      canInterrupt: true,
      showSend: true,
    })

    expect(
      resolveComposerAction({ ...idle, isRunning: true, hasContent: true, sending: true })
    ).toMatchObject({ disabled: true, canInterrupt: true, showSend: true })
  })

  it('disables send and hides interrupt when a takeover interaction is pending or node is stopped', () => {
    const waiting = resolveComposerAction({
      ...idle,
      isRunning: true,
      interactionPending: true,
      hasContent: true,
    })
    expect(waiting).toMatchObject({ disabled: true, canInterrupt: false, showRunningDot: false })

    const stopped = resolveComposerAction({ ...idle, isLive: false, hasContent: true })
    expect(stopped).toMatchObject({ disabled: true, canInterrupt: false })
  })

  it('mentions queuing in the placeholder only while the node is running', () => {
    const base = { nodeName: 'Worker', isLive: true, isRunning: false, interactionPending: false }
    expect(resolveComposerPlaceholder(base)).toContain('Enter 发送')
    expect(resolveComposerPlaceholder({ ...base, isRunning: true })).toContain('发送后排队执行')
    expect(resolveComposerPlaceholder({ ...base, isRunning: true, interactionPending: true })).toBe(
      'Agent 正在等待确认，请在上方终端中按键选择'
    )
    expect(resolveComposerPlaceholder({ ...base, isLive: false })).toBe('节点未在运行')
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
