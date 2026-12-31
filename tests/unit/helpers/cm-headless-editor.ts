import { history, redo, undo } from '@codemirror/commands'
import { EditorState, type Extension, type TransactionSpec } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { vi } from 'vitest'
import {
  parseComposerWire,
  serializeComposerSegments,
} from '../../../src/renderer/src/components/chat/composer-doc.ts'
import {
  composerPlaceholderText,
  createComposerEditorHandle,
  runComposerUpdateEffects,
} from '../../../src/renderer/src/components/chat/composer-editor-bindings.ts'
import {
  type ComposerDomHandlerContext,
  handleComposerBlur,
  routeComposerEnterKey,
} from '../../../src/renderer/src/components/chat/composer-editor-dom-handlers.ts'
import {
  composerRefreshEffects,
  createComposerDecorationField,
} from '../../../src/renderer/src/components/chat/composer-editor-state.ts'
import type {
  ComposerCaret,
  ComposerEditorHandle,
} from '../../../src/renderer/src/components/chat/composer-handle.ts'
import {
  createImeGuardState,
  endImeComposition,
  type ImeGuardState,
  insertLiteralNewline,
  startImeComposition,
} from '../../../src/renderer/src/components/chat/composer-keymap.ts'
import type { ComposerViewMode } from '../../../src/renderer/src/components/chat/composer-md-decorations.ts'
import type { ChipDisplayProvider } from '../../../src/renderer/src/components/chat/composer-ref-chips.ts'
import { insertReferenceToken } from '../../../src/renderer/src/components/chat/composer-ref-chips.ts'
import type { ComposerVoiceSession } from '../../../src/renderer/src/components/chat/composer-voice-session.ts'
import { createComposerVoiceSession } from '../../../src/renderer/src/components/chat/composer-voice-session.ts'
import {
  committedPolishedField,
  hasVisibleVoicePreview,
  voicePreviewField,
} from '../../../src/renderer/src/components/chat/composer-voice-state.ts'
import {
  formatReferenceToken,
  type ReferenceTarget,
} from '../../../src/renderer/src/reference-tokens.ts'

export interface HeadlessKeyOptions {
  shiftKey?: boolean
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  isComposing?: boolean
  keyCode?: number
}

export type HeadlessKeyEvent = KeyboardEvent & {
  preventDefault: ReturnType<typeof vi.fn>
  stopPropagation: ReturnType<typeof vi.fn>
  readonly prevented: boolean
  readonly stopped: boolean
}

export const makeKeyEvent = (key: string, options: HeadlessKeyOptions = {}): HeadlessKeyEvent => {
  let prevented = false
  let stopped = false
  const preventDefault = vi.fn(() => {
    prevented = true
  })
  const stopPropagation = vi.fn(() => {
    stopped = true
  })
  return {
    key,
    shiftKey: options.shiftKey ?? false,
    metaKey: options.metaKey ?? false,
    ctrlKey: options.ctrlKey ?? false,
    altKey: options.altKey ?? false,
    isComposing: options.isComposing ?? false,
    keyCode: options.keyCode ?? 0,
    defaultPrevented: false,
    preventDefault,
    stopPropagation,
    get prevented() {
      return prevented
    },
    get stopped() {
      return stopped
    },
  } as unknown as HeadlessKeyEvent
}

export interface HeadlessComposerOptions {
  nodeId?: string
  doc?: string
  hydrated?: boolean
  editable?: boolean
  canSend?: boolean
  canSendNow?: boolean
  viewMode?: ComposerViewMode
  activeVoiceSession?: boolean
  isActiveVoiceSession?: () => boolean
  onUserRemovePreview?: () => void
  hasMentionTrigger?: (view: EditorView) => boolean
  selectMentionOnEnter?: (view: EditorView) => boolean
}

const chipProvider: ChipDisplayProvider = {
  resolve: (target) => ({
    label: target.kind === 'node' ? target.fallbackName : 'ref',
    missing: false,
  }),
  getIconSvg: () => null,
}

