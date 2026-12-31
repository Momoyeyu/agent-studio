import type { EditorSelection, EditorState, Range } from '@codemirror/state'
import { Decoration, type DecorationSet, WidgetType } from '@codemirror/view'
import type { SyntaxNode } from '@lezer/common'
import {
  type ComposerRefRange,
  childNodesNamed,
  parseComposerMarkdown,
} from './composer-markdown-ext.ts'

export type ComposerViewMode = 'rendered' | 'source'

export interface ComposerSelectionSpan {
  from: number
  to: number
  head: number
}

class BulletWidget extends WidgetType {
  override eq(): boolean {
    return true
  }
  toDOM(): HTMLElement {
    const el = document.createElement('span')
    el.className = 'as-composer-bullet'
    el.setAttribute('aria-hidden', 'true')
    el.setAttribute('data-composer-widget', 'bullet')
    el.textContent = '•'
    return el
  }
}

export class TaskCheckboxWidget extends WidgetType {
  constructor(
    readonly checked: boolean,
    readonly markerFrom: number,
    readonly markerTo: number
  ) {
    super()
  }
  override eq(other: TaskCheckboxWidget): boolean {
    return (
      other.checked === this.checked &&
      other.markerFrom === this.markerFrom &&
      other.markerTo === this.markerTo
    )
  }
  toDOM(): HTMLElement {
    const el = document.createElement('span')
    el.className = 'as-composer-task'
    el.setAttribute('role', 'checkbox')
    el.setAttribute('aria-checked', String(this.checked))
    el.setAttribute('tabindex', '-1')
    el.setAttribute('data-composer-widget', 'task')
    el.dataset.checked = String(this.checked)
    el.textContent = this.checked ? '✓' : ''
    return el
  }
}

export class HiddenMarkerWidget extends WidgetType {
  constructor(readonly text: string) {
    super()
  }
  override eq(other: HiddenMarkerWidget): boolean {
    return other.text === this.text
  }
  toDOM(): HTMLElement {
    const el = document.createElement('span')
    el.setAttribute('data-md-hidden', 'replace')
    el.setAttribute('data-md-text', this.text)
    el.setAttribute('aria-hidden', 'true')
    el.style.display = 'none'
    return el
  }
  override ignoreEvent(): boolean {
    return true
  }
}

const bulletWidget = new BulletWidget()

export interface BuiltComposerDecorations {
  decorationSet: DecorationSet
  refs: ComposerRefRange[]
  hiddenMarkers: Array<{ from: number; to: number }>
}

interface DecorationInput {
  state: Pick<EditorState, 'doc' | 'selection'>
  viewMode: ComposerViewMode
  chipDecorations: (refs: readonly ComposerRefRange[], doc: string) => Range<Decoration>[]
}

interface LineInfo {
  from: number
  to: number
  number: number
}

interface BuildContext {
  doc: string
  refs: readonly ComposerRefRange[]
  spans: readonly ComposerSelectionSpan[]
  source: boolean
  ranges: Range<Decoration>[]
  hiddenMarkers: Array<{ from: number; to: number }>
  lineClasses: Map<number, string[]>
  lineAttrs: Map<number, Record<string, string>>
}

export const selectionSpansFromState = (
  selection: EditorState['selection']
): ComposerSelectionSpan[] =>
  selection.ranges.map((range) => ({ from: range.from, to: range.to, head: range.head }))

// TOUCH-reveal: caret inside [from, to] (inclusive) or any non-empty selection overlapping it.
const touchesConstruct = (
  spans: readonly ComposerSelectionSpan[],
  from: number,
  to: number
): boolean =>
  spans.some((span) =>
    span.from === span.to ? span.head >= from && span.head <= to : span.from < to && span.to > from
  )

// Block-line markers (`# `, `> `, `- `, `[ ] `) live at line start: revealing through the first
// content boundary guarantees visible caret & honest Backspace/Delete before the marker area.
const touchesLineStart = (
  spans: readonly ComposerSelectionSpan[],
  markerFrom: number,
  markerEnd: number
): boolean => touchesConstruct(spans, markerFrom, markerEnd)

const skipMarkerSpace = (doc: string, pos: number): number =>
  doc[pos] === ' ' || doc[pos] === '\t' ? pos + 1 : pos

