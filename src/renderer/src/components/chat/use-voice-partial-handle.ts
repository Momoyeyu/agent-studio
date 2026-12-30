import { type RefObject, useMemo, useRef, useState } from 'react'
import {
  clearVoicePolishRevert,
  getVoicePolishRevert,
  retainVoicePolishRevert,
} from '../../voice-polish-revert.ts'
import type { ComposerSegment } from './composer-doc.ts'
import { committedVoiceRange, matchesVoiceRange, spliceTextRange } from './composer-dom.ts'
import { insertTextAtSavedCaret, isLiveHostRange } from './composer-insert-text.ts'
import { runExecCommand } from './rich-composer-handlers.ts'
import {
  createVoicePartialController,
  type VoicePartialController,
} from './voice-provisional-span.ts'

type InsertSegments = (host: HTMLElement, segments: ComposerSegment[]) => void

export interface VoicePartialHandleOptions {
  /** While `true`, every voice DOM write is deferred so IME preedit in WKWebView is never torn down. */
  composingRef?: RefObject<boolean>
  /** Session key: pending writes are dropped on node switch so they never land in another draft. */
  nodeId?: string
  /** Fired when the user removed the provisional span from the composer (not a host re-render). */
  onUserRemove?: () => void
  /** Fired after a revert rewrote committed draft text, so the composer republishes its wire value. */
  onReplaced?: () => void
}

type PendingVoiceWrite =
  | { kind: 'partial'; text: string; caret: Range | null }
  | { kind: 'commit'; text: string; caret: Range | null; raw?: string }
  | { kind: 'clear' }
  | { kind: 'revert'; polished: string; raw: string; range: Range }

/** `execCommand` keeps the revert on the native undo stack; the splice is the fallback. */
const replacePolishedText = (host: HTMLElement, range: Range, replacement: string) => {
  host.focus({ preventScroll: true })
  const selection = host.ownerDocument.getSelection()
  if (selection) {
    selection.removeAllRanges()
    selection.addRange(range)
  }
  if (!selection || !runExecCommand(host.ownerDocument, 'insertText', replacement)) {
    spliceTextRange(range, replacement)
  }
}

interface VoiceEditor extends VoicePartialHandleOptions {
  hostRef: RefObject<HTMLDivElement | null>
  editable: boolean
  insertSegments: InsertSegments
  closePicker: () => void
  syncHeight: () => void
}

interface VoiceEdits {
  pending: PendingVoiceWrite | null
  committed: Range | null
}

const writeVoice = (
  editor: VoiceEditor,
  controller: VoicePartialController,
  edits: VoiceEdits,
  write: PendingVoiceWrite
) => {
  const host = editor.hostRef.current
  if (!host) return
  if (write.kind === 'clear') return controller.clear()
  if (!editor.editable) return
  if (write.kind === 'revert') {
    if (!matchesVoiceRange(host, write.range, write.polished)) return
    replacePolishedText(host, write.range, write.raw)
    editor.onReplaced?.()
    editor.syncHeight()
    return
  }
  if (controller.syncExternalRemoval(host)) return
  if (write.kind === 'partial') return controller.update(host, write.text, write.caret)
  if (!controller.commit(host, write.text)) {
    insertTextAtSavedCaret(host, write.text, write.caret, editor.insertSegments)
  }
  if (editor.nodeId && write.raw && write.raw !== write.text) {
    edits.committed = committedVoiceRange(host, write.text)
    if (edits.committed) retainVoicePolishRevert(editor.nodeId, write.raw, write.text)
  }
  editor.closePicker()
}

const createVoiceEdits = (
  owner: string | undefined,
  editor: RefObject<VoiceEditor>,
  controller: VoicePartialController,
  edits: VoiceEdits
) => {
  const flushVoiceWrites = () => {
    if (!edits.pending || editor.current.composingRef?.current || editor.current.nodeId !== owner)
      return
    const write = edits.pending
    edits.pending = null
    writeVoice(editor.current, controller, edits, write)
  }

  const enqueue = (write: PendingVoiceWrite) => {
    if (editor.current.nodeId !== owner) return
    flushVoiceWrites()
    if (edits.pending?.kind === 'commit' && write.kind !== 'commit') return
    edits.pending = write
    flushVoiceWrites()
  }

  return {
    flushVoiceWrites,
    setVoicePartial: (text: string, caret: Range | null = null) =>
      enqueue(text ? { kind: 'partial', text, caret } : { kind: 'clear' }),
    commitVoicePartial: (text: string, caret: Range | null = null, raw?: string) =>
      enqueue({ kind: 'commit', text, caret, raw }),
    clearVoicePartial: () => enqueue({ kind: 'clear' }),
    revertVoicePolish: (polished: string, raw: string) => {
      const range = edits.committed
      edits.committed = null
      if (range) enqueue({ kind: 'revert', polished, raw, range })
    },
    detectExternalRemoval: (host: HTMLElement | null) => {
      if (!host) return false
      if (edits.committed && owner) {
        const pair = getVoicePolishRevert(owner)
        if (!pair || !matchesVoiceRange(host, edits.committed, pair.polished)) {
          edits.committed = null
          clearVoicePolishRevert(owner)
        }
      }
      return controller.syncExternalRemoval(host)
    },
    isPartialVisible: () => {
      const host = editor.current.hostRef.current
      return host ? controller.hasVisiblePartial(host) : false
    },
  }
}

export const useVoicePartialHandle = (
  hostRef: RefObject<HTMLDivElement | null>,
  editable: boolean,
  insertSegments: InsertSegments,
  closePicker: () => void,
  syncHeight: () => void,
  options: VoicePartialHandleOptions = {}
) => {
  const [hasVoicePartial, setHasVoicePartial] = useState(false)
  const current = { ...options, hostRef, editable, insertSegments, closePicker, syncHeight }
  const editor = useRef(current)
  editor.current = current
  const edits = useRef<VoiceEdits>({ pending: null, committed: null })
  const controller = useMemo(
    () =>
      createVoicePartialController({
        insertSegments: (host, segments) => editor.current.insertSegments(host, segments),
        isLiveCaret: isLiveHostRange,
        syncHeight: () => editor.current.syncHeight(),
        onVisibilityChange: setHasVoicePartial,
        onUserRemove: () => {
          edits.current.pending = null
          editor.current.onUserRemove?.()
        },
      }),
    []
  )
  const actions = useMemo(() => {
    const next = { pending: null, committed: null }
    edits.current = next
    return createVoiceEdits(options.nodeId, editor, controller, next)
  }, [options.nodeId, controller])
  return { hasVoicePartial, ...actions }
}