// Headless editor exercising real CM6 EditorState/transactions/history, decorations, chip filters,
// voice session/applier, IME Enter routing, and draft-safety publish rules without a DOM.
export const createHeadlessComposer = (options: HeadlessComposerOptions = {}) => {
  const nodeId = options.nodeId ?? 'n-headless'
  let currentNodeId = nodeId
  let ownerId = nodeId
  let isHydrated = options.hydrated ?? true
  let isEditable = options.editable ?? true
  let hasActiveVoiceSession = options.activeVoiceSession ?? false
  let composingSettledCount = 0
  const ime: ImeGuardState = createImeGuardState()
  const published: string[] = []
  const onSend = vi.fn()
  const onSendNow = vi.fn()
  const onVoiceBlocked = vi.fn()
  const onUserRemovePreview = vi.fn()
  const onClosePicker = vi.fn()
  const previewVisibility: boolean[] = []
  const decorationBundle = createComposerDecorationField({
    initialViewMode: options.viewMode ?? 'rendered',
    getChipProvider: () => chipProvider,
  })
  const view = {
    state: EditorState.create({
      doc: options.doc ?? '',
      extensions: [
        ...decorationBundle.extensions,
        voicePreviewField,
        committedPolishedField,
        history(),
      ] satisfies Extension[],
    }),
    hasFocus: true,
    focus: vi.fn(),
    contentDOM: { focus: vi.fn() },
    dispatch: (spec: TransactionSpec | TransactionSpec[]) => {
      const specs = Array.isArray(spec) ? spec : [spec]
      const startState = view.state
      let next = startState
      const transactions = []
      for (const s of specs) {
        const tr = next.update(s)
        transactions.push(tr)
        next = tr.state
      }
      view.state = next
      runComposerUpdateEffects(
        {
          state: next,
          startState,
          docChanged: transactions.some((t) => t.docChanged),
          selectionSet: transactions.some((t) => Boolean(t.selection)),
          focusChanged: false,
          transactions,
        },
        listenerDeps
      )
    },
  }
  const asView = () => view as unknown as EditorView
  const mentionStub = {
    updateTrigger: vi.fn(),
    resetDismissed: vi.fn(),
    closePicker: vi.fn(),
    handlePickerKey: vi.fn((event: KeyboardEvent) => {
      if (!options.hasMentionTrigger?.(asView())) return false
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        return true
      }
      if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey && !event.altKey) {
        event.preventDefault()
        return options.selectMentionOnEnter?.(asView()) ?? true
      }
      return false
    }),
  }
  const listenerDeps = {
    getVoiceSession: () => voice,
    getMention: () => mentionStub,
    getOwnerId: () => ownerId,
    getCurrentNodeId: () => currentNodeId,
    isHydrated: () => isHydrated,
    onPublished: (text: string) => published.push(text),
    onClearHover: vi.fn(),
    onPreviewVisibilityChange: (visible: boolean) => previewVisibility.push(visible),
  }
  const getRefs = () => view.state.field(decorationBundle.field).refs
  let voice: ComposerVoiceSession
  const bindVoice = (nextOwner: string) => {
    voice?.dropPending()
    ownerId = nextOwner
    voice = createComposerVoiceSession({
      getView: asView,
      getOwnerId: () => ownerId,
      isEditable: () => isEditable,
      isComposing: () => ime.composing,
      getRefs,
      onUserRemovePreview: () => {
        onUserRemovePreview()
        options.onUserRemovePreview?.()
      },
      onClosePicker,
      onVisibilityChange: (visible) => previewVisibility.push(visible),
    })
  }
  bindVoice(nodeId)
  const ctx: ComposerDomHandlerContext = {
    getIme: () => ime,
    canEdit: () => isEditable,
    canPasteImage: () => true,
    canSend: () => options.canSend ?? true,
    canSendNow: () => options.canSendNow ?? true,
    hasActiveVoiceSession: () =>
      options.isActiveVoiceSession ? options.isActiveVoiceSession() : hasActiveVoiceSession,
    getMention: () => mentionStub,
    resolveChipDisplay: chipProvider.resolve,
    onPasteImage: vi.fn(),
    onSend: () => onSend(),
    onSendNow: () => onSendNow(),
    onVoiceBlocked: () => onVoiceBlocked(),
    onCompositionSettled: () => {
      composingSettledCount += 1
      view.dispatch({ effects: composerRefreshEffects.composing(false) })
      voice.flush()
    },
    onFlushVoice: () => voice.flush(),
    onMarkComposing: (composing) =>
      view.dispatch({ effects: composerRefreshEffects.composing(composing) }),
    onClearHover: vi.fn(),
  }
  const handle: ComposerEditorHandle = createComposerEditorHandle({
    getView: asView,
    getOwnerId: () => ownerId,
    getVoiceSession: () => voice,
    getMention: () => ({ closePicker: onClosePicker }),
    isEditable: () => isEditable,
  })
  return {
    view: asView(),
    rawView: view,
    handle,
    ime,
    published,
    onSend,
    onSendNow,
    onVoiceBlocked,
    onUserRemovePreview,
    mentionStub,
    previewVisibility,
    get voice() {
      return voice
    },
    getComposingSettledCount: () => composingSettledCount,
    text: () => view.state.doc.toString(),
    wire: () => serializeComposerSegments(parseComposerWire(view.state.doc.toString())),
    setCaret: (pos: number) => view.dispatch({ selection: { anchor: pos } }),
    type: (text: string) => {
      const main = view.state.selection.main
      view.dispatch({
        changes: { from: main.from, to: main.to, insert: text },
        selection: { anchor: main.from + text.length },
        userEvent: 'input.type',
      })
    },
    shiftEnter: () => insertLiteralNewline(asView()),
    insertRef: (target: ReferenceTarget) => insertReferenceToken(asView(), target),
    chipToken: (target: ReferenceTarget) => formatReferenceToken(target),
    captureCaret: (pos: number): ComposerCaret => ({ nodeId: ownerId, pos }),
    pressEnter: (keyOptions: HeadlessKeyOptions = {}) => {
      const event = makeKeyEvent('Enter', keyOptions)
      const handled = routeComposerEnterKey(event, asView(), ctx)
      return { event, handled }
    },
    backspaceAtPreview: () => voice.dismissPreviewAtCaret(),
    startComposition: () => {
      startImeComposition(ime)
      ctx.onMarkComposing(true)
    },
    endComposition: () => {
      endImeComposition(ime)
      if (!ime.composing) {
        // Composition end settles via deferred effect dispatch + voice flush (mirrors DOM handler).
        composingSettledCount += 1
        view.dispatch({ effects: composerRefreshEffects.composing(false) })
        voice.flush()
      }
    },
    blur: () => handleComposerBlur(ctx),
    undo: () => undo(asView()),
    redo: () => redo(asView()),
    hasPreview: () => hasVisibleVoicePreview(view.state),
    placeholderText: (placeholder: string) =>
      composerPlaceholderText(placeholder, hasVisibleVoicePreview(view.state)),
    setHydrated: (hydrated: boolean) => {
      isHydrated = hydrated
    },
    setEditable: (editable: boolean) => {
      isEditable = editable
    },
    setActiveVoiceSession: (active: boolean) => {
      hasActiveVoiceSession = active
    },
    switchRenderedNode: (nextNodeId: string) => {
      currentNodeId = nextNodeId
    },
    bindOwner: bindVoice,
  }
}
