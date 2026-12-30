import { type RefObject, useCallback, useMemo, useRef, useState } from 'react'
import type { ComposerSegment } from './composer-doc.ts'
import { findHostTextRange, spliceTextRange } from './composer-dom.ts'
import { insertTextAtSavedCaret, isLiveHostRange } from './composer-insert-text.ts'
import { runExecCommand } from './rich-composer-handlers.ts'
import { createVoicePartialController } from './voice-provisional-span.ts'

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
  | { kind: 'commit'; text: string; caret: Range | null }
  | { kind: 'clear' }
  | { kind: 'revert'; polished: string; raw: string }

/** `execCommand` keeps the revert on the native undo stack; the splice is the fallback. */
const replacePolishedText = (host: HTMLElement, needle: string, replacement: string): boolean => {
  const range = findHostTextRange(host, needle)
  if (!range) return false
  host.focus({ preventScroll: true })
  const selection = host.ownerDocument.getSelection()
  if (selection) {
    selection.removeAllRanges()
    selection.addRange(range)
  }
  if (!runExecCommand(host.ownerDocument, 'insertText', replacement)) {
    spliceTextRange(range, replacement)
  }
  return true
}

/**
 * Binds the provisional voice span controller to a composer host ref. The span stays live through
 * `transcribing` so finalize replaces it at its DOM position; with no live span it uses `caret`.
 *
 * Async voice callbacks can land mid-IME composition. While `composingRef.current` is true, writes
 * collapse into a single pending slot (latest wins; a deferred `commit` is never cancelled by the
 * routine post-commit `clear`) and `flushVoiceWrites` replays it once composition ends or blurs.
 */
export const useVoicePartialHandle = (
  hostRef: RefObject<HTMLDivElement | null>,
  editable: boolean,
  insertSegments: InsertSegments,
  closePicker: () => void,
  syncHeight: () => void,
  options: VoicePartialHandleOptions = {}
) => {
  const { composingRef, nodeId, onUserRemove, onReplaced } = options
  const [hasVoicePartial, setHasVoicePartial] = useState(false)
  const pendingRef = useRef<PendingVoiceWrite | null>(null)
  const nodeIdRef = useRef(nodeId)
  if (nodeIdRef.current !== nodeId) {
    nodeIdRef.current = nodeId
    pendingRef.current = null
  }
  const latest = useRef({
    editable,
    insertSegments,
    closePicker,
    syncHeight,
    onUserRemove,
    onReplaced,
  })
  latest.current = { editable, insertSegments, closePicker, syncHeight, onUserRemove, onReplaced }
  const controller = useMemo(
    () =>
      createVoicePartialController({
        insertSegments: (host, segments) => latest.current.insertSegments(host, segments),
        isLiveCaret: isLiveHostRange,
        syncHeight: () => latest.current.syncHeight(),
        onVisibilityChange: setHasVoicePartial,
        onUserRemove: () => {
          // A user-deleted span must not be resurrected by a transcript queued before composition end.
          pendingRef.current = null
          latest.current.onUserRemove?.()
        },
      }),
    []
  )

  const applyWrite = useCallback(
    (write: PendingVoiceWrite) => {
      const host = hostRef.current
      if (!host) return
      if (write.kind === 'clear') {
        controller.clear()
        return
      }
      if (!latest.current.editable) return
      // A revert only rewrites committed draft text; it never touches a provisional span.
      if (write.kind === 'revert') {
        if (!replacePolishedText(host, write.polished, write.raw)) return
        latest.current.onReplaced?.()
        latest.current.syncHeight()
        return
      }
      // Belt-and-braces: never re-attach or fall back to caret insertion for a span the user deleted.
      if (controller.syncExternalRemoval(host)) return
      if (write.kind === 'partial') {
        controller.update(host, write.text, write.caret)
        return
      }
      if (!controller.commit(host, write.text)) {
        insertTextAtSavedCaret(host, write.text, write.caret, latest.current.insertSegments)
      }
      latest.current.closePicker()
    },
    [controller, hostRef]
  )

  const flushVoiceWrites = useCallback(() => {
    const pending = pendingRef.current
    if (!pending || composingRef?.current) return
    pendingRef.current = null
    applyWrite(pending)
  }, [applyWrite, composingRef])

  const runOrDefer = useCallback(
    (write: PendingVoiceWrite) => {
      if (!composingRef?.current) {
        flushVoiceWrites()
        applyWrite(write)
        return
      }
      // `resetVoice` clears right after `insertTranscript`; never let that teardown drop a commit.
      if (pendingRef.current?.kind === 'commit' && write.kind !== 'commit') return
      pendingRef.current = write
    },
    [applyWrite, composingRef, flushVoiceWrites]
  )

  const setVoicePartial = useCallback(
    (text: string, caret?: Range | null) => {
      runOrDefer(text ? { kind: 'partial', text, caret: caret ?? null } : { kind: 'clear' })
    },
    [runOrDefer]
  )

  const commitVoicePartial = useCallback(
    (text: string, caret?: Range | null) => {
      runOrDefer({ kind: 'commit', text, caret: caret ?? null })
    },
    [runOrDefer]
  )

  const clearVoicePartial = useCallback(() => runOrDefer({ kind: 'clear' }), [runOrDefer])

  const revertVoicePolish = useCallback(
    (polished: string, raw: string) => runOrDefer({ kind: 'revert', polished, raw }),
    [runOrDefer]
  )

  const detectExternalRemoval = useCallback(
    (host: HTMLElement | null) => (host ? controller.syncExternalRemoval(host) : false),
    [controller]
  )

  const isPartialVisible = useCallback(() => {
    const host = hostRef.current
    return host ? controller.hasVisiblePartial(host) : false
  }, [controller, hostRef])

  return {
    hasVoicePartial,
    isPartialVisible,
    setVoicePartial,
    commitVoicePartial,
    clearVoicePartial,
    revertVoicePolish,
    detectExternalRemoval,
    flushVoiceWrites,
  }
}
