import type { StateEffect } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { type RefObject, useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { AgentNode } from '../../../../shared/types.ts'
import { resolveComposerChipDisplay } from '../../reference-display.ts'
import type { ReferenceKind, ReferenceTarget } from '../../reference-tokens.ts'
import type { ChatAttachment } from '../../store-chat.ts'
import {
  getNodeDirectorySnapshot,
  getNodeLabelRevision,
  subscribeNodeDirectory,
} from '../../store-node-directory.ts'
import { composerPlaceholderText, createComposerEditorHandle } from './composer-editor-bindings.ts'
import {
  type ComposerMountRuntime,
  createComposerCompartments,
  createComposerRuntime,
  useComposerDraftSync,
  useComposerViewEffects,
  useComposerViewLifecycle,
} from './composer-editor-mount.ts'
import { composerRefreshEffects, createComposerDecorationField } from './composer-editor-state.ts'
import type { ComposerEditorHandle, HoveredChip } from './composer-handle.ts'
import type { ComposerViewMode } from './composer-md-decorations.ts'
import { useComposerMention } from './composer-mention.ts'
import type { ChipDisplayProvider } from './composer-ref-chips.ts'
import { createComposerVoiceSession } from './composer-voice-session.ts'
import { discardVoiceSession, isVoiceSessionActive } from './use-voice-input.ts'

export interface UseComposerEditorOptions {
  node: Pick<AgentNode, 'id' | 'task_id' | 'cwd'>
  draft: string
  attachments: readonly ChatAttachment[]
  disabled: boolean
  readOnly: boolean
  placeholderText: string
  canSend: boolean
  canSendNow: boolean
  viewMode: ComposerViewMode
  iconTemplatesRef: RefObject<HTMLDivElement | null>
  mentionControlsId: string
  getMentionOptionId: (index: number) => string
  onDraftChange: (next: string) => void
  onPasteImage: () => void
  onSend: () => void
  onSendNow: () => void
  onVoiceBlocked?: () => void
}

const emptyProvider: ChipDisplayProvider = {
  resolve: () => ({ label: '', missing: false }),
  getIconSvg: () => null,
}

const createChipDisplayProvider = (
  getAttachmentPaths: () => string[],
  getIconSvg: (kind: ReferenceKind) => Element | null
): ChipDisplayProvider => ({
  resolve: (target: ReferenceTarget) =>
    resolveComposerChipDisplay(
      target,
      getNodeDirectorySnapshot(),
      target.kind === 'image' ? getAttachmentPaths() : []
    ),
  getIconSvg,
})

const createMountRuntime = ({
  getView,
  latestRef,
  runtimeRef,
  providerRef,
  isEditable,
  onCompositionSettled,
  onClearHover,
  onPreviewVisibilityChange,
}: {
  getView: () => EditorView | null
  latestRef: { current: UseComposerEditorOptions }
  runtimeRef: { current: ReturnType<typeof createComposerRuntime> }
  providerRef: { current: ChipDisplayProvider | null }
  isEditable: () => boolean
  onCompositionSettled: () => void
  onClearHover: () => void
  onPreviewVisibilityChange: (visible: boolean) => void
}): ComposerMountRuntime => ({
  getView,
  getIme: () => runtimeRef.current.ime,
  canEdit: isEditable,
  canPasteImage: () => !latestRef.current.disabled,
  canSend: () => latestRef.current.canSend,
  canSendNow: () => latestRef.current.canSendNow,
  hasActiveVoiceSession: () => isVoiceSessionActive(runtimeRef.current.ownerId),
  getMention: () => runtimeRef.current.mention,
  getVoiceSession: () => runtimeRef.current.voice,
  getOwnerId: () => runtimeRef.current.ownerId,
  getCurrentNodeId: () => latestRef.current.node.id,
  isHydrated: () => runtimeRef.current.isHydrated,
  resolveChipDisplay: (target) =>
    providerRef.current?.resolve(target) ?? emptyProvider.resolve(target),
  onPasteImage: () => latestRef.current.onPasteImage(),
  onSend: () => latestRef.current.onSend(),
  onSendNow: () => latestRef.current.onSendNow(),
  onVoiceBlocked: () => latestRef.current.onVoiceBlocked?.(),
  onPublished: (text) => latestRef.current.onDraftChange(text),
  onCompositionSettled,
  onClearHover,
  onPreviewVisibilityChange,
})

const useComposerEditorShell = (options: UseComposerEditorOptions) => {
  const { iconTemplatesRef } = options
  const nodeId = options.node.id
  const containerRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)
  const latestRef = useRef(options)
  latestRef.current = options
  const runtimeRef = useRef(createComposerRuntime(nodeId))
  const compartments = useMemo(createComposerCompartments, [])
  const attachmentsRef = useRef(options.attachments)
  attachmentsRef.current = options.attachments
  const providerRef = useRef<ChipDisplayProvider | null>(null)
  if (!providerRef.current) {
    providerRef.current = createChipDisplayProvider(
      () => attachmentsRef.current.map((item) => item.filePath),
      (kind) =>
        iconTemplatesRef.current?.querySelector(`[data-icon-template="${kind}"] svg`) ?? null
    )
  }
  const [hovered, setHovered] = useState<HoveredChip | null>(null)
  const [hasVisiblePreview, setHasVisiblePreview] = useState(false)
  const labelRevision = useSyncExternalStore(subscribeNodeDirectory, getNodeLabelRevision)
  const decorationBundle = useMemo(
    () =>
      createComposerDecorationField({
        initialViewMode: latestRef.current.viewMode,
        getChipProvider: () => providerRef.current ?? emptyProvider,
      }),
    []
  )
  const decoField = decorationBundle.field
  const getView = useCallback(() => viewRef.current, [])
  const getRefs = useCallback(
    () => viewRef.current?.state.field(decoField, false)?.refs ?? [],
    [decoField]
  )
  const isEditable = useCallback(() => {
    const current = latestRef.current
    return !current.disabled && !current.readOnly
  }, [])
  const isComposing = useCallback(() => runtimeRef.current.ime.composing, [])
  const handleClearHover = useCallback(() => setHovered(null), [])
  const handleHoverChange = useCallback((next: HoveredChip | null) => setHovered(next), [])
  const getInitialViewState = useCallback(() => {
    const current = latestRef.current
    return {
      doc: current.draft,
      disabled: current.disabled,
      readOnly: current.readOnly,
      placeholderText: current.placeholderText,
    }
  }, [])
  return {
    containerRef,
    viewRef,
    latestRef,
    runtimeRef,
    compartments,
    providerRef,
    decorationBundle,
    getView,
    getRefs,
    isEditable,
    isComposing,
    hovered,
    setHovered,
    hasVisiblePreview,
    setHasVisiblePreview,
    labelRevision,
    handleClearHover,
    handleHoverChange,
    getInitialViewState,
  }
}

