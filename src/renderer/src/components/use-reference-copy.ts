import { useEffect } from 'react'
import { resolveComposerChipDisplay } from '../reference-display.ts'
import { REF_DATA_ATTR } from '../reference-tokens.ts'
import { getNodeDirectorySnapshot } from '../store-node-directory.ts'
import { hasReferenceSegment, writeSegmentsToDataTransfer } from './chat/composer-clipboard.ts'
import { readContainerSegments } from './chat/composer-dom.ts'

/**
 * Lets users select rendered chips in sent bubbles or Report cards and paste them into any
 * composer (including the referenced node itself) with chip identity intact. Selections without
 * chips fall through to native copy, and the composer's own handler wins via `defaultPrevented`.
 */
export const useReferenceCopy = (): void => {
  useEffect(() => {
    const onCopy = (event: ClipboardEvent) => {
      if (event.defaultPrevented || !event.clipboardData) return
      const selection = document.getSelection()
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return
      const fragment = selection.getRangeAt(0).cloneContents()
      if (!fragment.querySelector(`[${REF_DATA_ATTR}]`)) return
      const segments = readContainerSegments(fragment)
      if (!hasReferenceSegment(segments)) return
      event.preventDefault()
      const directory = getNodeDirectorySnapshot()
      writeSegmentsToDataTransfer(event.clipboardData, segments, (target) =>
        resolveComposerChipDisplay(target, directory, [])
      )
    }
    document.addEventListener('copy', onCopy)
    return () => document.removeEventListener('copy', onCopy)
  }, [])
}
