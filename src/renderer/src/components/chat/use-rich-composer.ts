import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import type { AgentNode } from '../../../../shared/types.ts'
import { resolveComposerChipDisplay } from '../../reference-display.ts'
import type { ReferenceTarget } from '../../reference-tokens.ts'
import type { ChatAttachment } from '../../store-chat.ts'
import {
  getNodeDirectorySnapshot,
  getNodeLabelRevision,
  subscribeNodeDirectory,
} from '../../store-node-directory.ts'
import { attachComposerChipGuard } from './composer-chip-guard-dom.ts'
import { hasReferenceSegment, segmentsToEditorHtml } from './composer-clipboard.ts'
import {
  type ComposerSegment,
  parseComposerWire,
  serializeComposerSegments,
} from './composer-doc.ts'
import {
  createChipElement,
  findHostTextRange,
  insertSegmentsAtRange,
  placeCaretAtEnd,
  readHostSegments,
  refreshChipDisplays,
  renderSegmentsToHost,
  spliceTextRange,
  syncChipCushions,
  syncTrailingSentinel,
} from './composer-dom.ts'
import type { ComposerEditorHandle, HoveredChip } from './composer-handle.ts'
import { applyComposerHighlights, clearComposerHighlights } from './composer-highlights.ts'
import { insertTextAtSavedCaret } from './composer-insert-text.ts'
import { measureComposerHeight } from './composer-preview.ts'
import {
  buildRichComposerHandlers,
  ensureSelectionInHost,
  runExecCommand,
  useComposerLineBreaks,
} from './rich-composer-handlers.ts'
import { useComposerIme } from './use-composer-ime.ts'
import { useMentionPicker } from './use-mention-picker.ts'
import { discardVoiceSession, isVoiceSessionActive } from './use-voice-input.ts'
import { useVoicePartialHandle } from './use-voice-partial-handle.ts'

export interface UseRichComposerOptions {
  node: Pick<AgentNode, 'id' | 'task_id' | 'cwd'>
  draft: string
  attachments: readonly ChatAttachment[]
  disabled: boolean
  readOnly: boolean
  canSend: boolean
  canSendNow: boolean
  nativeFieldSizing: boolean
  hostRef: RefObject<HTMLDivElement | null>
  iconTemplatesRef: RefObject<HTMLDivElement | null>
  onDraftChange: (next: string) => void
  onPasteImage: () => void
  onSend: () => void
  onSendNow: () => void
  onVoiceBlocked?: () => void
}

type HostRef = UseRichComposerOptions['hostRef']
type InsertSegments = (host: HTMLElement, segments: ComposerSegment[]) => void

const useComposerSize = (hostRef: HostRef, nativeFieldSizing: boolean) => {
  const [height, setHeight] = useState<number>()
  const syncHeight = useCallback(() => {
    if (nativeFieldSizing) return
    const next = measureComposerHeight(hostRef.current)
    setHeight((prev) => (prev === next ? prev : next))
  }, [hostRef, nativeFieldSizing])

  useEffect(() => {
    const host = hostRef.current
    if (!host || typeof ResizeObserver === 'undefined') return
    let width = host.clientWidth
    const observer = new ResizeObserver(() => {
      if (host.clientWidth === width) return
      width = host.clientWidth
      syncHeight()
    })
    observer.observe(host)
    return () => observer.disconnect()
  }, [hostRef, syncHeight])

  return { height: nativeFieldSizing ? undefined : height, syncHeight }
}

const useComposerChips = (
  { hostRef, iconTemplatesRef, attachments }: UseRichComposerOptions,
  composingRef: RefObject<boolean>
) => {
  const labelRevision = useSyncExternalStore(subscribeNodeDirectory, getNodeLabelRevision)
  const ids = useMemo(() => attachments.map((item) => item.filePath), [attachments])
  const idsRef = useRef(ids)
  idsRef.current = ids
  const resolveDisplay = useCallback((target: ReferenceTarget) => {
    return resolveComposerChipDisplay(target, getNodeDirectorySnapshot(), idsRef.current)
  }, [])

  const createChip = useCallback(
    (target: ReferenceTarget): HTMLSpanElement => {
      const doc = hostRef.current?.ownerDocument ?? document
      const template = iconTemplatesRef.current?.querySelector(
        `[data-icon-template="${target.kind}"] svg`
      )
      return createChipElement(doc, target, template ?? null, resolveDisplay(target))
    },
    [hostRef, iconTemplatesRef, resolveDisplay]
  )

  // Live node rename / deletion / image add-remove: patches chip labels only, never text or caret.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `labelRevision` and `attachments` are the change signals
  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host || composingRef.current) return
    refreshChipDisplays(host, resolveDisplay)
  }, [attachments, composingRef, labelRevision, hostRef, resolveDisplay])

  return { resolveDisplay, createChip }
}

