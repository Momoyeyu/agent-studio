import { useEffect } from 'react'
import { resolveComposerChipDisplay } from '../reference-display.ts'
import { REF_DATA_ATTR } from '../reference-tokens.ts'
import { getNodeDirectorySnapshot } from '../store-node-directory.ts'
import {
  hasReferenceSegment,
  readFragmentSegments,
  writeSegmentsToDataTransfer,
} from './chat/composer-ref-clipboard.ts'

export const useReferenceCopy = (): void => {
  useEffect(() => {
    const onCopy = (event: ClipboardEvent) => {
      if (event.defaultPrevented || !event.clipboardData) return
      const selection = document.getSelection()
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return
      const fragment = selection.getRangeAt(0).cloneContents()
      if (!fragment.querySelector(`[${REF_DATA_ATTR}]`)) return
      const segments = readFragmentSegments(fragment)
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
