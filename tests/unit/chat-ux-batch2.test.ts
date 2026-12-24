import { describe, expect, it } from 'vitest'
import {
  splitComposerLines,
  tokenizeComposerInline,
} from '../../src/renderer/src/components/chat/composer-markdown.ts'
import {
  COMPOSER_MAX_HEIGHT,
  COMPOSER_MIN_HEIGHT,
  clampComposerHeight,
  measureComposerHeight,
} from '../../src/renderer/src/components/chat/composer-preview.ts'
import { parseInline, parseMarkdown } from '../../src/renderer/src/report-markdown.ts'

describe('markdown inline image_ref parsing', () => {
  it('parses both @[图片 N] (echo/draft) and [图片 N] (persisted/replies) into reference nodes', () => {
    expect(parseInline('对比 @[图片 1] 和 [图片 2]')).toEqual([
      { type: 'text', text: '对比 ' },
      {
        type: 'reference',
        target: { kind: 'image', attachmentId: null, index: 1 },
      },
      { type: 'text', text: ' 和 ' },
      {
        type: 'reference',
        target: { kind: 'image', attachmentId: null, index: 2 },
      },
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
    // Plain @name is never auto-converted to a reference.
    expect(parseInline('@[foo] @name')).toEqual([{ type: 'text', text: '@[foo] @name' }])
  })
})

describe('composer height and markdown line helpers', () => {
  it('clamps composer height between min and max bounds', () => {
    expect(COMPOSER_MIN_HEIGHT).toBe(44)
    expect(clampComposerHeight(20)).toBe(COMPOSER_MIN_HEIGHT)
    expect(clampComposerHeight(140)).toBe(140)
    expect(clampComposerHeight(9999)).toBe(COMPOSER_MAX_HEIGHT)
    expect(clampComposerHeight(Number.NaN)).toBe(COMPOSER_MIN_HEIGHT)
  })

  it('measures with height auto and restores inline height before paint', () => {
    const heightsSeen: string[] = []
    const host = {
      style: { height: '88px' },
      get scrollHeight() {
        heightsSeen.push(this.style.height)
        return 132
      },
    }
    expect(measureComposerHeight(host)).toBe(132)
    expect(heightsSeen).toEqual(['auto'])
    expect(host.style.height).toBe('88px')
    expect(measureComposerHeight(null)).toBe(COMPOSER_MIN_HEIGHT)
  })

  it('keeps one row per draft line so highlight offsets never drift', () => {
    const draft = '# 标题\n\n第一段\n- **列表**\n```ts\nconst a = "# not heading"\n```\n'
    const lines = splitComposerLines(draft)
    expect(lines).toHaveLength(draft.split('\n').length)
    expect(lines.map((l) => `${l.marker}${l.body}`)).toEqual(draft.split('\n'))
    expect(lines[0]).toMatchObject({ kind: 'heading', marker: '# ', body: '标题' })
    expect(lines[1]).toMatchObject({ kind: 'text', marker: '', body: '' })
    expect(lines[3]).toMatchObject({ kind: 'list', marker: '- ', body: '**列表**' })
    expect(lines[4]).toMatchObject({ kind: 'code', inCode: true, isFence: true })
    expect(lines[5]).toMatchObject({ kind: 'code', inCode: true, isFence: false })
    expect(lines[6]).toMatchObject({ kind: 'code', inCode: true, isFence: true })
    expect(lines[7]).toMatchObject({ kind: 'text', inCode: false, body: '' })
  })

  it('closes code fences only on matching delimiter runs without trailing text', () => {
    const lines = splitComposerLines('````md\n```\nstill code\n````\nafter')
    expect(lines.map((l) => l.inCode)).toEqual([true, true, true, true, false])
    expect(lines[3]?.isFence).toBe(true)
  })

  it('tokenizes inline markdown losslessly so highlight ranges match the source text', () => {
    const samples = [
      '这里 @[file:"src/main.ts"] 还是有一点不符合预期',
      '对比 @worker 与 @src/main.ts 和 ![图片 3](x.png) [图片 4](https://example.com)',
      '**加粗文字** `code span` *斜体* ~~删除~~ [链接](https://example.com)',
      '未闭合 **加粗 `code 与 \\*转义\\* 以及 intra_word_snake_case',
      'Mixed English/path /projects/sample/checkout 与中文混排 wrap test',
    ]
    for (const sample of samples) {
      const segments = tokenizeComposerInline(sample)
      expect(segments.map((s) => s.text).join('')).toBe(sample)
    }

    expect(tokenizeComposerInline('**重点**')).toEqual([
      { text: '**', tone: 'marker' },
      { text: '重点', tone: 'strong' },
      { text: '**', tone: 'marker' },
    ])
    // Hand-typed @worker / @src/main.ts never produce a special tone in the composer.
    expect(tokenizeComposerInline('ask @worker about @src/main.ts')).toEqual([
      { text: 'ask @worker about @src/main.ts', tone: 'plain' },
    ])
  })
})
