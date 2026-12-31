import { beforeEach, describe, expect, it, vi } from 'vitest'
import { buildExternalDraftDispatch } from '../../src/renderer/src/components/chat/composer-editor-bindings.ts'
import type {
  ComposerCaret,
  ComposerEditorHandle,
} from '../../src/renderer/src/components/chat/composer-handle.ts'
import { createVoiceInputController } from '../../src/renderer/src/components/chat/voice-input-controller.ts'
import { setChatDraft } from '../../src/renderer/src/store-chat.ts'
import type { AgentNode, CommandPreset, MessageDeliveryResult } from '../../src/shared/types.ts'
import {
  createHeadlessComposer,
  type HeadlessComposerOptions,
} from './helpers/cm-headless-editor.ts'
import { createHostOrderedVoiceBridge } from './helpers/voice-bridge-fake.ts'

type VoiceSessionRegistry = {
  registerVoiceSession: (
    nodeId: string,
    registration: { getPhase: () => string; toggle: () => void; discard: () => void }
  ) => () => void
  discardVoiceSession: (nodeId: string) => void
  isVoiceSessionActive: (nodeId: string) => boolean
}
type ComposerActionsHook = (options: {
  node: AgentNode
  preset: CommandPreset | undefined
  projectRootDir: string | null
  disabled: boolean
  composerRef: { current: ComposerEditorHandle | null }
}) => { send: () => Promise<void>; sendNow: () => Promise<void> }

// Loaded dynamically with explicit generics (repo pattern): these modules import '@/ui', which the
// node typecheck project intentionally does not alias (JSX UI lives in the web project).
const { registerVoiceSession, discardVoiceSession, isVoiceSessionActive } =
  await vi.importActual<VoiceSessionRegistry>(
    '../../src/renderer/src/components/chat/use-voice-input.ts'
  )
const { useChatComposerActions } = await vi.importActual<{
  useChatComposerActions: ComposerActionsHook
}>('../../src/renderer/src/components/chat/use-chat-composer-actions.ts')

const mocks = vi.hoisted(() => ({
  toast: { info: vi.fn(), error: vi.fn(), success: vi.fn(), warning: vi.fn() },
  sendMessage: vi.fn(
    async (input: { targets: string[] }): Promise<MessageDeliveryResult[]> =>
      input.targets.map((node_id) => ({ node_id, name: node_id, delivery: 'delivered' }))
  ),
}))

vi.mock('@/ui', () => ({
  useToast: () => mocks.toast,
}))
vi.mock('../../src/renderer/src/api.ts', () => ({
  api: { sendMessage: mocks.sendMessage, platform: 'macos' },
}))

const flushMicrotasks = () => new Promise<void>((resolve) => setImmediate(resolve))