interface ComposerDocumentHooks {
  /** Runs before `renderSegmentsToHost` rebuilds the host, so a re-render is not read as deletion. */
  onBeforeRender: () => void
  /** Runs at the end of every `syncFromDom`, the single choke point after any user edit. */
  onAfterSync: () => void
}

const useComposerDocument = (
  { node: { id: nodeId }, hostRef, draft, onDraftChange }: UseRichComposerOptions,
  composingRef: RefObject<boolean>,
  resetComposition: () => void,
  createChip: ReturnType<typeof useComposerChips>['createChip'],
  syncHeight: () => void,
  resetOverlays: () => void,
  hooks: ComposerDocumentHooks
) => {
  const renderedWireRef = useRef<string | null>(null)
  const renderedNodeRef = useRef(nodeId)
  const draftRef = useRef(draft)
  const onDraftChangeRef = useRef(onDraftChange)
  const hooksRef = useRef(hooks)
  draftRef.current = draft
  onDraftChangeRef.current = onDraftChange
  hooksRef.current = hooks
  const [isEmpty, setIsEmpty] = useState(() => draft.length === 0)

  const readWire = useCallback(
    (): string =>
      hostRef.current ? serializeComposerSegments(readHostSegments(hostRef.current)) : '',
    [hostRef]
  )

  const publishWire = useCallback((wire: string) => {
    renderedWireRef.current = wire
    setIsEmpty(wire.length === 0)
    if (wire !== draftRef.current) onDraftChangeRef.current(wire)
  }, [])

  const syncFromDom = useCallback(() => {
    const host = hostRef.current
    if (!host) return
    syncChipCushions(host)
    syncTrailingSentinel(host)
    publishWire(serializeComposerSegments(readHostSegments(host)))
    applyComposerHighlights(host)
    hooksRef.current.onAfterSync()
  }, [hostRef, publishWire])

  // External draft changes only (node switch, draft restore, edit-prompt). Typing keeps
  // `renderedWireRef` in sync so this never rebuilds the DOM under the caret.
  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host) return
    // Switching nodes mid-composition never delivers `compositionend`; drop the flag so the new
    // node's draft renders instead of leaking the previous node's uncommitted text.
    if (nodeId !== renderedNodeRef.current) resetComposition()
    if (composingRef.current) return
    if (nodeId === renderedNodeRef.current && draft === renderedWireRef.current) return
    renderedNodeRef.current = nodeId
    renderedWireRef.current = draft
    hooksRef.current.onBeforeRender()
    renderSegmentsToHost(host, parseComposerWire(draft), { createChip })
    setIsEmpty(draft.length === 0)
    resetOverlays()
    applyComposerHighlights(host)
    syncHeight()
  }, [
    composingRef,
    createChip,
    draft,
    hostRef,
    nodeId,
    resetComposition,
    resetOverlays,
    syncHeight,
  ])

  useEffect(() => clearComposerHighlights, [])

  const insertSegments = useCallback(
    (host: HTMLElement, segments: ComposerSegment[]) => {
      const withChips = hasReferenceSegment(segments)
      const payload = withChips
        ? segmentsToEditorHtml(segments, createChip)
        : segments.map((s) => (s.type === 'text' ? s.text : '')).join('')
      if (!runExecCommand(host.ownerDocument, withChips ? 'insertHTML' : 'insertText', payload)) {
        insertSegmentsAtRange(host, segments, { createChip })
      }
      syncFromDom()
      syncHeight()
    },
    [createChip, syncFromDom, syncHeight]
  )

  const replacePolishedText = useCallback(
    (host: HTMLElement, needle: string, replacement: string): boolean => {
      const range = findHostTextRange(host, needle)
      if (!range) return false
      host.focus({ preventScroll: true })
      const selection = host.ownerDocument.getSelection()
      if (selection) {
        selection.removeAllRanges()
        selection.addRange(range)
      }
      // `execCommand` keeps the revert on the native undo stack; the splice is the fallback.
      if (!runExecCommand(host.ownerDocument, 'insertText', replacement)) {
        spliceTextRange(range, replacement)
      }
      syncFromDom()
      syncHeight()
      return true
    },
    [syncFromDom, syncHeight]
  )

  return { isEmpty, readWire, publishWire, syncFromDom, insertSegments, replacePolishedText }
}

