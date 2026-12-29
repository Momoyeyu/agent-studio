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
  isWireEmpty,
  parseComposerWire,
  serializeComposerSegments,
} from './composer-doc.ts'
import {
  createChipElement,
  insertSegmentsAtRange,
  placeCaretAtEnd,
  readHostSegments,
  refreshChipDisplays,
  renderSegmentsToHost,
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
} from './rich-composer-handlers.ts'
import { useMentionPicker } from './use-mention-picker.ts'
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

const useComposerDocument = (
  { node: { id: nodeId }, hostRef, draft, onDraftChange }: UseRichComposerOptions,
  composingRef: RefObject<boolean>,
  resetComposition: () => void,
  createChip: ReturnType<typeof useComposerChips>['createChip'],
  syncHeight: () => void,
  resetOverlays: () => void
) => {
  const renderedWireRef = useRef<string | null>(null)
  const renderedNodeRef = useRef(nodeId)
  const draftRef = useRef(draft)
  const onDraftChangeRef = useRef(onDraftChange)
  draftRef.current = draft
  onDraftChangeRef.current = onDraftChange
  const [isEmpty, setIsEmpty] = useState(() => isWireEmpty(draft))

  const readWire = useCallback(
    (): string =>
      hostRef.current ? serializeComposerSegments(readHostSegments(hostRef.current)) : '',
    [hostRef]
  )

  const publishWire = useCallback((wire: string) => {
    renderedWireRef.current = wire
    setIsEmpty(isWireEmpty(wire))
    if (wire !== draftRef.current) onDraftChangeRef.current(wire)
  }, [])

  const syncFromDom = useCallback(() => {
    const host = hostRef.current
    if (!host) return
    syncChipCushions(host)
    syncTrailingSentinel(host)
    publishWire(serializeComposerSegments(readHostSegments(host)))
    applyComposerHighlights(host)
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
    renderSegmentsToHost(host, parseComposerWire(draft), { createChip })
    setIsEmpty(isWireEmpty(draft))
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

  return { isEmpty, readWire, publishWire, syncFromDom, insertSegments }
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

  const { setVoicePartial, commitVoicePartial, clearVoicePartial, isPartialVisible } = voice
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
    }),
    [
      hostRef,
      insertReference,
      insertText,
      setVoicePartial,
      commitVoicePartial,
      clearVoicePartial,
      isPartialVisible,
    ]
  )
}

export const useRichComposer = (options: UseRichComposerOptions) => {
  const { hostRef, disabled, readOnly, nativeFieldSizing, canSend, onPasteImage, onSend } = options
  const editable = !disabled && !readOnly
  const composingRef = useRef(false)
  const composingEnterSeenRef = useRef(false)
  const confirmEnterPendingRef = useRef(false)
  const lastCompositionEndAtRef = useRef<number | null>(null)
  const resetComposition = useCallback(() => {
    composingRef.current = false
    composingEnterSeenRef.current = false
    confirmEnterPendingRef.current = false
    lastCompositionEndAtRef.current = null
  }, [])
  // An approval prompt or session fault flips contentEditable off mid-composition, and browsers do
  // not reliably emit `compositionend` then; without this reset Enter would stay swallowed.
  useEffect(() => {
    if (!editable) resetComposition()
  }, [editable, resetComposition])
  const [triggerQuery, setTriggerQuery] = useState<string | null>(null)
  const [hovered, setHovered] = useState<HoveredChip | null>(null)
  const resetOverlays = useCallback(() => {
    setTriggerQuery(null)
    setHovered(null)
  }, [])
  const { height, syncHeight } = useComposerSize(hostRef, nativeFieldSizing)
  const { resolveDisplay, createChip } = useComposerChips(options, composingRef)
  const { isEmpty, insertSegments, readWire, publishWire, syncFromDom } = useComposerDocument(
    options,
    composingRef,
    resetComposition,
    createChip,
    syncHeight,
    resetOverlays
  )
  const { picker, updateTrigger, closePicker, setDismissed, selectMention } = useMentionPicker(
    options,
    composingRef,
    editable,
    insertSegments,
    triggerQuery,
    setTriggerQuery
  )
  const voice = useVoicePartialHandle(hostRef, editable, insertSegments, closePicker, syncHeight)
  const handle = useComposerHandle(hostRef, editable, insertSegments, closePicker, voice)

  // Native `beforeinput` keeps Shift+Enter / numpad Enter as a literal `\n` instead of letting the
  // browser wrap new lines in `<div>`s.
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const onBeforeInput = (event: InputEvent) => {
      if (event.defaultPrevented) return
      if (event.inputType !== 'insertParagraph' && event.inputType !== 'insertLineBreak') return
      event.preventDefault()
      if (!editable) return
      ensureSelectionInHost(host)
      insertSegments(host, [{ type: 'text', text: '\n' }])
    }
    host.addEventListener('beforeinput', onBeforeInput)
    return () => host.removeEventListener('beforeinput', onBeforeInput)
  }, [editable, hostRef, insertSegments])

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
  }, [hostRef, syncFromDom, syncHeight, updateTrigger])

  const hostHandlers = buildRichComposerHandlers({
    hostRef,
    editable,
    disabled,
    canSend,
    canSendNow: options.canSendNow,
    hasVoicePartial: voice.isPartialVisible,
    onVoiceBlocked: options.onVoiceBlocked,
    composingRef,
    composingEnterSeenRef,
    confirmEnterPendingRef,
    lastCompositionEndAtRef,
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
