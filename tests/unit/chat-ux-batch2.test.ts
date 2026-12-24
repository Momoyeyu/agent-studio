import { describe, expect, it } from 'vitest'
import {
  applyImageMentionCompletion,
  filterImageMentions,
  findImageMentionQuery,
  insertImageRef,
  removeImageRefAndRenumber,
  serializeDraftWithImages,
} from '../../src/renderer/src/components/chat/chat-image-refs.ts'
import {
  splitComposerLines,
  tokenizeComposerInline,
} from '../../src/renderer/src/components/chat/composer-markdown.ts'
import {
  COMPOSER_MAX_HEIGHT,
  COMPOSER_MIN_HEIGHT,
  clampComposerHeight,
  measureTextareaHeight,
  shouldShowMarkdownPreview,
  syncPreviewScroll,
} from '../../src/renderer/src/components/chat/composer-preview.ts'
import { parseInline, parseMarkdown } from '../../src/renderer/src/report-markdown.ts'

describe('image reference draft tokens', () => {
  it('inserts @[图片 N] at the caret with sensible surrounding spacing', () => {
    expect(insertImageRef('', 0, 0, 1)).toEqual({ text: '@[图片 1] ', caret: 8 })
    expect(insertImageRef('看这里', 3, 3, 2)).toEqual({
      text: '看这里 @[图片 2] ',
      caret: 12,
    })
    expect(insertImageRef('看这里 后面', 3, 3, 1)).toEqual({
      text: '看这里 @[图片 1] 后面',
      caret: 11,
    })
  })

  it('replaces the current selection when inserting a reference', () => {
    const result = insertImageRef('请对比这张图', 3, 5, 1)
    expect(result.text).toBe('请对比 @[图片 1] 图')
    expect(result.text.slice(result.caret)).toBe('图')
    expect(result.text.slice(0, result.caret).endsWith('@[图片 1] ')).toBe(true)
  })

  it('detects @ mention queries only at token boundaries and when attachments exist', () => {
    expect(findImageMentionQuery('@', 1, 2)).toEqual({ start: 0, end: 1, query: '' })
    expect(findImageMentionQuery('对比 @图', 5, 3)).toEqual({ start: 3, end: 5, query: '图' })
    expect(findImageMentionQuery('对比 @2', 5, 3)).toEqual({ start: 3, end: 5, query: '2' })
    expect(findImageMentionQuery('user@example.com', 8, 2)).toBeNull()
    expect(findImageMentionQuery('`@', 2, 2)).toBeNull()
    expect(findImageMentionQuery('@', 1, 0)).toBeNull()
    expect(findImageMentionQuery('@[图片 1]', 6, 2)).toBeNull()
  })

  it('filters mention candidates by number or Chinese label', () => {
    const all = filterImageMentions('', 3)
    expect(all.map((item) => item.label)).toEqual(['图片 1', '图片 2', '图片 3'])
    expect(filterImageMentions('2', 3)).toEqual([{ index: 2, label: '图片 2' }])
    expect(filterImageMentions('图片1', 3)).toEqual([{ index: 1, label: '图片 1' }])
    expect(filterImageMentions('[图片', 2)).toHaveLength(2)
    expect(filterImageMentions('9', 3)).toEqual([])
  })

  it('completes an active mention query into @[图片 N] and places the caret after it', () => {
    const draft = '看看 @图 谢谢'
    const mention = findImageMentionQuery(draft, 5, 2)
    expect(mention).not.toBeNull()
    if (!mention) return
    const result = applyImageMentionCompletion(draft, mention, 2)
    expect(result.text).toBe('看看 @[图片 2] 谢谢')
    expect(result.caret).toBe('看看 @[图片 2]'.length)
  })

  it('removes the deleted @[图片 N] token and renumbers later references without stale indices', () => {
    expect(removeImageRefAndRenumber('对比 @[图片 1] 和 @[图片 2]', 1)).toBe('对比 和 @[图片 1]')
    expect(removeImageRefAndRenumber('对比 @[图片 1] 和 @[图片 2]', 2)).toBe('对比 @[图片 1] 和')
    expect(removeImageRefAndRenumber('@[图片 1] @[图片 2]', 1)).toBe('@[图片 1]')
  })

  it('drops lines that contained only the removed image pill while preserving intentional blank lines', () => {
    expect(removeImageRefAndRenumber('@[图片 1]\n@[图片 2]', 1)).toBe('@[图片 1]')
    expect(removeImageRefAndRenumber('第一段\n\n@[图片 2]\n\n第二段 @[图片 1]', 2)).toBe(
      '第一段\n\n\n第二段 @[图片 1]'
    )
  })
})

