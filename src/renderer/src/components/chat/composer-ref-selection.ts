import { EditorSelection } from '@codemirror/state'
import type { ComposerRefRange } from './composer-markdown-ext.ts'

const clamp = (pos: number, docLength: number): number => Math.max(0, Math.min(pos, docLength))

export const overlappingRef = (
  refs: readonly ComposerRefRange[],
  from: number,
  to = from
): ComposerRefRange | undefined => {
  let low = 0
  let high = refs.length
  while (low < high) {
    const mid = (low + high) >>> 1
    const ref = refs[mid]
    if (ref && ref.to <= from) low = mid + 1
    else high = mid
  }
  const ref = refs[low]
  return ref && ref.from < to ? ref : undefined
}

export const snapComposerSelection = (
  selection: EditorSelection,
  refs: readonly ComposerRefRange[],
  docLength: number
): EditorSelection | null => {
  const ranges = selection.ranges.map((range) => {
    if (range.empty) {
      const chip = overlappingRef(refs, range.head)
      if (!chip) {
        const head = clamp(range.head, docLength)
        return head === range.head
          ? range
          : EditorSelection.cursor(
              head,
              range.assoc,
              range.bidiLevel ?? undefined,
              range.goalColumn
            )
      }
      const edge = range.head - chip.from <= chip.to - range.head ? chip.from : chip.to
      return EditorSelection.cursor(
        clamp(edge, docLength),
        range.assoc,
        range.bidiLevel ?? undefined,
        range.goalColumn
      )
    }
    const isForward = range.anchor <= range.head
    const anchor = clamp(expandOutward(range.anchor, !isForward, refs), docLength)
    const head = clamp(expandOutward(range.head, isForward, refs), docLength)
    return EditorSelection.range(anchor, head, range.goalColumn)
  })
  const unchanged = ranges.every(
    (range, index) =>
      range.anchor === selection.ranges[index]?.anchor &&
      range.head === selection.ranges[index]?.head
  )
  if (unchanged) return null
  return EditorSelection.create(ranges, selection.mainIndex)
}

const expandOutward = (
  pos: number,
  towardEnd: boolean,
  refs: readonly ComposerRefRange[]
): number => {
  const chip = overlappingRef(refs, pos)
  if (!chip) return pos
  return towardEnd ? chip.to : chip.from
}

export const composerRefTrailingSpace = (docText: string, insertEnd: number): string => {
  const next = docText[insertEnd]
  return next !== undefined && /\s/.test(next) ? '' : ' '
}
