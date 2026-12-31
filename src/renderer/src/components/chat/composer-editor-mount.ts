import { history, historyKeymap } from '@codemirror/commands'
import { Compartment, EditorState, type Extension, Prec } from '@codemirror/state'
import {
  placeholder as cmPlaceholder,
  drawSelection,
  dropCursor,
  EditorView,
  keymap,
} from '@codemirror/view'
import { type RefObject, useEffect, useLayoutEffect } from 'react'
import type { AgentNode } from '../../../../shared/types.ts'
import { composerInsertCaretNormalizer } from './composer-caret-anchor.ts'
import {
  buildExternalDraftDispatch,
  buildNodeSwitchDispatch,
  composerAriaExtension,
  composerEditableExtension,
  composerStaticAttributes,
  createComposerUpdateListener,
} from './composer-editor-bindings.ts'
import {
  type ComposerDomHandlerContext,
  createComposerDomHandlers,
} from './composer-editor-dom-handlers.ts'
import { composerRefreshEffects, isComposerComposing } from './composer-editor-state.ts'
import type { HoveredChip } from './composer-handle.ts'
import {
  composerNavigationKeymap,
  createImeGuardState,
  type ImeGuardState,
  resetImeComposition,
} from './composer-keymap.ts'
import type { ComposerViewMode } from './composer-md-decorations.ts'
import type { ComposerMentionController } from './composer-mention.ts'
import { setChipHoverListener } from './composer-ref-chips.ts'
import type { ChipDisplayResolver } from './composer-ref-clipboard.ts'
import type { ComposerVoiceSession } from './composer-voice-session.ts'
import {
  committedPolishedField,
  voicePreviewDecorations,
  voicePreviewField,
} from './composer-voice-state.ts'

export interface ComposerCompartments {
  editable: Compartment
  aria: Compartment
  placeholder: Compartment
  history: Compartment
}

export interface ComposerRuntime {
  ownerId: string
  syncedNodeId: string
  isHydrated: boolean
  ime: ImeGuardState
  pendingRefresh: boolean
  mention: ComposerMentionController | null
  voice: ComposerVoiceSession | null
}

export const createComposerRuntime = (nodeId: string): ComposerRuntime => ({
  ownerId: nodeId,
  syncedNodeId: nodeId,
  isHydrated: false,
  ime: createImeGuardState(),
  pendingRefresh: false,
  mention: null,
  voice: null,
})

export const createComposerCompartments = (): ComposerCompartments => ({
  editable: new Compartment(),
  aria: new Compartment(),
  placeholder: new Compartment(),
  history: new Compartment(),
})

export interface ComposerMountRuntime {
  getView: () => EditorView | null
  getIme: () => ImeGuardState
  canEdit: () => boolean
  canPasteImage: () => boolean
  canSend: () => boolean
  canSendNow: () => boolean
  hasActiveVoiceSession: () => boolean
  getMention: () => ComposerMentionController | null
  getVoiceSession: () => ComposerVoiceSession | null
  getOwnerId: () => string
  getCurrentNodeId: () => AgentNode['id']
  isHydrated: () => boolean
  resolveChipDisplay: ChipDisplayResolver
  onPasteImage: () => void
  onSend: () => void
  onSendNow: () => void
  onVoiceBlocked: () => void
  onPublished: (text: string) => void
  onCompositionSettled: () => void
  onClearHover: () => void
  onPreviewVisibilityChange: (visible: boolean) => void
}

const baseExtensions: Extension[] = [
  voicePreviewField,
  committedPolishedField,
  voicePreviewDecorations,
  drawSelection({ cursorBlinkRate: 1200 }),
  dropCursor(),
  EditorView.lineWrapping,
  composerStaticAttributes,
]

export const buildComposerEditorState = ({
  initial,
  compartments,
  decorationExtensions,
  runtime,
}: {
  initial: { doc: string; disabled: boolean; readOnly: boolean; placeholderText: string }
  compartments: ComposerCompartments
  decorationExtensions: Extension[]
  runtime: ComposerMountRuntime
}): EditorState => {
  const domContext: ComposerDomHandlerContext = {
    getIme: runtime.getIme,
    canEdit: runtime.canEdit,
    canPasteImage: runtime.canPasteImage,
    canSend: runtime.canSend,
    canSendNow: runtime.canSendNow,
    hasActiveVoiceSession: runtime.hasActiveVoiceSession,
    getMention: runtime.getMention,
    resolveChipDisplay: runtime.resolveChipDisplay,
    onPasteImage: runtime.onPasteImage,
    onSend: runtime.onSend,
    onSendNow: runtime.onSendNow,
    onVoiceBlocked: runtime.onVoiceBlocked,
    onCompositionSettled: runtime.onCompositionSettled,
    onFlushVoice: () => runtime.getVoiceSession()?.flush(),
    onMarkComposing: (composing) => {
      runtime.getView()?.dispatch({ effects: composerRefreshEffects.composing(composing) })
    },
    onClearHover: runtime.onClearHover,
  }
  return EditorState.create({
    doc: initial.doc,
    extensions: [
      ...decorationExtensions,
      composerInsertCaretNormalizer({ isFieldComposing: isComposerComposing }),
      ...baseExtensions,
      compartments.history.of(history()),
      compartments.editable.of(
        composerEditableExtension(
          !initial.disabled && !initial.readOnly,
          initial.disabled,
          initial.readOnly
        )
      ),
      compartments.placeholder.of(cmPlaceholder(initial.placeholderText)),
      compartments.aria.of(composerAriaExtension(initial.placeholderText, '', '')),
      Prec.highest([
        keymap.of([
          {
            key: 'Backspace',
            run: () => Boolean(runtime.getVoiceSession()?.dismissPreviewAtCaret()),
          },
        ]),
        createComposerDomHandlers(domContext),
      ]),
      keymap.of([...historyKeymap, ...composerNavigationKeymap]),
      createComposerUpdateListener({
        getVoiceSession: runtime.getVoiceSession,
        getMention: runtime.getMention,
        getOwnerId: runtime.getOwnerId,
        getCurrentNodeId: runtime.getCurrentNodeId,
        isHydrated: runtime.isHydrated,
        onPublished: runtime.onPublished,
        onClearHover: runtime.onClearHover,
        onPreviewVisibilityChange: runtime.onPreviewVisibilityChange,
      }),
    ],
  })
}