const mountVoiceComposer = (nodeId: string, initialDoc: string) => {
  const unregisterRef: { current: (() => void) | null } = { current: null }
  const headlessOptions: HeadlessComposerOptions = {
    nodeId,
    doc: initialDoc,
    isActiveVoiceSession: () => isVoiceSessionActive(nodeId),
    onUserRemovePreview: () => discardVoiceSession(nodeId),
  }
  const headless = createHeadlessComposer(headlessOptions)
  const savedCaret: ComposerCaret = { nodeId, pos: 1 }
  headless.setCaret(1)
  const { bridge } = createHostOrderedVoiceBridge({ transcript: '最终转写' })
  const controller = createVoiceInputController<ComposerCaret>({
    bridge,
    isDisabled: () => false,
    captureCaret: () => savedCaret,
    setPartialText: (text, caret) => headless.voice.updatePreview(text, caret),
    insertTranscript: (text, caret, raw) => headless.voice.commitPreview(text, caret, raw),
    toast: mocks.toast,
    clearRevert: vi.fn(),
  })
  controller.mount()
  unregisterRef.current = registerVoiceSession(nodeId, {
    getPhase: () => controller.getSnapshot().phase,
    toggle: () => controller.toggle(),
    discard: () => controller.discard(),
  })
  const settle = async () => {
    for (let i = 0; i < 6; i += 1) await flushMicrotasks()
  }
  return {
    headless,
    controller,
    savedCaret,
    phase: () => controller.getSnapshot().phase,
    toggle: async () => {
      controller.toggle()
      await settle()
    },
    toggleAndWaitStop: async () => {
      controller.toggle()
      await settle()
    },
    dispose: () => {
      unregisterRef.current?.()
      controller.dispose()
    },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('D1a: send gating follows voice phase (not provisional preview presence)', () => {
  it('blocks Enter and Send-now during recording/transcription with no preview, then unblocks at idle', async () => {
    const c = mountVoiceComposer('n-phase', '前后')
    c.headless.setCaret(1)
    c.controller.toggle()
    await flushMicrotasks()
    expect(c.phase()).toBe('recording')
    expect(isVoiceSessionActive('n-phase')).toBe(true)
    expect(c.headless.hasPreview()).toBe(false)
    c.headless.pressEnter()
    c.headless.pressEnter({ metaKey: true })
    expect(c.headless.onSend).not.toHaveBeenCalled()
    expect(c.headless.onSendNow).not.toHaveBeenCalled()
    expect(c.headless.onVoiceBlocked).toHaveBeenCalledTimes(2)
    c.headless.pressEnter({ shiftKey: true })
    expect(c.headless.text()).toBe('前\n后')
    await c.toggleAndWaitStop()
    expect(c.phase()).toBe('idle')
    c.headless.setCaret(c.headless.text().length)
    c.headless.pressEnter()
    c.headless.pressEnter({ metaKey: true })
    expect(c.headless.onSend).toHaveBeenCalledOnce()
    expect(c.headless.onSendNow).toHaveBeenCalledOnce()
    c.dispose()
  })

  it('blocks toolbar send/send-now on phase alone and still honours a live preview while idle', async () => {
    const nodeId = 'n-actions'
    const c = mountVoiceComposer(nodeId, '草稿')
    // Reflect published editor content in the chat store (read by the real send path).
    setChatDraft(nodeId, '草稿')
    const actions = useChatComposerActions({
      node: { id: nodeId, task_id: 't-1' } as Parameters<typeof useChatComposerActions>[0]['node'],
      preset: undefined,
      projectRootDir: null,
      disabled: false,
      composerRef: {
        current: { hasVoicePartial: () => c.headless.handle.hasVoicePartial() } as never,
      },
    })
    c.controller.toggle()
    await flushMicrotasks()
    expect(isVoiceSessionActive(nodeId)).toBe(true)
    await actions.send()
    await actions.sendNow()
    expect(mocks.sendMessage).not.toHaveBeenCalled()
    expect(mocks.toast.info).toHaveBeenCalledWith('语音转写中，完成后再发送', {
      replaceKey: 'voice-partial',
    })
    c.controller.discard()
    c.headless.voice.updatePreview('未提交', c.savedCaret)
    expect(isVoiceSessionActive(nodeId)).toBe(false)
    expect(c.headless.handle.hasVoicePartial()).toBe(true)
    await actions.send()
    expect(mocks.sendMessage).not.toHaveBeenCalled()
    c.headless.voice.clearPreview()
    await actions.send()
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1)
    c.dispose()
  })
})

describe('D1b: user preview dismissal drops dictation; external draft re-render keeps it', () => {
  it('discards the session when Backspace dismisses a preview at its end (text untouched, stop ignored)', async () => {
    const c = mountVoiceComposer('n-dismiss', '前后')
    await c.toggle()
    expect(c.phase()).toBe('recording')
    c.headless.voice.updatePreview('临时', c.savedCaret)
    c.headless.setCaret(1)
    expect(c.headless.hasPreview()).toBe(true)
    expect(c.headless.backspaceAtPreview()).toBe(true)
    expect(c.headless.onUserRemovePreview).toHaveBeenCalledOnce()
    expect(c.phase()).toBe('idle')
    expect(isVoiceSessionActive('n-dismiss')).toBe(false)
    await c.toggleAndWaitStop()
    expect(c.headless.text()).toBe('前后')
    expect(c.headless.hasPreview()).toBe(false)
    c.dispose()
  })

  it('keeps dictation alive across an external draft sync (preview clears without discard) and commits', async () => {
    const c = mountVoiceComposer('n-rerender', '旧草稿')
    await c.toggle()
    c.headless.voice.updatePreview('临时', c.savedCaret)
    expect(c.headless.hasPreview()).toBe(true)
    const dispatchSpec = buildExternalDraftDispatch(
      { doc: '旧草稿', length: 3, hasFocus: false },
      '恢复草稿'
    )
    expect(dispatchSpec).not.toBeNull()
    if (dispatchSpec) c.headless.rawView.dispatch(dispatchSpec)
    expect(c.headless.hasPreview()).toBe(false)
    expect(c.headless.onUserRemovePreview).not.toHaveBeenCalled()
    expect(c.phase()).toBe('recording')
    await c.toggleAndWaitStop()
    expect(c.phase()).toBe('idle')
    expect(c.headless.text()).toContain('最终转写')
    c.dispose()
  })
})

describe('D1c: IME composition defers voice writes and settles on compositionend or blur', () => {
  it('replays a commit that landed mid-composition on compositionend (overriding later clears/partials)', () => {
    const h = createHeadlessComposer({ nodeId: 'n-ime-end', doc: '前后' })
    const caret: ComposerCaret = { nodeId: 'n-ime-end', pos: 1 }
    h.startComposition()
    h.voice.updatePreview('临时', caret)
    h.voice.commitPreview('最终', caret)
    h.voice.updatePreview('晚到', caret)
    h.voice.clearPreview()
    expect(h.hasPreview()).toBe(false)
    expect(h.text()).toBe('前后')
    expect(h.published).toEqual([])
    h.endComposition()
    expect(h.text()).toBe('前最终后')
    expect(h.published.at(-1)).toBe('前最终后')
  })

  it('does not lose a committed transcript when composition ends via blur', () => {
    const h = createHeadlessComposer({ nodeId: 'n-ime-blur', doc: 'AB' })
    const caret: ComposerCaret = { nodeId: 'n-ime-blur', pos: 1 }
    h.startComposition()
    h.voice.updatePreview('临时', caret)
    h.voice.commitPreview('你好', caret)
    expect(h.text()).toBe('AB')
    h.blur()
    expect(h.text()).toBe('A你好B')
    expect(h.ime.composing).toBe(false)
  })
})
