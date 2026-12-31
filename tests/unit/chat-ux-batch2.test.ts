import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseComposerMarkdown } from '../../src/renderer/src/components/chat/composer-markdown-ext.ts'
import { parseInline, parseMarkdown } from '../../src/renderer/src/report-markdown.ts'

const composerCssBlock = (): string => {
  const css = readFileSync(resolve(process.cwd(), 'src/renderer/src/index.css'), 'utf8')
  const start = css.indexOf('/* Chat composer (CodeMirror 6')
  return start >= 0 ? css.slice(start) : ''
}

describe('markdown inline image_ref parsing', () => {
  it('parses both @[图片 N] (echo/draft) and [图片 N] (persisted/replies) into reference nodes', () => {
    expect(parseInline('对比 @[图片 1] 和 [图片 2]')).toEqual([
      { type: 'text', text: '对比 ' },
      { type: 'reference', target: { kind: 'image', attachmentId: null, index: 1 } },
      { type: 'text', text: ' 和 ' },
      { type: 'reference', target: { kind: 'image', attachmentId: null, index: 2 } },
    ])
  })

  it('parses image refs inside formatted text and lists while leaving code spans and links intact', () => {
    const blocks = parseMarkdown(
      '- **重点** @[图片 1]\n- `[图片 2]` 与 ![图片 3](https://example.com)'
    )
    const json = JSON.stringify(blocks)
    expect(json).toContain('"kind":"image"')
    expect(json).toContain('"index":1')
    expect(json).not.toContain('"index":2')
    expect(json).not.toContain('"index":3')
    expect(parseInline('@[foo] @name')).toEqual([{ type: 'text', text: '@[foo] @name' }])
  })
})

describe('composer sizing/tokens and lossless markdown (CSS + Lezer parser)', () => {
  it('keeps the composer clamped between 44px and 260px via token-driven CSS (no hardcoded colors)', () => {
    const block = composerCssBlock()
    expect(block).toContain('min-height: 44px')
    expect(block).toContain('max-height: 260px')
    expect(block).toMatch(/overflow-y:\s*auto/)
    // EditorView renders `.cm-editor` INSIDE our `.as-composer-editor` wrapper (not on it):
    // pin wrapper -> child focus-outline overrides (CM6's dotted focus outline must never show).
    expect(block).toMatch(
      /\.as-composer-editor\s*>\s*\.cm-editor\.cm-focused[^{]*\{\s*outline:\s*none/
    )
    expect(block).not.toMatch(/\.cm-editor\.as-composer-editor/)
    expect(block).toMatch(
      /\.as-composer-editor\s+\.cm-editor\s+\.cm-line\.as-md-fence-collapsed[^{]*\{[^}]*visibility:\s*hidden/
    )
    expect(block).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
  })

  it('maps markdown constructs losslessly (tree offsets slice back to exact source text)', () => {
    const samples = [
      '# 标题\n- item\n1. two\n> quote\n```ts\ncode\n```\nafter',
      '~~~\nraw ```\n~~~\n```js\nx\n````\nnot close\n',
      '**中文加粗。**后 `code` *it* ~~s~~ [w](https://example.com/a_(b)) b*ab*ab*',
    ]
    for (const doc of samples) {
      const { tree } = parseComposerMarkdown(doc)
      expect(tree.length).toBe(doc.length)
      tree.iterate({
        enter(node) {
          expect(doc.slice(node.from, node.to).length).toBe(node.to - node.from)
        },
      })
    }
  })
})
