import { isolateHistory } from '@codemirror/commands'
import type { Range } from '@codemirror/state'
import { Decoration, type EditorView, WidgetType } from '@codemirror/view'
import {
  REFERENCE_CHIP_CLASS,
  REFERENCE_CHIP_INVALID_CLASS,
  type ReferenceDisplay,
} from '../../reference-display.ts'
import {
  formatReferenceToken,
  type ReferenceKind,
  type ReferenceTarget,
  referenceDataAttributes,
} from '../../reference-tokens.ts'
import { parseComposerWire } from './composer-doc.ts'
import type { HoveredChip } from './composer-handle.ts'
import type { ComposerRefRange } from './composer-markdown-ext.ts'
import {
  type ChipDisplayResolver,
  hasClipboardImage,
  readClipboardWire,
  writeSegmentsToDataTransfer,
} from './composer-ref-clipboard.ts'
import { composerRefTrailingSpace } from './composer-ref-selection.ts'

export const REF_LABEL_ATTR = 'data-as-ref-label'

export interface ChipDisplayProvider {
  resolve: ChipDisplayResolver
  getIconSvg: (kind: ReferenceKind) => Element | null
}

export type ChipHoverListener = (hovered: HoveredChip | null) => void

const hoverByView = new WeakMap<EditorView, ChipHoverListener>()
export const setChipHoverListener = (view: EditorView, listener: ChipHoverListener | null) => {
  if (listener) hoverByView.set(view, listener)
  else hoverByView.delete(view)
}

const applyChipDisplay = (chip: HTMLElement, display: ReferenceDisplay): void => {
  const label = chip.querySelector(`[${REF_LABEL_ATTR}]`)
  if (label) label.textContent = display.label
  chip.className = display.missing ? REFERENCE_CHIP_INVALID_CLASS : REFERENCE_CHIP_CLASS
  chip.setAttribute('data-ref-missing', String(display.missing))
}

export class ComposerChipWidget extends WidgetType {
  constructor(
    readonly target: ReferenceTarget,
    readonly raw: string,
    private readonly display: ReferenceDisplay,
    private readonly icon: Element | null
  ) {
    super()
  }

  override eq(other: ComposerChipWidget): boolean {
    return (
      other.raw === this.raw &&
      other.display.label === this.display.label &&
      other.display.missing === this.display.missing
    )
  }

  toDOM(view: EditorView): HTMLElement {
    const chip = document.createElement('span')
    chip.contentEditable = 'false'
    chip.dataset.refKind = this.target.kind
    chip.setAttribute('data-testid', 'composer-chip')
    for (const [name, value] of Object.entries(referenceDataAttributes(this.target))) {
      chip.setAttribute(name, value)
    }
    chip.title = this.raw
    if (this.icon) {
      const icon = this.icon.cloneNode(true) as Element
      icon.classList.add('mr-[3px]', 'inline-block', 'align-[-0.15em]')
      chip.appendChild(icon)
    }
    const label = document.createElement('span')
    label.setAttribute(REF_LABEL_ATTR, '')
    chip.appendChild(label)
    applyChipDisplay(chip, this.display)
    const chipClasses = this.display.missing ? REFERENCE_CHIP_INVALID_CLASS : REFERENCE_CHIP_CLASS
    chip.className = [
      'inline-flex items-baseline rounded-[3px] px-[3px] cursor-default select-none',
      chipClasses,
    ].join(' ')
    chip.addEventListener('mouseenter', () => {
      hoverByView.get(view)?.({ target: this.target, rect: chip.getBoundingClientRect() })
    })
    chip.addEventListener('mouseleave', () => hoverByView.get(view)?.(null))
    chip.addEventListener('mousedown', (event) => {
      event.preventDefault()
      const pos = view.posAtDOM(chip)
      const box = chip.getBoundingClientRect()
      const after = event.clientX > (box.left + box.right) / 2
      view.dispatch({
        selection: { anchor: pos + (after ? this.raw.length : 0) },
        scrollIntoView: false,
      })
      view.focus()
    })
    return chip
  }

  override ignoreEvent(): boolean {
    return false
  }
}

export const buildChipDecorations = (
  refs: readonly ComposerRefRange[],
  doc: string,
  provider: ChipDisplayProvider
): Range<Decoration>[] =>
  refs.map((ref) =>
    Decoration.replace({
      widget: new ComposerChipWidget(
        ref.target,
        doc.slice(ref.from, ref.to),
        provider.resolve(ref.target),
        provider.getIconSvg(ref.target.kind)
      ),
    }).range(ref.from, ref.to)
  )

export const atomicChipRangeSet = (refs: readonly ComposerRefRange[]) =>
  Decoration.set(refs.map((ref) => Decoration.mark({}).range(ref.from, ref.to)))

export const insertReferenceToken = (
  view: EditorView,
  target: ReferenceTarget,
  replaceRange?: { from: number; to: number }
) => {
  const main = view.state.selection.main
  const from = replaceRange?.from ?? main.from
  const to = replaceRange?.to ?? main.to
  const token = formatReferenceToken(target)
  const insert = token + composerRefTrailingSpace(view.state.doc.toString(), to)
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + insert.length },
    annotations: [isolateHistory.of('full')],
    userEvent: 'input',
    scrollIntoView: true,
  })
  view.focus()
}

export const handleComposerCopy = (
  event: ClipboardEvent,
  view: EditorView,
  resolve: ChipDisplayResolver
): boolean => {
  const { main } = view.state.selection
  if (main.empty || !event.clipboardData) return false
  const slice = view.state.sliceDoc(main.from, main.to)
  const segments = parseComposerWire(slice)
  writeSegmentsToDataTransfer(event.clipboardData, segments, resolve)
  event.preventDefault()
  return true
}

export const handleComposerCut = (
  event: ClipboardEvent,
  view: EditorView,
  resolve: ChipDisplayResolver,
  canEdit: boolean
): boolean => {
  if (!handleComposerCopy(event, view, resolve)) return false
  if (!canEdit) return true
  const { main } = view.state.selection
  view.dispatch({
    changes: { from: main.from, to: main.to },
    annotations: [isolateHistory.of('full')],
    userEvent: 'delete.cut',
    scrollIntoView: true,
  })
  return true
}

export interface ComposerPasteOptions {
  canEdit: boolean
  canPasteImage: boolean
  onPasteImage: () => void
}

export const handleComposerPaste = (
  event: ClipboardEvent,
  view: EditorView,
  options: ComposerPasteOptions
): boolean => {
  const dt = event.clipboardData
  if (!dt) return false
  if (hasClipboardImage(dt)) {
    event.preventDefault()
    if (options.canPasteImage) options.onPasteImage()
    return true
  }
  event.preventDefault()
  if (!options.canEdit) return true
  const read = readClipboardWire(dt)
  if (!read?.wire) return true
  const { main } = view.state.selection
  const insert = read.wire
  view.dispatch({
    changes: { from: main.from, to: main.to, insert },
    selection: { anchor: main.from + insert.length },
    annotations: [isolateHistory.of('full')],
    userEvent: 'input.paste',
    scrollIntoView: true,
  })
  return true
}
