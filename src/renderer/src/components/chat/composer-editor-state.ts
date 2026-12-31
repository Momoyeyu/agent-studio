import {
  type ChangeDesc,
  EditorState,
  type RangeSet,
  type RangeValue,
  StateEffect,
  StateField,
} from '@codemirror/state'
import { type DecorationSet, EditorView } from '@codemirror/view'
import type { ComposerRefRange } from './composer-markdown-ext.ts'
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

export interface ComposerDecorationValue {
  decorationSet: DecorationSet
  refs: ComposerRefRange[]
  viewMode: ComposerViewMode
  isComposing: boolean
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
      from: changes.mapPos(ref.from),
      to: changes.mapPos(ref.to),
    }))
    .filter((ref) => ref.to > ref.from)

// IME compositions map decorations instead of rebuilding them mid-preedit (WebKit preedit safety).
export const createComposerDecorationField = (options: ComposerDecorationOptions) => {
  const build = (state: EditorState, viewMode: ComposerViewMode): BuiltComposerDecorations =>
    buildComposerDecorations({
      state,
      viewMode,
      chipDecorations: (refs, doc) => buildChipDecorations(refs, doc, options.getChipProvider()),
    })

  const field = StateField.define<ComposerDecorationValue>({
    create: (state) => {
      const built = build(state, options.initialViewMode)
      return {
        decorationSet: built.decorationSet,
        refs: built.refs,
        viewMode: options.initialViewMode,
        isComposing: state.field(composerComposingField, false) ?? false,
      }
    },
    update(value, tr) {
      let viewMode = value.viewMode
      let viewModeChanged = false
      let shouldRefresh = false
      let composingToggled = false
      for (const effect of tr.effects) {
        if (effect.is(setComposerViewModeEffect) && effect.value !== viewMode) {
          viewMode = effect.value
          viewModeChanged = true
        }
        if (effect.is(refreshComposerDecorationsEffect)) shouldRefresh = true
        if (effect.is(setComposerComposingEffect)) composingToggled = true
      }
      const isComposing = tr.state.field(composerComposingField)
      const wasComposing = tr.startState.field(composerComposingField)
      if (isComposing && wasComposing && !viewModeChanged && !composingToggled) {
        if (!tr.docChanged) return { ...value, viewMode, isComposing }
        return {
          ...value,
          viewMode,
          isComposing,
          decorationSet: value.decorationSet.map(tr.changes),
          refs: mapRefs(value.refs, tr.changes),
        }
      }
      if (tr.docChanged || tr.selection || viewModeChanged || shouldRefresh || composingToggled) {
        const built = build(tr.state, viewMode)
        return {
          decorationSet: built.decorationSet,
          refs: built.refs,
          viewMode,
          isComposing,
        }
      }
      return { ...value, isComposing }
    },
    provide: (self) => [
      EditorView.decorations.from(self, (v) => v.decorationSet),
      EditorView.atomicRanges.of(
        (view) => atomicChipRangeSet(view.state.field(self).refs) as RangeSet<RangeValue>
      ),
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
