import { type RefObject, useCallback, useMemo, useRef, useState } from 'react'
import type { ComposerSegment } from './composer-doc.ts'
import { insertTextAtSavedCaret, isLiveHostRange } from './composer-insert-text.ts'
import { createVoicePartialController } from './voice-provisional-span.ts'

type InsertSegments = (host: HTMLElement, segments: ComposerSegment[]) => void

/**
 * Binds the provisional voice span controller to a composer host ref. The span stays live through
 * `transcribing` so finalize replaces it at its DOM position; with no live span it uses `caret`.
 */
export const useVoicePartialHandle = (
  hostRef: RefObject<HTMLDivElement | null>,
  editable: boolean,
  insertSegments: InsertSegments,
  closePicker: () => void,
  syncHeight: () => void
) => {
  const [hasVoicePartial, setHasVoicePartial] = useState(false)
  const latest = useRef({ insertSegments, closePicker, syncHeight })
  latest.current = { insertSegments, closePicker, syncHeight }
  const controller = useMemo(
    () =>
      createVoicePartialController({
        insertSegments: (host, segments) => latest.current.insertSegments(host, segments),
        isLiveCaret: isLiveHostRange,
        syncHeight: () => latest.current.syncHeight(),
        onVisibilityChange: setHasVoicePartial,
      }),
    []
  )

  const setVoicePartial = useCallback(
    (text: string, caret?: Range | null) => {
      const host = hostRef.current
      // Clearing still runs when an approval prompt turns the composer read-only mid-recording.
      if (!host || (!editable && text)) return
      controller.update(host, text, caret ?? null)
    },
    [controller, editable, hostRef]
  )

  const commitVoicePartial = useCallback(
    (text: string, caret?: Range | null) => {
      const host = hostRef.current
      if (!host || !editable) return
      if (!controller.commit(host, text)) {
        insertTextAtSavedCaret(host, text, caret, latest.current.insertSegments)
      }
      latest.current.closePicker()
    },
    [controller, editable, hostRef]
  )

  const clearVoicePartial = useCallback(() => controller.clear(), [controller])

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
  }
}
