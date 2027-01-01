import type { EditorState, Range } from '@codemirror/state'
import { Decoration, type DecorationSet } from '@codemirror/view'
import type { SyntaxNode } from '@lezer/common'
import {
  type ComposerRefRange,
  childNodesNamed,
  type ParsedComposerMarkdown,
  parseComposerMarkdown,
} from './composer-markdown-ext.ts'
import { bulletWidget, HiddenMarkerWidget, TaskCheckboxWidget } from './composer-md-widgets.ts'
import { overlappingRef } from './composer-ref-selection.ts'

export type ComposerViewMode = 'rendered' | 'source'

export interface BuiltComposerDecorations {
  decorationSet: DecorationSet
  refs: ComposerRefRange[]
  stableCaret: { from: number; to: number } | null
}

interface DecorationInput {
  state: Pick<EditorState, 'doc' | 'selection'>
  viewMode: ComposerViewMode
  parsed?: ParsedComposerMarkdown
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
  selection: EditorState['selection']
  stableCaret: BuiltComposerDecorations['stableCaret']
  ranges: Range<Decoration>[]
  lineClasses: Map<number, string[]>
  lineAttrs: Map<number, Record<string, string>>
}

const reveal = (
  { selection, stableCaret }: BuildContext,
  from: number,
  to: number,
  inclusive = false
) => {
  if (!stableCaret) {
    return selection.ranges.some((range) =>
      range.empty || inclusive
        ? range.from <= to && range.to >= from
        : range.from < to && range.to > from
    )
  }
  const head = selection.main.head
  if (head < from) {
    stableCaret.to = Math.min(stableCaret.to, from - 1)
    return false
  }
  if (head > to) {
    stableCaret.from = Math.max(stableCaret.from, to + 1)
    return false
  }
  stableCaret.from = Math.max(stableCaret.from, from)
  stableCaret.to = Math.min(stableCaret.to, to)
  return true
}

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
  if (revealed) {
    ctx.ranges.push(
      Decoration.mark({
        class: 'as-md-marker-revealed',
        attributes: { 'data-md-revealed': '1', 'data-md-text': ctx.doc.slice(from, to) },
      }).range(from, to)
    )
    return
  }
  ctx.ranges.push(
    Decoration.replace({ widget: new HiddenMarkerWidget(ctx.doc.slice(from, to)) }).range(from, to)
  )
}

const INLINE_CLASSES: Record<string, { cls: string; tag: string; marks: string }> = {
  StrongEmphasis: { cls: 'as-md-strong', tag: 'strong', marks: 'EmphasisMark' },
  Emphasis: { cls: 'as-md-em', tag: 'emphasis', marks: 'EmphasisMark' },
  Strikethrough: { cls: 'as-md-strike', tag: 'strike', marks: 'StrikethroughMark' },
  InlineCode: { cls: 'as-md-inline-code', tag: 'inline-code', marks: 'CodeMark' },
}

const decorateInline = (ctx: BuildContext, node: SyntaxNode) => {
  const spec = INLINE_CLASSES[node.name]
  if (!spec || overlappingRef(ctx.refs, node.from, node.to)) return
  ctx.ranges.push(
    Decoration.mark({ class: spec.cls, attributes: { 'data-md': spec.tag } }).range(
      node.from,
      node.to
    )
  )
  const marks = childNodesNamed(node, spec.marks)
  if (marks.length === 0) return
  const revealed = reveal(ctx, node.from, node.to)
  for (const mark of marks) pushMarker(ctx, mark.from, mark.to, revealed)
}