type EditorShell = ReturnType<typeof useComposerEditorShell>

const useComposerVoiceBinding = (shell: EditorShell) => {
  const {
    viewRef,
    runtimeRef,
    getView,
    getRefs,
    isEditable,
    isComposing,
    setHasVisiblePreview,
    setHovered,
  } = shell
  const bindVoiceSession = useCallback(
    (ownerId: string) => {
      const runtime = runtimeRef.current
      runtime.voice?.dropPending()
      runtime.ownerId = ownerId
      runtime.voice = createComposerVoiceSession({
        getView,
        getOwnerId: () => runtimeRef.current.ownerId,
        isEditable,
        isComposing,
        getRefs,
        onUserRemovePreview: () => discardVoiceSession(runtimeRef.current.ownerId),
        onClosePicker: () => runtimeRef.current.mention?.closePicker(),
        onVisibilityChange: setHasVisiblePreview,
      })
      setHasVisiblePreview(false)
    },
    [getRefs, getView, isComposing, isEditable, runtimeRef, setHasVisiblePreview]
  )
  const settleComposition = useCallback(() => {
    const view = viewRef.current
    const runtime = runtimeRef.current
    if (!view) return
    const effects: StateEffect<unknown>[] = [composerRefreshEffects.composing(false)]
    if (runtime.pendingRefresh) {
      effects.push(composerRefreshEffects.refresh())
      runtime.pendingRefresh = false
    }
    view.dispatch({ effects })
    runtime.voice?.flush()
    runtime.mention?.updateTrigger()
  }, [runtimeRef, viewRef])
  const handleNodeSwitch = useCallback(
    (nextNodeId: string) => {
      bindVoiceSession(nextNodeId)
      runtimeRef.current.mention?.closePicker()
      setHovered(null)
    },
    [bindVoiceSession, runtimeRef, setHovered]
  )
  return { bindVoiceSession, settleComposition, handleNodeSwitch }
}