export interface InitialViewState {
  doc: string
  disabled: boolean
  readOnly: boolean
  placeholderText: string
}

export interface ComposerLifecycleDeps {
  containerRef: RefObject<HTMLDivElement | null>
  viewRef: RefObject<EditorView | null>
  runtimeRef: RefObject<ComposerRuntime>
  mountRuntimeRef: RefObject<ComposerMountRuntime | null>
  compartments: ComposerCompartments
  decorationExtensions: Extension[]
  getInitialViewState: () => InitialViewState
  bindVoiceSession: (ownerId: string) => void
  onHoverChange: (hovered: HoveredChip | null) => void
}

// Mounts/destroys the EditorView (React StrictMode safe). Draft publication stays disabled until
// hydrated=true right after mount, and flips back off before teardown.
export const useComposerViewLifecycle = ({
  containerRef,
  viewRef,
  runtimeRef,
  mountRuntimeRef,
  compartments,
  decorationExtensions,
  getInitialViewState,
  bindVoiceSession,
  onHoverChange,
}: ComposerLifecycleDeps) => {
  useLayoutEffect(() => {
    const parent = containerRef.current
    const mountRuntime = mountRuntimeRef.current
    if (!parent || !mountRuntime) return
    const initial = getInitialViewState()
    const runtime = runtimeRef.current
    runtime.syncedNodeId = runtime.ownerId
    runtime.isHydrated = false
    bindVoiceSession(runtime.ownerId)
    const view = new EditorView({
      parent,
      state: buildComposerEditorState({
        initial,
        compartments,
        decorationExtensions,
        runtime: mountRuntime,
      }),
    })
    setChipHoverListener(view, (next) => onHoverChange(next))
    viewRef.current = view
    runtime.isHydrated = true
    return () => {
      runtime.isHydrated = false
      setChipHoverListener(view, null)
      runtime.voice?.dropPending()
      view.destroy()
      viewRef.current = null
    }
  }, [
    bindVoiceSession,
    compartments,
    containerRef,
    decorationExtensions,
    getInitialViewState,
    mountRuntimeRef,
    onHoverChange,
    runtimeRef,
    viewRef,
  ])
}

export const useComposerDraftSync = ({
  nodeId,
  draft,
  runtimeRef,
  viewRef,
  historyCompartment,
  onBeforeNodeSwitch,
}: {
  nodeId: string
  draft: string
  runtimeRef: RefObject<ComposerRuntime>
  viewRef: RefObject<EditorView | null>
  historyCompartment: Compartment
  onBeforeNodeSwitch: (nodeId: string) => void
}) => {
  useLayoutEffect(() => {
    const runtime = runtimeRef.current
    const view = viewRef.current
    if (!view) return
    if (runtime.syncedNodeId !== nodeId) {
      runtime.syncedNodeId = nodeId
      resetImeComposition(runtime.ime)
      runtime.pendingRefresh = false
      onBeforeNodeSwitch(nodeId)
      view.dispatch(buildNodeSwitchDispatch(view, draft, historyCompartment))
      return
    }
    const dispatchSpec = buildExternalDraftDispatch(
      { doc: view.state.doc.toString(), length: view.state.doc.length, hasFocus: view.hasFocus },
      draft
    )
    if (dispatchSpec) view.dispatch(dispatchSpec)
  }, [draft, historyCompartment, nodeId, onBeforeNodeSwitch, runtimeRef, viewRef])
}

export const useComposerViewEffects = ({
  viewRef,
  runtimeRef,
  compartments,
  viewMode,
  refreshKey,
  editable,
  disabled,
  readOnly,
  placeholderText,
  effectivePlaceholder,
  ariaControls,
  ariaActiveId,
}: {
  viewRef: RefObject<EditorView | null>
  runtimeRef: RefObject<ComposerRuntime>
  compartments: ComposerCompartments
  viewMode: ComposerViewMode
  refreshKey: string
  editable: boolean
  disabled: boolean
  readOnly: boolean
  placeholderText: string
  effectivePlaceholder: string
  ariaControls: string
  ariaActiveId: string
}) => {
  const { aria, editable: editableCompartment, placeholder } = compartments
  useEffect(() => {
    viewRef.current?.dispatch({ effects: composerRefreshEffects.viewMode(viewMode) })
  }, [viewMode, viewRef])
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    void refreshKey
    const runtime = runtimeRef.current
    if (runtime.ime.composing) {
      runtime.pendingRefresh = true
      return
    }
    view.dispatch({ effects: composerRefreshEffects.refresh() })
  }, [refreshKey, runtimeRef, viewRef])
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: [
        editableCompartment.reconfigure(composerEditableExtension(editable, disabled, readOnly)),
        placeholder.reconfigure(cmPlaceholder(effectivePlaceholder)),
      ],
    })
  }, [
    disabled,
    editable,
    editableCompartment,
    effectivePlaceholder,
    placeholder,
    readOnly,
    viewRef,
  ])
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: aria.reconfigure(composerAriaExtension(placeholderText, ariaControls, ariaActiveId)),
    })
  }, [aria, ariaActiveId, ariaControls, placeholderText, viewRef])
}
