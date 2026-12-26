import { type RefObject, useCallback, useMemo, useRef, useState } from 'react'
import type { AgentNode } from '../../../../shared/types.ts'
import type { ChatAttachment } from '../../store-chat.ts'
import { useTaskNodeDirectory } from '../../store-node-directory.ts'
import type { ComposerSegment } from './composer-doc.ts'
import { findHostTrigger } from './composer-dom.ts'
import {
  buildMentionSections,
  flattenMentionSections,
  type MentionItem,
  mentionTargetOf,
} from './mention-items.ts'
import { ensureSelectionInHost, needsTrailingSpace } from './rich-composer-handlers.ts'
import { useNodeFiles } from './use-node-files.ts'

interface PickerOptions {
  node: Pick<AgentNode, 'id' | 'task_id' | 'cwd'>
  hostRef: RefObject<HTMLDivElement | null>
  attachments: readonly ChatAttachment[]
}

export const useMentionPicker = (
  { node: { id: nodeId, task_id: taskId, cwd }, hostRef, attachments }: PickerOptions,
  composingRef: RefObject<boolean>,
  editable: boolean,
  insertSegments: (host: HTMLElement, segments: ComposerSegment[]) => void,
  triggerQuery: string | null,
  setTriggerQuery: (query: string | null) => void
) => {
  const [dismissed, setDismissed] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const pickerOpen = editable && !dismissed && triggerQuery !== null
  const taskNodes = useTaskNodeDirectory(pickerOpen ? taskId : null)
  const { files, dirs } = useNodeFiles(nodeId, cwd, pickerOpen)
  const closePicker = useCallback(() => {
    setTriggerQuery(null)
    setDismissed(false)
    setActiveIndex(0)
  }, [setTriggerQuery])

  const queryRef = useRef(triggerQuery)
  queryRef.current = triggerQuery
  const updateTrigger = useCallback(() => {
    const host = hostRef.current
    if (!host || !editable || composingRef.current) {
      setTriggerQuery(null)
      return
    }
    const found = findHostTrigger(host)
    const next = found ? found.trigger.query : null
    if (next !== queryRef.current) setActiveIndex(0)
    queryRef.current = next
    setTriggerQuery(next)
  }, [composingRef, editable, hostRef, setTriggerQuery])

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
      closePicker()
    },
    [closePicker, hostRef, insertSegments]
  )

  return {
    closePicker,
    setDismissed,
    updateTrigger,
    selectMention,
    picker: {
      open: pickerOpen,
      sections,
      items,
      activeIndex: clampedIndex,
      showFileHint: pickerOpen && triggerQuery === '' && (files.length > 0 || dirs.length > 0),
      setActiveIndex,
      select: selectMention,
    },
  }
}