const addLineClass = (ctx: BuildContext, from: number, classes: readonly string[]) => {
  const existing = ctx.lineClasses.get(from) ?? []
  for (const cls of classes) {
    if (!existing.includes(cls)) existing.push(cls)
  }
  ctx.lineClasses.set(from, existing)
}

const eachDocLine = (
  doc: EditorState['doc'],
  from: number,
  to: number,
  endInclusive: boolean
): LineInfo[] => {
  const startLine = doc.lineAt(from)
  const endPos = Math.max(from, endInclusive ? to : to - 1)
  const endLine = doc.lineAt(Math.min(endPos, doc.length))
  const lines: LineInfo[] = []
  for (let n = startLine.number; n <= endLine.number; n += 1) {
    const line = doc.line(n)
    lines.push({ from: line.from, to: line.to, number: line.number })
  }
  return lines
}

const pushMarker = (ctx: BuildContext, from: number, to: number, revealed: boolean) => {
  if (from >= to) return
  if (revealed || ctx.source) {
    ctx.ranges.push(
      Decoration.mark({
        class: 'as-md-marker-revealed',
        attributes: { 'data-md-revealed': '1', 'data-md-text': ctx.doc.slice(from, to) },
      }).range(from, to)
    )
    return
  }
  ctx.hiddenMarkers.push({ from, to })
  ctx.ranges.push(
    Decoration.replace({ widget: new HiddenMarkerWidget(ctx.doc.slice(from, to)) }).range(from, to)
  )
}

const overlapsRef = (ctx: BuildContext, from: number, to: number): boolean =>
  ctx.refs.some((ref) => ref.from < to && ref.to > from)

const INLINE_CLASSES: Record<string, { cls: string; tag: string; marks: string }> = {
  StrongEmphasis: { cls: 'as-md-strong', tag: 'strong', marks: 'EmphasisMark' },
  Emphasis: { cls: 'as-md-em', tag: 'emphasis', marks: 'EmphasisMark' },
  Strikethrough: { cls: 'as-md-strike', tag: 'strike', marks: 'StrikethroughMark' },
  InlineCode: { cls: 'as-md-inline-code', tag: 'inline-code', marks: 'CodeMark' },
}

const decorateInline = (ctx: BuildContext, node: SyntaxNode) => {
  const spec = INLINE_CLASSES[node.name]
  if (!spec || overlapsRef(ctx, node.from, node.to)) return
  ctx.ranges.push(
    Decoration.mark({ class: spec.cls, attributes: { 'data-md': spec.tag } }).range(
      node.from,
      node.to
    )
  )
  const marks = childNodesNamed(node, spec.marks)
  if (marks.length === 0) return
  const revealed = touchesConstruct(ctx.spans, node.from, node.to)
  for (const mark of marks) pushMarker(ctx, mark.from, mark.to, revealed)
}

const decorateLink = (ctx: BuildContext, node: SyntaxNode) => {
  if (overlapsRef(ctx, node.from, node.to)) return
  const marks = childNodesNamed(node, 'LinkMark')
  if (marks.length < 2) return
  const labelFrom = marks[0]?.to ?? node.from
  const labelTo = marks[1]?.from ?? node.to
  if (labelFrom >= labelTo) return
  ctx.ranges.push(
    Decoration.mark({ class: 'as-md-link', attributes: { 'data-md': 'link' } }).range(
      labelFrom,
      labelTo
    )
  )
  const revealed = touchesConstruct(ctx.spans, node.from, node.to)
  pushMarker(ctx, marks[0]?.from ?? labelFrom, labelFrom, revealed)
  pushMarker(ctx, labelTo, node.to, revealed)
}

const decorateHeading = (
  ctx: BuildContext,
  node: SyntaxNode,
  level: number,
  doc: EditorState['doc']
) => {
  for (const line of eachDocLine(doc, node.from, node.to, false)) {
    addLineClass(ctx, line.from, ['as-md-heading', `as-md-h${level}`])
  }
  const mark = childNodesNamed(node, 'HeaderMark')[0]
  if (!mark) return
  const markerEnd = skipMarkerSpace(ctx.doc, mark.to)
  const revealed =
    touchesConstruct(ctx.spans, node.from, node.to) ||
    touchesLineStart(ctx.spans, mark.from, markerEnd)
  pushMarker(ctx, mark.from, markerEnd, revealed)
}