export const useComposerEditor = (options: UseComposerEditorOptions) => {
  const { node, viewMode } = options
  const nodeId = node.id
  const shell = useComposerEditorShell(options)
  const { viewRef, runtimeRef, providerRef, compartments, latestRef, getView, isEditable } = shell

  const mention = useComposerMention({
    node,
    attachments: options.attachments,
    getView,
    getRefs: shell.getRefs,
    isEditable,
    isComposing: shell.isComposing,
  })
  runtimeRef.current.mention = mention
  const { bindVoiceSession, settleComposition, handleNodeSwitch } = useComposerVoiceBinding(shell)
  const mountRuntimeRef = useRef<ComposerMountRuntime | null>(null)
  mountRuntimeRef.current = createMountRuntime({
    getView,
    latestRef,
    runtimeRef,
    providerRef,
    isEditable,
    onCompositionSettled: settleComposition,
    onClearHover: shell.handleClearHover,
    onPreviewVisibilityChange: shell.setHasVisiblePreview,
  })

  useComposerViewLifecycle({
    containerRef: shell.containerRef,
    viewRef,
    runtimeRef,
    mountRuntimeRef,
    compartments,
    decorationExtensions: shell.decorationBundle.extensions,
    getInitialViewState: shell.getInitialViewState,
    bindVoiceSession,
    onHoverChange: shell.handleHoverChange,
  })
  useComposerDraftSync({
    nodeId,
    draft: options.draft,
    runtimeRef,
    viewRef,
    historyCompartment: compartments.history,
    onBeforeNodeSwitch: handleNodeSwitch,
  })
  const { disabled, readOnly, placeholderText } = options
  useComposerViewEffects({
    viewRef,
    runtimeRef,
    compartments,
    viewMode,
    refreshKey: `${shell.labelRevision}\u0000${options.attachments.map((a) => a.filePath).join('\n')}`,
    editable: !disabled && !readOnly,
    disabled,
    readOnly,
    placeholderText,
    effectivePlaceholder: composerPlaceholderText(placeholderText, shell.hasVisiblePreview),
    ariaControls: mention.picker.open ? options.mentionControlsId : '',
    ariaActiveId:
      mention.picker.open && mention.picker.items.length > 0
        ? options.getMentionOptionId(mention.picker.activeIndex)
        : '',
  })
  const handle = useMemo<ComposerEditorHandle>(
    () =>
      createComposerEditorHandle({
        getView,
        getOwnerId: () => runtimeRef.current.ownerId,
        getVoiceSession: () => runtimeRef.current.voice,
        getMention: () => runtimeRef.current.mention,
        isEditable,
      }),
    [getView, isEditable, runtimeRef]
  )

  return {
    containerRef: shell.containerRef,
    hovered: shell.hovered,
    setHovered: shell.setHovered,
    mention,
    handle,
    hasVisiblePreview: shell.hasVisiblePreview,
  }
}