describe('send serialization with image references', () => {
  const paths = [
    '.agent-studio/tasks/t1/clipboard/20261215-200000-aaaa1111.png',
    '.agent-studio/tasks/t1/clipboard/20261215-200001-bbbb2222.png',
  ]

  it('converts @[图片 N] to [图片 N] and appends a numbered manifest including out-of-order refs', () => {
    const body = serializeDraftWithImages('先看 @[图片 2]，再对照 @[图片 1]', paths)
    expect(body).toBe(`先看 [图片 2]，再对照 [图片 1]\n\n图片 1: ${paths[0]}\n图片 2: ${paths[1]}`)
  })

  it('keeps unreferenced attachments in the manifest and degrades stale indices to plain text', () => {
    const body = serializeDraftWithImages('这张 @[图片 3] 是删掉的图', paths)
    expect(body).toBe(`这张 [图片 3] 是删掉的图\n\n图片 1: ${paths[0]}\n图片 2: ${paths[1]}`)

    const unreferenced = serializeDraftWithImages('帮忙看看', paths)
    expect(unreferenced).toBe(`帮忙看看\n\n图片 1: ${paths[0]}\n图片 2: ${paths[1]}`)
  })

  it('handles image-only sends and plain-text sends without images', () => {
    expect(serializeDraftWithImages('   ', [paths[0] ?? ''])).toBe(`图片 1: ${paths[0]}`)
    expect(serializeDraftWithImages('  纯文本 @[图片 1]  ', [])).toBe('纯文本 [图片 1]')
  })
})

describe('markdown inline image_ref parsing', () => {
  it('parses both @[图片 N] (echo/draft) and [图片 N] (persisted/replies) into image_ref nodes', () => {
    expect(parseInline('对比 @[图片 1] 和 [图片 2]')).toEqual([
      { type: 'text', text: '对比 ' },
      { type: 'image_ref', index: 1, label: '图片 1' },
      { type: 'text', text: ' 和 ' },
      { type: 'image_ref', index: 2, label: '图片 2' },
    ])
  })

  it('parses pills inside formatted text and lists while leaving code spans and links intact', () => {
    const blocks = parseMarkdown(
      '- **重点** @[图片 1]\n- `[图片 2]` 与 ![图片 3](https://example.com)'
    )
    const json = JSON.stringify(blocks)
    expect(json).toContain('"type":"image_ref","index":1')
    expect(json).not.toContain('"type":"image_ref","index":2')
    expect(json).not.toContain('"type":"image_ref","index":3')
    expect(parseInline('@[foo] @name')).toEqual([
      { type: 'text', text: '@[foo] ' },
      { type: 'mention_ref', kind: 'node', label: 'name' },
    ])
  })
})

describe('composer live markdown preview helpers', () => {
  it('shows the preview whenever there is text without toggling off during IME composition', () => {
    expect(shouldShowMarkdownPreview('')).toBe(false)
    expect(shouldShowMarkdownPreview('hello')).toBe(true)
    expect(shouldShowMarkdownPreview('拼音')).toBe(true)
  })

  it('clamps composer height between min and max bounds', () => {
    expect(COMPOSER_MIN_HEIGHT).toBe(44)
    expect(clampComposerHeight(20)).toBe(COMPOSER_MIN_HEIGHT)
    expect(clampComposerHeight(140)).toBe(140)
    expect(clampComposerHeight(9999)).toBe(COMPOSER_MAX_HEIGHT)
    expect(clampComposerHeight(Number.NaN)).toBe(COMPOSER_MIN_HEIGHT)
  })

  it('measures only the textarea with height auto and restores inline height before paint', () => {
    const heightsSeen: string[] = []
    const textarea = {
      style: { height: '88px' },
      get scrollHeight() {
        heightsSeen.push(this.style.height)
        return 132
      },
    }
    expect(measureTextareaHeight(textarea)).toBe(132)
    expect(heightsSeen).toEqual(['auto'])
    expect(textarea.style.height).toBe('88px')
    expect(measureTextareaHeight(null)).toBe(COMPOSER_MIN_HEIGHT)
  })

  it('mirrors textarea scrollTop onto the preview overlay', () => {
    const source = { scrollTop: 48 }
    const target = { scrollTop: 0 }
    syncPreviewScroll(source, target)
    expect(target.scrollTop).toBe(48)
    syncPreviewScroll(null, target)
    expect(target.scrollTop).toBe(48)
  })

  it('keeps one preview row per textarea line so caret geometry never drifts', () => {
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

  it('tokenizes image refs and markdown markers losslessly so glyph metrics match the textarea', () => {
    const samples = [
      '这里 @[图片 1] 还是有一点不符合预期',
      '对比 [图片 2] 与 @[图片  12 ] 和 ![图片 3](x.png) [图片 4](https://example.com)',
      '**加粗 @[图片 1]** `code span` *斜体* ~~删除~~ [链接](https://example.com)',
      '未闭合 **加粗 `code @[图片 1] 与 \\*转义\\* 以及 intra_word_snake_case',
      'Mixed English/path /projects/sample/checkout 与中文混排 wrap test',
    ]
    for (const sample of samples) {
      const segments = tokenizeComposerInline(sample)
      expect(segments.map((s) => s.text).join('')).toBe(sample)
    }

    const imageRef = {
      kind: 'image' as const,
      raw: '@[图片 1]',
      prefix: '@[',
      suffix: ']',
      label: '图片 1',
      imageIndex: 1,
    }
    expect(tokenizeComposerInline('这里 @[图片 1] 不对')).toEqual([
      { text: '这里 ', tone: 'plain' },
      { text: '@[', tone: 'ref-prefix', refKind: 'image', ref: imageRef },
      { text: '图片 1', tone: 'ref-label', ref: imageRef },
      { text: ']', tone: 'ref-suffix', ref: imageRef },
      { text: ' 不对', tone: 'plain' },
    ])
    expect(tokenizeComposerInline('**重点**')).toEqual([
      { text: '**', tone: 'marker' },
      { text: '重点', tone: 'strong' },
      { text: '**', tone: 'marker' },
    ])
  })
})