const decorateQuoteMark = (ctx: BuildContext, mark: SyntaxNode) => {
  const markerEnd = skipMarkerSpace(ctx.doc, mark.to)
  pushMarker(ctx, mark.from, markerEnd, touchesLineStart(ctx.spans, mark.from, markerEnd))
}

const decorateListItem = (
  ctx: BuildContext,
  item: SyntaxNode,
  isOrdered: boolean,
  depth: number,
  doc: EditorState['doc']
) => {
  const mark = childNodesNamed(item, 'ListMark')[0]
  const firstLine = doc.lineAt(item.from)
  const indent = Math.min(Math.max(depth - 1, 0), 5)
  addLineClass(ctx, firstLine.from, [
    'as-md-list-item',
    ...(indent > 0 ? [`as-md-indent-${indent}`] : []),
  ])
  if (!mark) return
  const markerEnd = skipMarkerSpace(ctx.doc, mark.to)
  const taskNode = childNodesNamed(item, 'Task')[0]
  const taskMarker = taskNode ? childNodesNamed(taskNode, 'TaskMarker')[0] : undefined
  const revealed = touchesLineStart(ctx.spans, mark.from, markerEnd)
  if (isOrdered) {
    ctx.ranges.push(
      Decoration.mark({
        class: 'as-md-ordered-mark',
        attributes: { 'data-md': 'list-mark' },
      }).range(mark.from, mark.to)
    )
    return
  }
  if (!taskMarker) {
    if (revealed) {
      pushMarker(ctx, mark.from, markerEnd, true)
      return
    }
    ctx.hiddenMarkers.push({ from: mark.from, to: markerEnd })
    ctx.ranges.push(Decoration.replace({ widget: bulletWidget }).range(mark.from, markerEnd))
    return
  }
  if (revealed) pushMarker(ctx, mark.from, markerEnd, true)
  else pushMarker(ctx, mark.from, markerEnd, false)
  const taskEnd = skipMarkerSpace(ctx.doc, taskMarker.to)
  const isChecked = /[xX]/.test(ctx.doc.slice(taskMarker.from, taskMarker.to))
  if (isChecked) addLineClass(ctx, firstLine.from, ['as-md-task-done'])
  if (revealed) {
    pushMarker(ctx, taskMarker.from, taskEnd, true)
    return
  }
  ctx.hiddenMarkers.push({ from: taskMarker.from, to: taskEnd })
  ctx.ranges.push(
    Decoration.replace({
      widget: new TaskCheckboxWidget(isChecked, taskMarker.from, taskEnd),
    }).range(taskMarker.from, taskEnd)
  )
}

const decorateBlockquote = (ctx: BuildContext, node: SyntaxNode, doc: EditorState['doc']) => {
  for (const line of eachDocLine(doc, node.from, node.to, false)) {
    addLineClass(ctx, line.from, ['as-md-quote'])
  }
}

const decorateFencedCode = (ctx: BuildContext, node: SyntaxNode, doc: EditorState['doc']) => {
  const codeMarks = childNodesNamed(node, 'CodeMark')
  const openLine = doc.lineAt(node.from)
  const closeLine = doc.lineAt(Math.max(node.from, node.to - 1))
  const isClosed = codeMarks.length >= 2 && closeLine.number > openLine.number
  const info = childNodesNamed(node, 'CodeInfo')[0]
  const lang = info ? ctx.doc.slice(info.from, info.to).trim() : ''
  const blockEndLine = isClosed ? closeLine.number : doc.lines
  const blockEnd = doc.line(blockEndLine).to
  const revealed = ctx.spans.some((span) =>
    span.from === span.to
      ? span.head >= openLine.from && span.head <= blockEnd
      : span.from <= blockEnd && span.to >= openLine.from
  )
  const hideFences = !ctx.source && isClosed && !revealed
  const contentEndLine = isClosed ? closeLine.number - 1 : doc.lines
  const hasContent = contentEndLine >= openLine.number + 1
  for (let n = openLine.number; n <= blockEndLine; n += 1) {
    const line = doc.line(n)
    const isFenceLine = n === openLine.number || (isClosed && n === closeLine.number)
    if (!isFenceLine) {
      const classes = ['as-md-code-block']
      if (n === openLine.number + 1) classes.push('as-md-code-first')
      if (n === contentEndLine && isClosed) classes.push('as-md-code-last')
      addLineClass(ctx, line.from, classes)
      if (n === openLine.number + 1 && hideFences && lang) {
        ctx.lineAttrs.set(line.from, { 'data-md-lang': lang })
      }
      if (line.to > line.from) {
        ctx.ranges.push(
          Decoration.mark({
            class: 'as-md-code-text',
            attributes: { 'data-md': 'code-text' },
          }).range(line.from, line.to)
        )
      }
      continue
    }
    if (hideFences) {
      addLineClass(ctx, line.from, ['as-md-fence-collapsed'])
      ctx.lineAttrs.set(line.from, {
        'data-md-fence-collapsed': n === openLine.number ? 'open' : 'close',
      })
      if (line.to > line.from) ctx.hiddenMarkers.push({ from: line.from, to: line.to })
      continue
    }
    const classes = ['as-md-code-block', 'as-md-fence-line']
    if (!hasContent) classes.push('as-md-code-empty')
    addLineClass(ctx, line.from, classes)
    if (line.to > line.from) {
      ctx.ranges.push(
        Decoration.mark({
          class: 'as-md-marker-revealed',
          attributes: {
            'data-md-revealed': '1',
            'data-md-text': ctx.doc.slice(line.from, line.to),
          },
        }).range(line.from, line.to)
      )
    }
  }
}

