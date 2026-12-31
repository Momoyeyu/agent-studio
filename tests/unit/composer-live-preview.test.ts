import { EditorSelection, EditorState } from '@codemirror/state'
import { Decoration } from '@codemirror/view'
import { describe, expect, it } from 'vitest'
import {
  parseComposerWire,
  serializeComposerSegments,
} from '../../src/renderer/src/components/chat/composer-doc.ts'
import {
  findComposerRefRanges,
  maskComposerRefs,
  parseComposerMarkdown,
} from '../../src/renderer/src/components/chat/composer-markdown-ext.ts'
import {
  buildComposerDecorations,
  type ComposerViewMode,
} from '../../src/renderer/src/components/chat/composer-md-decorations.ts'
import {
  HiddenMarkerWidget,
  TaskCheckboxWidget,
  toggleTaskEdit,
} from '../../src/renderer/src/components/chat/composer-md-widgets.ts'

interface Collected {
  marks: Array<{ from: number; to: number; cls: string; md: string | null }>
  lines: Array<{ from: number; cls: string; attrs: Record<string, string> }>
  widgets: Array<{ from: number; to: number; kind: string; checked?: boolean; text?: string }>
  refs: ReturnType<typeof findComposerRefRanges>
}

const collect = (
  doc: string,
  caret: number | [number, number],
  viewMode: ComposerViewMode = 'rendered'
): Collected => {
  const selection =
    typeof caret === 'number'
      ? EditorSelection.single(caret)
      : EditorSelection.single(caret[0], caret[1])
  const state = EditorState.create({ doc, selection })
  const built = buildComposerDecorations({
    state,
    viewMode,
    chipDecorations: (refs) =>
      refs.map((ref) =>
        Decoration.replace({ widget: new HiddenMarkerWidget('ref') }).range(ref.from, ref.to)
      ),
  })
  const out: Collected = { marks: [], lines: [], widgets: [], refs: built.refs }
  built.decorationSet.between(0, doc.length + 1, (from, to, deco) => {
    const spec = deco.spec as {
      class?: string
      attributes?: Record<string, string>
      widget?: unknown
    }
    if (spec.widget) {
      if (spec.widget instanceof TaskCheckboxWidget) {
        out.widgets.push({ from, to, kind: 'task', checked: spec.widget.checked })
      } else if (spec.widget instanceof HiddenMarkerWidget) {
        out.widgets.push({ from, to, kind: 'hidden', text: spec.widget.text })
      } else {
        out.widgets.push({ from, to, kind: 'bullet' })
      }
      return
    }
    if (from === to && (spec.class ?? '').includes('as-md-')) {
      out.lines.push({ from, cls: spec.class ?? '', attrs: spec.attributes ?? {} })
      return
    }
    if (from < to && spec.class && !spec.attributes?.['data-md-fence-collapsed']) {
      out.marks.push({
        from,
        to,
        cls: spec.class,
        md: spec.attributes?.['data-md'] ?? null,
      })
    }
  })
  return out
}

const nodeNamesOf = (doc: string, pattern: RegExp): string[] => {
  const { tree } = parseComposerMarkdown(doc)
  const rows: string[] = []
  tree.iterate({
    enter(n) {
      if (pattern.test(n.name)) {
        rows.push(`${n.name}:${doc.slice(n.from, n.to)}`)
      }
    },
  })
  return rows
}

