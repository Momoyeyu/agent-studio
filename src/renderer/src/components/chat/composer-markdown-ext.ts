import type { SyntaxNode, Tree } from '@lezer/common'
import {
  InlineContext,
  type MarkdownExtension,
  parser as markdownParser,
  TaskList,
} from '@lezer/markdown'
import { parseReferenceTokens, type ReferenceTarget } from '../../reference-tokens.ts'

// CommonMark treats fullwidth punctuation as punctuation, so closers like `**中文加粗。**后续文字`
// fail flanking; only CJK punctuation is reclassified, keeping ASCII rules intact.
const CJK_PUNCTUATION = /[　-〿！-｠･—‘’“”…]/
const UNICODE_PUNCT_OR_SYMBOL = /[\p{P}\p{S}]/u
const WHITESPACE_OR_END = /\s|^$/
const STRIKETHROUGH_DELIM = { resolve: 'Strikethrough', mark: 'StrikethroughMark' }

const isFlankingPunctuation = (ch: string): boolean =>
  ch.length > 0 && !CJK_PUNCTUATION.test(ch) && UNICODE_PUNCT_OR_SYMBOL.test(ch)

const flank = (before: string, after: string) => {
  const pBefore = isFlankingPunctuation(before)
  const pAfter = isFlankingPunctuation(after)
  const sBefore = WHITESPACE_OR_END.test(before)
  const sAfter = WHITESPACE_OR_END.test(after)
  return {
    left: !sAfter && (!pAfter || sBefore || pBefore),
    right: !sBefore && (!pBefore || sAfter || pAfter),
    pBefore,
    pAfter,
  }
}

const cjkEmphasis: MarkdownExtension = {
  remove: ['Emphasis'],
  parseInline: [
    {
      name: 'Emphasis',
      parse(cx: InlineContext, next: number, start: number) {
        if (next !== 95 && next !== 42) return -1
        let pos = start + 1
        while (cx.char(pos) === next) pos += 1
        const { left, right, pBefore, pAfter } = flank(
          cx.slice(start - 1, start),
          cx.slice(pos, pos + 1)
        )
        const isAsterisk = next === 42
        const delimType = isAsterisk
          ? InlineContext.emphasisAsterisk
          : InlineContext.emphasisUnderscore
        return cx.addDelimiter(
          delimType,
          start,
          pos,
          left && (isAsterisk || !right || pBefore),
          right && (isAsterisk || !left || pAfter)
        )
      },
    },
  ],
}

const cjkStrikethrough: MarkdownExtension = {
  remove: ['Strikethrough'],
  defineNodes: [{ name: 'Strikethrough' }, { name: 'StrikethroughMark' }],
  parseInline: [
    {
      name: 'Strikethrough',
      after: 'Emphasis',
      parse(cx: InlineContext, next: number, pos: number) {
        if (next !== 126 || cx.char(pos + 1) !== 126 || cx.char(pos + 2) === 126) return -1
        const { left, right } = flank(cx.slice(pos - 1, pos), cx.slice(pos + 2, pos + 3))
        return cx.addDelimiter(STRIKETHROUGH_DELIM, pos, pos + 2, left, right)
      },
    },
  ],
}

// Autolink (part of GFM) is deliberately excluded so bare URLs never become link decorations.
export const composerMarkdownParser = markdownParser.configure([
  cjkEmphasis,
  cjkStrikethrough,
  TaskList,
])

export interface ComposerRefRange {
  from: number
  to: number
  target: ReferenceTarget
}

export const findComposerRefRanges = (doc: string): ComposerRefRange[] =>
  parseReferenceTokens(doc).map((token) => ({
    from: token.start,
    to: token.end,
    target: token.target,
  }))

// Masks reference tokens with same-length filler so Markdown offsets stay 1:1 without chips
// influencing Markdown parsing (e.g. `@[file:"a*b.md"]`).
export const maskComposerRefs = (doc: string, refs: readonly ComposerRefRange[]): string => {
  if (refs.length === 0) return doc
  const parts: string[] = []
  let cursor = 0
  for (const ref of refs) {
    parts.push(doc.slice(cursor, ref.from), 'a'.repeat(ref.to - ref.from))
    cursor = ref.to
  }
  parts.push(doc.slice(cursor))
  return parts.join('')
}

export interface ParsedComposerMarkdown {
  doc: string
  readonly tree: Tree
  refs: ComposerRefRange[]
}

export const parseComposerMarkdown = (doc: string): ParsedComposerMarkdown => {
  const refs = findComposerRefRanges(doc)
  let tree: Tree | undefined
  return {
    doc,
    refs,
    get tree() {
      tree ??= composerMarkdownParser.parse(maskComposerRefs(doc, refs))
      return tree
    },
  }
}

export const childNodesNamed = (node: SyntaxNode, name: string): SyntaxNode[] => {
  const out: SyntaxNode[] = []
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === name) out.push(child)
  }
  return out
}