export const buildComposerDecorations = ({
  state,
  viewMode,
  chipDecorations,
}: DecorationInput): BuiltComposerDecorations => {
  const doc = state.doc.toString()
  const { tree, refs } = parseComposerMarkdown(doc)
  const ctx: BuildContext = {
    doc,
    refs,
    spans: selectionSpansFromState(state.selection),
    source: viewMode === 'source',
    ranges: [],
    hiddenMarkers: [],
    lineClasses: new Map(),
    lineAttrs: new Map(),
  }
  const walk = (node: SyntaxNode, isOrderedList: boolean) => {
    const ordered = node.name === 'OrderedList' || (node.name !== 'BulletList' && isOrderedList)
    const headingLevel = /^ATXHeading([1-6])$/.exec(node.name)?.[1]
    if (headingLevel) decorateHeading(ctx, node, Number(headingLevel), state.doc)
    else if (node.name === 'Blockquote') decorateBlockquote(ctx, node, state.doc)
    else if (node.name === 'QuoteMark') decorateQuoteMark(ctx, node)
    else if (node.name === 'ListItem') {
      let depth = 0
      for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
        if (ancestor.name === 'BulletList' || ancestor.name === 'OrderedList') depth += 1
      }
      decorateListItem(ctx, node, ordered, depth, state.doc)
    } else if (node.name === 'FencedCode') decorateFencedCode(ctx, node, state.doc)
    else if (INLINE_CLASSES[node.name]) decorateInline(ctx, node)
    else if (node.name === 'Link') decorateLink(ctx, node)
    for (let child = node.firstChild; child; child = child.nextSibling) walk(child, ordered)
  }
  if (doc && !ctx.source) walk(tree.topNode, false)
  for (const [from, classes] of ctx.lineClasses) {
    const attributes = ctx.lineAttrs.get(from)
    ctx.ranges.push(
      Decoration.line({ class: classes.join(' '), ...(attributes ? { attributes } : {}) }).range(
        from
      )
    )
  }
  ctx.ranges.push(...chipDecorations(refs, doc))
  return {
    decorationSet: Decoration.set(ctx.ranges, true),
    refs,
    hiddenMarkers: ctx.hiddenMarkers,
  }
}

export const toggleTaskEdit = (
  docText: string,
  markerFrom: number,
  markerTo: number
): { from: number; to: number; insert: string } | null => {
  const match = /^\[([ xX])\](\s?)$/.exec(docText.slice(markerFrom, markerTo))
  if (!match) return null
  const nextChar = match[1]?.toLowerCase() === 'x' ? ' ' : 'x'
  const replacement = `[${nextChar}]${match[2] ?? ''}`
  return { from: markerFrom, to: markerTo, insert: replacement }
}

export const primarySelectionSpan = (
  selection: EditorSelection
): { from: number; to: number; head: number } => {
  const main = selection.main
  return { from: main.from, to: main.to, head: main.head }
}