describe('composer markdown parser (CJK flanking + counter-cases)', () => {
  it('renders CJK-punctuation emphasis/strike while keeping ASCII punctuation CommonMark-strict', () => {
    expect(
      nodeNamesOf('**中文加粗。**后续文字', /^(StrongEmphasis|Emphasis|Strikethrough)$/)
    ).toEqual(['StrongEmphasis:**中文加粗。**'])
    expect(nodeNamesOf('*中文斜体。*后续文字', /^Emphasis$/)).toEqual(['Emphasis:*中文斜体。*'])
    expect(nodeNamesOf('~~删。~~后', /^Strikethrough$/)).toEqual(['Strikethrough:~~删。~~'])
    expect(nodeNamesOf('中文（**加粗**）与“**重点**”', /^StrongEmphasis$/)).toEqual([
      'StrongEmphasis:**加粗**',
      'StrongEmphasis:**重点**',
    ])
    expect(nodeNamesOf('**bold.**after', /^(StrongEmphasis|Emphasis)$/)).toEqual([])
  })

  it('parses constructs cleanly without linking bare URLs or mangling paths/regex', () => {
    expect(nodeNamesOf('***粗斜体***', /^(StrongEmphasis|Emphasis)$/)).toEqual([
      'Emphasis:***粗斜体***',
      'StrongEmphasis:**粗斜体**',
    ])
    expect(nodeNamesOf('a_b_c', /^(StrongEmphasis|Emphasis)$/)).toEqual([])
    expect(nodeNamesOf('WritersStudio\\_sample\\_project', /^(StrongEmphasis|Emphasis)$/)).toEqual(
      []
    )
    expect(nodeNamesOf('C:\\Users\\name\\dir', /^(StrongEmphasis|Emphasis)$/)).toEqual([])
    expect(nodeNamesOf('https://en.wikipedia.org/wiki/Foo_(bar)', /^(Link|URL|Autolink)$/)).toEqual(
      []
    )
    expect(nodeNamesOf('[w](https://en.wikipedia.org/wiki/Foo_(bar))', /^(Link|URL)$/)).toEqual([
      'Link:[w](https://en.wikipedia.org/wiki/Foo_(bar))',
      'URL:https://en.wikipedia.org/wiki/Foo_(bar)',
    ])
    // Documented rendering: CommonMark allows intraword '*' emphasis (`b<em>ab</em>ab*`).
    expect(nodeNamesOf('b*ab*ab*', /^Emphasis$/)).toEqual(['Emphasis:*ab*'])
    expect(nodeNamesOf('```\ncode\n```', /^CodeInfo$/)).toEqual([])
  })

  it('masks reference tokens with 1:1 offsets before parsing', () => {
    const doc = '**bold @[file:"a*b.md"] end**'
    const refs = findComposerRefRanges(doc)
    expect(refs).toHaveLength(1)
    const masked = maskComposerRefs(doc, refs)
    expect(masked.length).toBe(doc.length)
    expect(masked).not.toContain('*b*')
    expect(nodeNamesOf(doc, /^StrongEmphasis$/)).toEqual([`StrongEmphasis:${doc}`])
  })
})