const useComposerHandle = (
  hostRef: HostRef,
  editable: boolean,
  insertSegments: InsertSegments,
  closePicker: () => void,
  voice: ReturnType<typeof useVoicePartialHandle>
): ComposerEditorHandle => {
  const insertReference = useCallback(
    (target: ReferenceTarget) => {
      const host = hostRef.current
      if (!host || !editable) return
      host.focus()
      ensureSelectionInHost(host)
      insertSegments(host, [
        { type: 'ref', target },
        { type: 'text', text: ' ' },
      ])
      closePicker()
    },
    [closePicker, editable, hostRef, insertSegments]
  )

  const insertText = useCallback(
    (text: string, targetRange?: Range | null) => {
      const host = hostRef.current
      if (!host || !editable) return
      insertTextAtSavedCaret(host, text, targetRange, insertSegments)
      closePicker()
    },
    [closePicker, editable, hostRef, insertSegments]
  )

  const {
    setVoicePartial,
    commitVoicePartial,
    clearVoicePartial,
    revertVoicePolish,
    isPartialVisible,
  } = voice
  return useMemo(
    () => ({
      getElement: () => hostRef.current,
      focus: () => hostRef.current?.focus({ preventScroll: true }),
      moveCaretToEnd: () => {
        const host = hostRef.current
        if (host) placeCaretAtEnd(host)
      },
      insertReference,
      insertText,
      setVoicePartial,
      commitVoicePartial,
      clearVoicePartial,
      hasVoicePartial: isPartialVisible,
      revertVoicePolish,
    }),
    [
      hostRef,
      insertReference,
      insertText,
      setVoicePartial,
      commitVoicePartial,
      clearVoicePartial,
      isPartialVisible,
      revertVoicePolish,
    ]
  )
}

export const useRichComposer = (options: UseRichComposerOptions) => {
  const { hostRef, disabled, readOnly, nativeFieldSizing, canSend, onPasteImage, onSend } = options
  const editable = !disabled && !readOnly
  const ime = useComposerIme(editable)
  const { composingRef, resetComposition } = ime
  const [triggerQuery, setTriggerQuery] = useState<string | null>(null)
  const [hovered, setHovered] = useState<HoveredChip | null>(null)
  const resetOverlays = useCallback(() => {
    setTriggerQuery(null)
    setHovered(null)
  }, [])
  const { height, syncHeight } = useComposerSize(hostRef, nativeFieldSizing)
  const { resolveDisplay, createChip } = useComposerChips(options, composingRef)
  const voiceRef = useRef<ReturnType<typeof useVoicePartialHandle> | null>(null)
  const { isEmpty, insertSegments, readWire, publishWire, syncFromDom, replacePolishedText } =
    useComposerDocument(
      options,
      composingRef,
      resetComposition,
      createChip,
      syncHeight,
      resetOverlays,
      {
        onBeforeRender: () => voiceRef.current?.clearVoicePartial(),
        onAfterSync: () => voiceRef.current?.detectExternalRemoval(hostRef.current),
      }
    )
  const { picker, updateTrigger, closePicker, setDismissed, selectMention } = useMentionPicker(
    options,
    composingRef,
    editable,
    insertSegments,
    triggerQuery,
    setTriggerQuery
  )
  const nodeId = options.node.id
  const onVoiceUserRemove = useCallback(() => discardVoiceSession(nodeId), [nodeId])
  const voice = useVoicePartialHandle(hostRef, editable, insertSegments, closePicker, syncHeight, {
    composingRef,
    nodeId,
    onUserRemove: onVoiceUserRemove,
    replaceText: replacePolishedText,
  })
  voiceRef.current = voice
  const handle = useComposerHandle(hostRef, editable, insertSegments, closePicker, voice)

  useComposerLineBreaks(hostRef, editable, insertSegments)

  // WKWebView lets the caret step inside inline `contenteditable="false"` chips, so chip
  // atomicity is enforced explicitly rather than relying on `contentEditable` alone.
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    return attachComposerChipGuard(host, {
      isComposing: () => composingRef.current,
      onMutated: () => {
        syncFromDom()
        syncHeight()
        updateTrigger()
      },
    })
  }, [composingRef, hostRef, syncFromDom, syncHeight, updateTrigger])

  const hostHandlers = buildRichComposerHandlers({
    hostRef,
    editable,
    disabled,
    canSend,
    canSendNow: options.canSendNow,
    hasVoicePartial: () => isVoiceSessionActive(nodeId) || voice.isPartialVisible(),
    onVoiceBlocked: options.onVoiceBlocked,
    composingRef,
    composingEnterSeenRef: ime.composingEnterSeenRef,
    confirmEnterPendingRef: ime.confirmEnterPendingRef,
    lastCompositionEndAtRef: ime.lastCompositionEndAtRef,
    resetComposition,
    pickerOpen: picker.open,
    items: picker.items,
    activeIndex: picker.activeIndex,
    hovered,
    resolveDisplay,
    insertSegments,
    selectMention,
    setActiveIndex: picker.setActiveIndex,
    setDismissed,
    setTriggerQuery,
    setHovered,
    readWire,
    publishWire,
    syncFromDom,
    syncHeight,
    updateTrigger,
    refreshDisplays: (host) => refreshChipDisplays(host, resolveDisplay),
    flushVoiceWrites: voice.flushVoiceWrites,
    onPasteImage,
    onSend,
    onSendNow: options.onSendNow,
  })

  return {
    editable,
    height,
    isEmpty: isEmpty && !voice.hasVoicePartial,
    hovered,
    handle,
    picker,
    hostHandlers,
  }
}
