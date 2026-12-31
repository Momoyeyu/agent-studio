import type { EditorView } from '@codemirror/view'
import { useCallback, useMemo, useRef, useState } from 'react'
import type { AgentNode } from '../../../../shared/types.ts'
import type { ChatAttachment } from '../../store-chat.ts'
import { useTaskNodeDirectory } from '../../store-node-directory.ts'
import type { ComposerRefRange } from './composer-markdown-ext.ts'
import { insertReferenceToken } from './composer-ref-chips.ts'
import {
  buildMentionSections,
  flattenMentionSections,
  type MentionItem,
  mentionTargetOf,
} from './mention-items.ts'
import { findMentionTrigger } from './mention-search.ts'
import { useNodeFiles } from './use-node-files.ts'

export interface ComposerMentionTrigger {
  start: number
  end: number
  query: string
}

export const findComposerMentionTrigger = (
  view: EditorView,
  refs: readonly ComposerRefRange[]
): ComposerMentionTrigger | null => {
  const main = view.state.selection.main
  if (!main.empty) return null
  const line = view.state.doc.lineAt(main.head)
  const lineText = view.state.doc.sliceString(line.from, line.to)
  const found = findMentionTrigger(lineText, main.head - line.from)
  if (!found) return null
  const start = line.from + found.start
  const end = line.from + found.end
  if (refs.some((ref) => ref.from < end && ref.to > start)) return null
  return { start, end, query: found.query }
}

export interface ComposerMentionOptions {
  node: Pick<AgentNode, 'id' | 'task_id' | 'cwd'>
  attachments: readonly ChatAttachment[]
  getView: () => EditorView | null
  getRefs: () => readonly ComposerRefRange[]
  isEditable: () => boolean
  isComposing: () => boolean
}

export type MentionKeyAction =
  | { kind: 'dismiss' }
  | { kind: 'move'; index: number }
  | { kind: 'select'; item: MentionItem }
  | null

// Pure keyboard routing for the mention popup (caller handles preventDefault/stopPropagation).
export const resolveMentionKeyAction = (
  key: string,
  shiftKey: boolean,
  items: readonly MentionItem[],
  currentIndex: number
): MentionKeyAction => {
  if (key === 'Escape') return { kind: 'dismiss' }
  if (items.length === 0) return null
  if (key === 'ArrowDown' || key === 'ArrowUp') {
    const delta = key === 'ArrowDown' ? 1 : -1
    const index = Math.min(currentIndex, items.length - 1)
    return { kind: 'move', index: (index + delta + items.length) % items.length }
  }
  if ((key === 'Enter' || key === 'Tab') && !shiftKey) {
    const item = items[Math.min(currentIndex, items.length - 1)]
    return item ? { kind: 'select', item } : null
  }
  return null
}

const useMentionSections = (
  isPickerOpen: boolean,
  query: string | null,
  node: Pick<AgentNode, 'id' | 'task_id' | 'cwd'>,
  attachments: readonly ChatAttachment[]
) => {
  const { id: nodeId, task_id: taskId, cwd } = node
  const taskNodes = useTaskNodeDirectory(isPickerOpen ? taskId : null)
  const { files, dirs } = useNodeFiles(nodeId, cwd, isPickerOpen)
  const sections = useMemo(
    () =>
      isPickerOpen && query !== null
        ? buildMentionSections(query, {
            nodes: taskNodes,
            currentNodeId: nodeId,
            dirs,
            files,
            attachments: attachments.map((item) => ({ filePath: item.filePath, name: item.name })),
          })
        : [],
    [attachments, dirs, files, isPickerOpen, nodeId, query, taskNodes]
  )
  const items = useMemo(() => flattenMentionSections(sections), [sections])
  return { sections, items, hasFiles: files.length > 0 || dirs.length > 0 }
}

const readNextMentionTrigger = (
  options: ComposerMentionOptions,
  prev: ComposerMentionTrigger | null
): { trigger: ComposerMentionTrigger | null; changed: boolean } => {
  const view = options.getView()
  if (!view || !options.isEditable() || options.isComposing()) {
    return { trigger: null, changed: prev !== null }
  }
  const found = findComposerMentionTrigger(view, options.getRefs())
  const changed =
    found?.start !== prev?.start || found?.end !== prev?.end || found?.query !== prev?.query
  return { trigger: found, changed }
}

export const useComposerMention = (options: ComposerMentionOptions) => {
  const { node, attachments } = options
  const [trigger, setTrigger] = useState<ComposerMentionTrigger | null>(null)
  const [dismissed, setDismissed] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const latest = useRef(options)
  latest.current = options
  const triggerRef = useRef(trigger)
  triggerRef.current = trigger
  const isPickerOpen = Boolean(trigger && !dismissed && options.isEditable())
  const { sections, items, hasFiles } = useMentionSections(
    isPickerOpen,
    trigger ? trigger.query : null,
    node,
    attachments
  )
  const clampedIndex = items.length > 0 ? Math.min(activeIndex, items.length - 1) : 0

  const updateTrigger = useCallback(() => {
    const { trigger: next, changed } = readNextMentionTrigger(latest.current, triggerRef.current)
    if (changed) setActiveIndex(0)
    setTrigger(next)
  }, [])
  const closePicker = useCallback(() => {
    setTrigger(null)
    setDismissed(false)
    setActiveIndex(0)
  }, [])
  const resetDismissed = useCallback(() => setDismissed(false), [])
  const selectItem = useCallback(
    (item: MentionItem) => {
      const view = latest.current.getView()
      if (!view) return
      const current = triggerRef.current
      insertReferenceToken(
        view,
        mentionTargetOf(item),
        current ? { from: current.start, to: current.end } : undefined
      )
      closePicker()
    },
    [closePicker]
  )

  const liveRef = useRef({ items, clampedIndex, dismissed })
  liveRef.current = { items, clampedIndex, dismissed }
  const handlePickerKey = useCallback(
    (event: KeyboardEvent): boolean => {
      const live = liveRef.current
      if (!triggerRef.current || live.dismissed || !latest.current.isEditable()) return false
      const action = resolveMentionKeyAction(
        event.key,
        event.shiftKey,
        live.items,
        live.clampedIndex
      )
      if (!action) return false
      event.preventDefault()
      if (action.kind === 'dismiss') {
        event.stopPropagation()
        setDismissed(true)
        setTrigger(null)
        return true
      }
      if (action.kind === 'move') {
        setActiveIndex(action.index)
        return true
      }
      selectItem(action.item)
      return true
    },
    [selectItem]
  )

  return {
    closePicker,
    resetDismissed,
    updateTrigger,
    selectItem,
    handlePickerKey,
    hasActiveTrigger: () => Boolean(triggerRef.current),
    picker: {
      open: isPickerOpen,
      sections,
      items,
      activeIndex: clampedIndex,
      showFileHint: isPickerOpen && trigger?.query === '' && hasFiles,
      setActiveIndex,
      select: selectItem,
    },
  }
}

export type ComposerMentionController = ReturnType<typeof useComposerMention>
