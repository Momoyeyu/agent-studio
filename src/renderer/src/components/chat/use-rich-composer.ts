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
import { resolveComposerChipDisplay } from '../../reference-display.ts'
import type { ReferenceTarget } from '../../reference-tokens.ts'
import type { ChatAttachment } from '../../store-chat.ts'
import {
  getNodeDirectorySnapshot,
  subscribeNodeDirectory,
  useTaskNodeDirectory,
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
  findHostTrigger,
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
import { measureComposerHeight } from './composer-preview.ts'
import {
  buildMentionSections,
  flattenMentionSections,
  type MentionItem,
  mentionTargetOf,
} from './mention-items.ts'
import {
  buildRichComposerHandlers,
  ensureSelectionInHost,
  needsTrailingSpace,
  runExecCommand,
} from './rich-composer-handlers.ts'
import { useNodeFiles } from './use-node-files.ts'

export interface UseRichComposerOptions {
  nodeId: string
  taskId: string
  draft: string
  attachments: readonly ChatAttachment[]
  disabled: boolean
  readOnly: boolean
  canSend: boolean
  nativeFieldSizing: boolean
  hostRef: RefObject<HTMLDivElement | null>
  iconTemplatesRef: RefObject<HTMLDivElement | null>
  onDraftChange: (next: string) => void
  onPasteImage: () => void
  onSend: () => void
}

export const useRichComposer = ({
  nodeId,
  taskId,
  draft,
  attachments,
  disabled,
  readOnly,
  canSend,
  nativeFieldSizing,
  hostRef,
  iconTemplatesRef,
  onDraftChange,
  onPasteImage,
  onSend,
}: UseRichComposerOptions) => {
  const composingRef = useRef(false)
  const lastCompositionEndAtRef = useRef<number | null>(null)
  const renderedWireRef = useRef<string | null>(null)
  const renderedNodeRef = useRef<string>(nodeId)
  const draftRef = useRef(draft)
  const attachmentsRef = useRef(attachments)
  const onDraftChangeRef = useRef(onDraftChange)
  const triggerQueryRef = useRef<string | null>(null)
  draftRef.current = draft
  attachmentsRef.current = attachments
  onDraftChangeRef.current = onDraftChange

  const [height, setHeight] = useState<number | undefined>(undefined)
  const [isEmpty, setIsEmpty] = useState(() => isWireEmpty(draft))
  const [triggerQuery, setTriggerQuery] = useState<string | null>(null)
  const [dismissed, setDismissed] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const [hovered, setHovered] = useState<HoveredChip | null>(null)

  const directory = useSyncExternalStore(subscribeNodeDirectory, getNodeDirectorySnapshot)
  const taskNodes = useTaskNodeDirectory(taskId)
  const editable = !disabled && !readOnly
  const pickerOpen = editable && !dismissed && triggerQuery !== null
  const { files, dirs } = useNodeFiles(nodeId, pickerOpen)

  const resolveDisplay = useCallback((target: ReferenceTarget) => {
    const ids = attachmentsRef.current.map((attachment) => attachment.filePath)
    return resolveComposerChipDisplay(target, getNodeDirectorySnapshot(), ids)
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

  const syncHeight = useCallback(() => {
    if (nativeFieldSizing) return
    const next = measureComposerHeight(hostRef.current)
    setHeight((prev) => (prev === next ? prev : next))
  }, [hostRef, nativeFieldSizing])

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

  const updateTrigger = useCallback(() => {
    const host = hostRef.current
    if (!host || !editable || composingRef.current) {
      setTriggerQuery(null)
      return
    }
    const found = findHostTrigger(host)
    const next = found ? found.trigger.query : null
    if (next !== triggerQueryRef.current) setActiveIndex(0)
    triggerQueryRef.current = next
    setTriggerQuery(next)
  }, [editable, hostRef])

  // External draft changes only (node switch, draft restore, edit-prompt). Typing keeps
  // `renderedWireRef` in sync so this never rebuilds the DOM under the caret.
  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host || composingRef.current) return
    if (nodeId === renderedNodeRef.current && draft === renderedWireRef.current) return
    renderedNodeRef.current = nodeId
    renderedWireRef.current = draft
    triggerQueryRef.current = null
    renderSegmentsToHost(host, parseComposerWire(draft), { createChip })
    setIsEmpty(isWireEmpty(draft))
    setTriggerQuery(null)
    setHovered(null)
    applyComposerHighlights(host)
    syncHeight()
  }, [createChip, draft, hostRef, nodeId, syncHeight])

  // Live node rename / deletion / image add-remove: patches chip labels only, never text or caret.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `directory` and `attachments` are the change signals
  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host || composingRef.current) return
    refreshChipDisplays(host, resolveDisplay)
  }, [attachments, directory, hostRef, resolveDisplay])

  useEffect(() => clearComposerHighlights, [])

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
      triggerQueryRef.current = null
      setTriggerQuery(null)
      setDismissed(false)
    },
    [editable, hostRef, insertSegments]
  )

  const sections = useMemo(
    () =>
      pickerOpen
        ? buildMentionSections(triggerQuery, {
            nodes: taskNodes,
            currentNodeId: nodeId,
            dirs,
            files,
            attachments: attachments.map((a) => ({ filePath: a.filePath, name: a.name })),
          })
        : [],
    [attachments, dirs, files, nodeId, pickerOpen, taskNodes, triggerQuery]
  )
  const items = useMemo(() => flattenMentionSections(sections), [sections])
  const clampedIndex = items.length > 0 ? Math.min(activeIndex, items.length - 1) : 0

  const selectMention = useCallback(
    (item: MentionItem) => {
      const host = hostRef.current
      if (!host) return
      const found = findHostTrigger(host)
      const selection = host.ownerDocument.getSelection()
      if (found && selection) {
        selection.removeAllRanges()
        selection.addRange(found.range)
      } else {
        host.focus()
        ensureSelectionInHost(host)
      }
      const target = mentionTargetOf(item)
      const segments: ComposerSegment[] = needsTrailingSpace(found?.range)
        ? [
            { type: 'ref', target },
            { type: 'text', text: ' ' },
          ]
        : [{ type: 'ref', target }]
      insertSegments(host, segments)
      triggerQueryRef.current = null
      setTriggerQuery(null)
      setDismissed(false)
      setActiveIndex(0)
    },
    [hostRef, insertSegments]
  )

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

  const refreshDisplays = useCallback(
    (host: HTMLElement) => refreshChipDisplays(host, resolveDisplay),
    [resolveDisplay]
  )

  const handle: ComposerEditorHandle = useMemo(
    () => ({
      getElement: () => hostRef.current,
      focus: () => hostRef.current?.focus({ preventScroll: true }),
      moveCaretToEnd: () => {
        const host = hostRef.current
        if (host) placeCaretAtEnd(host)
      },
      insertReference,
    }),
    [hostRef, insertReference]
  )

  const hostHandlers = buildRichComposerHandlers({
    hostRef,
    editable,
    disabled,
    canSend,
    composingRef,
    lastCompositionEndAtRef,
    pickerOpen,
    items,
    activeIndex: clampedIndex,
    hovered,
    resolveDisplay,
    insertSegments,
    selectMention,
    setActiveIndex,
    setDismissed,
    setTriggerQuery: (next) => {
      triggerQueryRef.current = next
      setTriggerQuery(next)
    },
    setHovered,
    readWire,
    publishWire,
    syncFromDom,
    syncHeight,
    updateTrigger,
    refreshDisplays,
    onPasteImage,
    onSend,
  })

  return {
    editable,
    height: nativeFieldSizing ? undefined : height,
    isEmpty,
    hovered,
    handle,
    picker: {
      open: pickerOpen,
      sections,
      items,
      activeIndex: clampedIndex,
      showFileHint: pickerOpen && triggerQuery === '' && (files.length > 0 || dirs.length > 0),
      setActiveIndex,
      select: selectMention,
    },
    hostHandlers,
  }
}