const decorateLink = (ctx: BuildContext, node: SyntaxNode) => {
  if (overlappingRef(ctx.refs, node.from, node.to)) return
  const marks = childNodesNamed(node, 'LinkMark')
  if (marks.length < 2) return
  const labelFrom = marks[0]?.to ?? node.from
  const labelTo = marks[1]?.from ?? node.to
  if (labelFrom >= labelTo) return
  const hasInlineDestination =
    childNodesNamed(node, 'URL').length > 0 || ctx.doc.slice(labelTo, labelTo + 2) === ']('
  if (!hasInlineDestination) return
  ctx.ranges.push(
    Decoration.mark({ class: 'as-md-link', attributes: { 'data-md': 'link' } }).range(
      labelFrom,
      labelTo
    )
  )
  const revealed = reveal(ctx, node.from, node.to)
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
  const revealed = reveal(ctx, node.from, node.to) || reveal(ctx, mark.from, markerEnd)
  pushMarker(ctx, mark.from, markerEnd, revealed)
}

const decorateQuoteMark = (ctx: BuildContext, mark: SyntaxNode) => {
  const markerEnd = skipMarkerSpace(ctx.doc, mark.to)
  pushMarker(ctx, mark.from, markerEnd, reveal(ctx, mark.from, markerEnd))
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
  if (isOrdered) {
    ctx.ranges.push(
      Decoration.mark({
        class: 'as-md-ordered-mark',
        attributes: { 'data-md': 'list-mark' },
      }).range(mark.from, mark.to)
    )
    return
  }
  const revealed = reveal(ctx, mark.from, markerEnd)
  if (!taskMarker) {
    if (revealed) {
      pushMarker(ctx, mark.from, markerEnd, true)
      return
    }
    ctx.ranges.push(Decoration.replace({ widget: bulletWidget }).range(mark.from, markerEnd))
    return
  }
  pushMarker(ctx, mark.from, markerEnd, revealed)
  const taskEnd = skipMarkerSpace(ctx.doc, taskMarker.to)
  const isChecked = /[xX]/.test(ctx.doc.slice(taskMarker.from, taskMarker.to))
  if (isChecked) addLineClass(ctx, firstLine.from, ['as-md-task-done'])
  if (revealed) {
    pushMarker(ctx, taskMarker.from, taskEnd, true)
    return
  }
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
  const hideFences = isClosed && !reveal(ctx, openLine.from, blockEnd, true)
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
  parsed = parseComposerMarkdown(state.doc.toString()),
}: DecorationInput): BuiltComposerDecorations => {
  const { doc, refs } = parsed
  const ctx: BuildContext = {
    doc,
    refs,
    selection: state.selection,
    stableCaret:
      state.selection.ranges.length === 1 && state.selection.main.empty
        ? { from: 0, to: doc.length }
        : null,
    ranges: [],
    lineClasses: new Map(),
    lineAttrs: new Map(),
  }
  const walk = (node: SyntaxNode, isOrderedList: boolean, parentDepth: number) => {
    const ordered = node.name === 'OrderedList' || (node.name !== 'BulletList' && isOrderedList)
    const depth =
      node.name === 'OrderedList' || node.name === 'BulletList' ? parentDepth + 1 : parentDepth
    const headingLevel = /^ATXHeading([1-6])$/.exec(node.name)?.[1]
    if (headingLevel) decorateHeading(ctx, node, Number(headingLevel), state.doc)
    else if (node.name === 'Blockquote') decorateBlockquote(ctx, node, state.doc)
    else if (node.name === 'QuoteMark') decorateQuoteMark(ctx, node)
    else if (node.name === 'ListItem') decorateListItem(ctx, node, ordered, depth, state.doc)
    else if (node.name === 'FencedCode') decorateFencedCode(ctx, node, state.doc)
    else if (INLINE_CLASSES[node.name]) decorateInline(ctx, node)
    else if (node.name === 'Link') decorateLink(ctx, node)
    for (let child = node.firstChild; child; child = child.nextSibling) walk(child, ordered, depth)
  }
  if (doc && viewMode === 'rendered') walk(parsed.tree.topNode, false, 0)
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
    stableCaret: ctx.stableCaret,
  }
}
