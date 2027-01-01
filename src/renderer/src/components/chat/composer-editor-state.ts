import {
  type ChangeDesc,
  EditorState,
  type RangeSet,
  type RangeValue,
  StateEffect,
  StateField,
} from '@codemirror/state'
import { type DecorationSet, EditorView } from '@codemirror/view'
import {
  type ComposerRefRange,
  type ParsedComposerMarkdown,
  parseComposerMarkdown,
} from './composer-markdown-ext.ts'
import {
  type BuiltComposerDecorations,
  buildComposerDecorations,
  type ComposerViewMode,
} from './composer-md-decorations.ts'
import {
  atomicChipRangeSet,
  buildChipDecorations,
  type ChipDisplayProvider,
} from './composer-ref-chips.ts'
import { snapComposerSelection } from './composer-ref-selection.ts'

export const setComposerComposingEffect = StateEffect.define<boolean>()
export const refreshComposerDecorationsEffect = StateEffect.define<null>()
export const setComposerViewModeEffect = StateEffect.define<ComposerViewMode>()

interface ComposerDecorationValue extends BuiltComposerDecorations {
  viewMode: ComposerViewMode
  parsed: ParsedComposerMarkdown | null
  chips: ReturnType<typeof buildChipDecorations>
  atomic: DecorationSet
}

export interface ComposerDecorationOptions {
  initialViewMode: ComposerViewMode
  getChipProvider: () => ChipDisplayProvider
}

const composerComposingField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    let next = value
    for (const effect of tr.effects) {
      if (effect.is(setComposerComposingEffect)) next = effect.value
    }
    return next
  },
})

export const isComposerComposing = (state: EditorState): boolean =>
  state.field(composerComposingField, false) ?? false

const mapRefs = (refs: readonly ComposerRefRange[], changes: ChangeDesc): ComposerRefRange[] =>
  refs
    .map((ref) => ({
      ...ref,
      from: changes.mapPos(ref.from, 1),
      to: changes.mapPos(ref.to, -1),
    }))
    .filter((ref) => ref.to > ref.from)

const unchangedReveal = (value: ComposerDecorationValue, selection: EditorState['selection']) => {
  if (value.viewMode === 'source') return true
  const { stableCaret } = value
  const { main } = selection
  return (
    stableCaret &&
    selection.ranges.length === 1 &&
    main.empty &&
    main.head >= stableCaret.from &&
    main.head <= stableCaret.to
  )
}

export const createComposerDecorationField = (options: ComposerDecorationOptions) => {
  const build = (
    state: EditorState,
    viewMode: ComposerViewMode,
    previous?: ComposerDecorationValue,
    refresh = false
  ): ComposerDecorationValue => {
    const parsed = previous?.parsed ?? parseComposerMarkdown(state.doc.toString())
    const { refs, doc } = parsed
    const reuse = previous?.parsed && !refresh
    const chips = reuse
      ? previous.chips
      : buildChipDecorations(refs, doc, options.getChipProvider())
    const atomic = previous?.parsed ? previous.atomic : atomicChipRangeSet(refs)
    const built = buildComposerDecorations({
      state,
      viewMode,
      parsed,
      chipDecorations: () => chips,
    })
    return { ...built, viewMode, parsed, chips, atomic }
  }

  const field = StateField.define<ComposerDecorationValue>({
    create: (state) => build(state, options.initialViewMode),
    update(value, tr) {
      let viewMode = value.viewMode
      let refresh = false
      for (const effect of tr.effects) {
        if (effect.is(setComposerViewModeEffect)) viewMode = effect.value
        if (effect.is(refreshComposerDecorationsEffect)) refresh = true
      }
      const composing = tr.state.field(composerComposingField)
      const wasComposing = tr.startState.field(composerComposingField)
      if (composing && wasComposing && viewMode === value.viewMode) {
        if (!tr.docChanged) return value
        const refs = mapRefs(value.refs, tr.changes)
        return {
          viewMode,
          refs,
          decorationSet: value.decorationSet.map(tr.changes),
          atomic: atomicChipRangeSet(refs),
          parsed: null,
          chips: [],
          stableCaret: null,
        }
      }
      if (tr.docChanged) return build(tr.state, viewMode)
      if (refresh || viewMode !== value.viewMode || (wasComposing && !composing)) {
        return build(tr.state, viewMode, value, refresh || wasComposing)
      }
      if (!tr.selection || unchangedReveal(value, tr.selection)) return value
      return build(tr.state, viewMode, value)
    },
    provide: (self) => [
      EditorView.decorations.from(self, (v) => v.decorationSet),
      EditorView.atomicRanges.of((view) => view.state.field(self).atomic as RangeSet<RangeValue>),
    ],
  })

  const chipSelectionFilter = EditorState.transactionFilter.of((tr) => {
    if (!tr.selection) return tr
    const deco = tr.state.field(field, false)
    if (!deco || deco.refs.length === 0) return tr
    if (tr.state.field(composerComposingField, false)) return tr
    const snapped = snapComposerSelection(tr.selection, deco.refs, tr.state.doc.length)
    return snapped ? [tr, { selection: snapped }] : tr
  })

  return {
    field,
    composingField: composerComposingField,
    extensions: [composerComposingField, field, chipSelectionFilter],
  }
}

export const composerRefreshEffects = {
  composing: (value: boolean) => setComposerComposingEffect.of(value),
  viewMode: (mode: ComposerViewMode) => setComposerViewModeEffect.of(mode),
  refresh: () => refreshComposerDecorationsEffect.of(null),
}