describe('composer Live-Preview decorations (headless EditorState)', () => {
  const showcase = [
    '# H1',
    'plain **bold** and `code` and [w](https://example.com/a_(b)) tail',
    '- [ ] todo',
    '- [x] done',
    '1. first',
    '- plain bullet',
    '```ts',
    'const x = 1',
    '```',
    '```',
    'bare',
    '```',
    'after',
  ].join('\n')

  it('hides markers when caret is away, reveals on touch/overlap, collapses only closed fences', () => {
    const away = collect(showcase, showcase.length)
    expect(away.marks.some((m) => m.cls.includes('as-md-strong'))).toBe(true)
    expect(away.marks.some((m) => m.md === 'inline-code')).toBe(true)
    expect(away.marks.some((m) => m.md === 'link' && showcase.slice(m.from, m.to) === 'w')).toBe(
      true
    )
    expect(away.widgets.filter((w) => w.kind === 'hidden').map((w) => w.text)).toEqual(
      expect.arrayContaining(['# ', '**', '**', '`', '`'])
    )
    expect(away.widgets.filter((w) => w.kind === 'task').map((w) => w.checked)).toEqual([
      false,
      true,
    ])
    expect(away.widgets.some((w) => w.kind === 'bullet')).toBe(true)
    expect(away.marks.some((m) => m.cls === 'as-md-ordered-mark')).toBe(true)
    const collapsed = away.lines.filter((l) => l.attrs['data-md-fence-collapsed'])
    expect(collapsed.map((l) => l.attrs['data-md-fence-collapsed'])).toEqual([
      'open',
      'close',
      'open',
      'close',
    ])
    const badges = away.lines.map((l) => l.attrs['data-md-lang']).filter(Boolean)
    expect(badges).toEqual(['ts'])
    expect(away.lines.some((l) => l.cls.includes('as-md-task-done'))).toBe(true)

    const headingStart = showcase.indexOf('H1') - 2
    const atHeadingBoundary = collect(showcase, headingStart + 2)
    expect(
      atHeadingBoundary.marks.some(
        (m) => m.cls === 'as-md-marker-revealed' && showcase.slice(m.from, m.to) === '# '
      )
    ).toBe(true)
    expect(atHeadingBoundary.widgets.some((w) => w.text === '# ')).toBe(false)

    const boldFrom = showcase.indexOf('**bold**')
    const boldTo = boldFrom + '**bold**'.length
    for (const pos of [boldFrom, boldFrom + 2, boldTo]) {
      const c = collect(showcase, pos)
      expect(c.widgets.some((w) => w.text === '**' && w.from >= boldFrom && w.to <= boldTo)).toBe(
        false
      )
    }
    const pastBold = collect(showcase, boldTo + 2)
    expect(pastBold.widgets.filter((w) => w.text === '**' && w.to === boldTo).length).toBe(1)
    const selecting = collect(showcase, [boldFrom + 1, boldTo - 1])
    expect(
      selecting.marks.filter(
        (m) => m.cls === 'as-md-marker-revealed' && m.to <= boldTo && m.from >= boldFrom
      ).length
    ).toBe(2)

    const insideCode = collect(showcase, showcase.indexOf('const x = 1') + 2)
    expect(insideCode.lines.filter((l) => l.attrs['data-md-fence-collapsed'])).toHaveLength(2)

    const unclosed = collect('para\n\n```ts\nconst y = 2', 0)
    expect(unclosed.lines.filter((l) => l.attrs['data-md-fence-collapsed'])).toEqual([])
    expect(unclosed.lines.filter((l) => l.cls.includes('as-md-code-block')).length).toBe(2)
  })

  it('reveals list markers at line start and keeps nested indent classes', () => {
    const list = '- top\n  - nested\n    1. deep\n- second'
    const away = collect(list, list.length)
    expect(away.widgets.filter((w) => w.kind === 'bullet').length).toBe(3)
    expect(away.lines.filter((l) => l.cls.includes('as-md-indent-1')).length).toBeGreaterThan(0)
    expect(away.lines.some((l) => l.cls.includes('as-md-indent-2'))).toBe(true)
    const atStart = collect(list, list.indexOf('- top') + 2)
    expect(atStart.widgets.some((w) => w.kind === 'bullet' && w.from === 0)).toBe(false)
    expect(
      atStart.marks.some((m) => m.cls === 'as-md-marker-revealed' && m.from === 0 && m.to === 2)
    ).toBe(true)
  })

  it('disables Markdown decorations in source view but keeps reference ranges intact', () => {
    const doc = '**bold** @[node:n-1 "worker"] # h'
    const src = collect(doc, 0, 'source')
    expect(src.marks.filter((m) => m.md !== null)).toEqual([])
    expect(src.widgets.filter((w) => w.text !== 'ref')).toEqual([])
    expect(src.refs).toHaveLength(1)
    expect(serializeComposerSegments(parseComposerWire(doc))).toBe(doc)
  })

  it('toggles task markers with an explicit text edit and handles regex/code counter-cases', () => {
    const todo = '- [ ] a'
    const edit1 = toggleTaskEdit(todo, 2, 6)
    expect(edit1).toEqual({ from: 2, to: 6, insert: '[x] ' })
    expect(
      todo.slice(0, edit1?.from ?? 0) + (edit1?.insert ?? '') + todo.slice(edit1?.to ?? 0)
    ).toBe('- [x] a')
    expect(toggleTaskEdit('- [x] a', 2, 5)?.insert).toBe('[ ]')
    expect(toggleTaskEdit('- nope', 2, 5)).toBeNull()

    const regex = collect('b*ab*ab*', 0)
    expect(regex.marks.some((m) => m.md === 'emphasis')).toBe(true)

    const cmd = `run \`${'x'.repeat(520)} --flag=a_b\` end`
    const parsed = collect(cmd, cmd.length)
    expect(
      parsed.marks.some(
        (m) => m.md === 'inline-code' && cmd.slice(m.from, m.to).includes('x'.repeat(500))
      )
    ).toBe(true)
    expect(cmd).not.toContain('\\`')
  })
})
