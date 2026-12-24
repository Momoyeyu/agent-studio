import { describe, expect, it } from 'vitest'
import { serializeDraftWithImages } from '../../src/renderer/src/components/chat/chat-image-refs.ts'
import {
  findAtomicBackspaceRange,
  splitComposerLines,
  tokenizeComposerInline,
} from '../../src/renderer/src/components/chat/composer-markdown.ts'
import { COMPOSER_PREVIEW_TONE_CLASSES } from '../../src/renderer/src/components/chat/composer-preview.ts'
import { parseInline } from '../../src/renderer/src/markdown-inline.ts'
import { matchReferenceToken } from '../../src/renderer/src/reference-tokens.ts'
import { parseMarkdown } from '../../src/renderer/src/report-markdown.ts'

const composerRefTokens = (line: string) =>
  tokenizeComposerInline(line)
    .filter((segment) => segment.tone === 'ref-prefix')
    .map((segment) => segment.ref)

const markdownRefNodes = (text: string) =>
  parseInline(text).filter((node) => node.type === 'image_ref' || node.type === 'mention_ref')

describe('reference token grammar', () => {
  it('splits image, node, and path refs into lossless prefix/label/suffix parts', () => {
    expect(matchReferenceToken('@[图片 12] 后', 0)).toEqual({
      kind: 'image',
      raw: '@[图片 12]',
      prefix: '@[',
      suffix: ']',
      label: '图片 12',
      imageIndex: 12,
    })
    expect(matchReferenceToken('[图片 2]', 0)).toMatchObject({
      kind: 'image',
      prefix: '[',
      suffix: ']',
      label: '图片 2',
      imageIndex: 2,
    })
    expect(matchReferenceToken('@Agent-Studio-Boss，', 0)).toMatchObject({
      kind: 'node',
      raw: '@Agent-Studio-Boss',
      prefix: '@',
      suffix: '',
      label: 'Agent-Studio-Boss',
    })
    expect(matchReferenceToken('(@前端开发)', 1)).toMatchObject({
      kind: 'node',
      label: '前端开发',
    })
    expect(matchReferenceToken('@src/renderer/App.tsx.', 0)).toMatchObject({
      kind: 'path',
      raw: '@src/renderer/App.tsx',
      prefix: '@',
      suffix: '',
      label: 'src/renderer/App.tsx',
    })
    expect(matchReferenceToken('@"/tmp/my shot.png" ', 0)).toMatchObject({
      kind: 'path',
      raw: '@"/tmp/my shot.png"',
      prefix: '@"',
      suffix: '"',
      label: '/tmp/my shot.png',
    })
  })

  it('never false-positives on emails, URLs, bare filenames, unknown brackets, or escaped @', () => {
    const negatives = [
      'mail me at foo@bar.com please',
      'user.name+tag@example.com',
      'https://user@host.com/path',
      'see @package.json and @README.md',
      '@[foo] is not a ref',
      '![图片 1](https://example.com/a.png)',
      '[图片 1](https://example.com)',
      '\\\\@Dev-Lead',
      'trailing @',
    ]
    for (const sample of negatives) {
      expect(composerRefTokens(sample), sample).toEqual([])
      expect(markdownRefNodes(sample), sample).toEqual([])
    }
  })

  it('skips refs inside inline code spans and fenced code blocks on both surfaces', () => {
    const inline = 'run `@[图片 1] @Dev-Lead @src/a.ts` then @Dev-Lead'
    expect(composerRefTokens(inline).map((ref) => ref?.raw)).toEqual(['@Dev-Lead'])
    expect(markdownRefNodes(inline)).toEqual([
      { type: 'mention_ref', kind: 'node', label: 'Dev-Lead' },
    ])

    const fenced = ['```md', '@[图片 1] @Dev-Lead @src/a.ts', '```', '@[图片 2]'].join('\n')
    const composerLines = splitComposerLines(fenced).flatMap((line) =>
      line.inCode ? [] : composerRefTokens(line.body)
    )
    expect(composerLines.map((ref) => ref?.raw)).toEqual(['@[图片 2]'])
    expect(JSON.stringify(parseMarkdown(fenced))).not.toContain('Dev-Lead"')
    expect(markdownRefNodes('@[图片 2]')).toHaveLength(1)
  })

  it('chips the exact same syntaxes in the composer overlay and Markdown renderer', () => {
    const corpus = [
      '对比 @[图片 1] 和 [图片 2]，交给 @Kernel-Dev 看 @src/kernel/pty.ts',
      '附件 @"/Users/me/a b.png" 与 @/abs/path.txt',
      '邮箱 a@b.com、`@No-Chip`、@[图片 0]',
      '**加粗 @QA-Lead** 与 (@Shell-Dev)',
    ]
    for (const sample of corpus) {
      const composer = composerRefTokens(sample).map((ref) => [ref?.kind, ref?.label])
      const markdown = markdownRefNodes(sample).map((node) =>
        node.type === 'image_ref' ? ['image', node.label] : [node.kind, node.label]
      )
      expect(composer, sample).toEqual(markdown)
    }
  })
})

describe('composer icon-slot width invariants', () => {
  it('reserves the icon slot with real hidden glyphs whose text sums to the exact source', () => {
    const line = '看 @[图片 1]、@Dev-Lead 和 @"/tmp/a b.png" 以及 @src/a.ts'
    const segments = tokenizeComposerInline(line)
    expect(segments.map((segment) => segment.text).join('')).toBe(line)

    const groups = segments.filter((segment) => segment.ref)
    expect(groups.map((segment) => [segment.tone, segment.text])).toEqual([
      ['ref-prefix', '@['],
      ['ref-label', '图片 1'],
      ['ref-suffix', ']'],
      ['ref-prefix', '@'],
      ['ref-label', 'Dev-Lead'],
      ['ref-prefix', '@"'],
      ['ref-label', '/tmp/a b.png'],
      ['ref-suffix', '"'],
      ['ref-prefix', '@'],
      ['ref-label', 'src/a.ts'],
    ])
    for (const segment of groups) {
      const ref = segment.ref
      expect(ref).toBeDefined()
      if (!ref) continue
      expect(ref.prefix + ref.label + ref.suffix).toBe(ref.raw)
      expect(segment.refKind !== undefined).toBe(segment.tone === 'ref-prefix')
      if (segment.tone === 'ref-prefix') expect(ref.prefix.length).toBeGreaterThan(0)
    }
  })

  it('hides prefix/suffix glyphs with color only and never shifts advance width', () => {
    expect(COMPOSER_PREVIEW_TONE_CLASSES['ref-prefix'].split(' ')).toEqual(
      expect.arrayContaining(['relative', 'text-transparent', 'bg-accent/10'])
    )
    expect(COMPOSER_PREVIEW_TONE_CLASSES['ref-suffix'].split(' ')).toContain('text-transparent')
    expect(COMPOSER_PREVIEW_TONE_CLASSES['ref-label'].split(' ')).toContain('text-accent')
  })
})

describe('atomic reference backspace', () => {
  it('deletes a complete image, node, or path token when the caret sits right after it', () => {
    const image = '看看 @[图片 1]'
    expect(findAtomicBackspaceRange(image, image.length)).toEqual({ start: 3, end: image.length })
    const node = '交给 @Dev-Lead'
    expect(findAtomicBackspaceRange(node, node.length)).toEqual({ start: 3, end: node.length })
    const quoted = '看 @"/tmp/a b.png"'
    expect(findAtomicBackspaceRange(quoted, quoted.length)).toEqual({
      start: 2,
      end: quoted.length,
    })
    const secondLine = '第一行\n@src/a.ts'
    expect(findAtomicBackspaceRange(secondLine, secondLine.length)).toEqual({
      start: 4,
      end: secondLine.length,
    })
    const listItem = '- @[图片 2]'
    expect(findAtomicBackspaceRange(listItem, listItem.length)).toEqual({
      start: 2,
      end: listItem.length,
    })
  })

  it('falls back to normal single-character backspace everywhere else', () => {
    expect(findAtomicBackspaceRange('@[图片 1]', 0)).toBeNull()
    expect(findAtomicBackspaceRange('@[图片 1]', 5)).toBeNull()
    expect(findAtomicBackspaceRange('@[图片 1] ', 8)).toBeNull()
    expect(findAtomicBackspaceRange('`@[图片 1]`', 9)).toBeNull()
    expect(findAtomicBackspaceRange('`@[图片 1]`', 10)).toBeNull()
    expect(findAtomicBackspaceRange('```\n@[图片 1]\n```', 11)).toBeNull()
    expect(findAtomicBackspaceRange('mail a@b.com', 12)).toBeNull()
    expect(findAtomicBackspaceRange('plain text', 10)).toBeNull()
  })
})

describe('wire format stability', () => {
  it('keeps serializeDraftWithImages byte-identical for drafts with every chip type', () => {
    const paths = ['/tmp/one.png', '/tmp/two.png']
    expect(
      serializeDraftWithImages('对比 @[图片 1] 和 @[图片 2]，问 @Dev-Lead 看 @src/a.ts', paths)
    ).toBe(
      `对比 [图片 1] 和 [图片 2]，问 @Dev-Lead 看 @src/a.ts\n\n图片 1: ${paths[0]}\n图片 2: ${paths[1]}`
    )
    expect(serializeDraftWithImages('交给 @Kernel-Dev 处理 @"/tmp/a b.png"', [])).toBe(
      '交给 @Kernel-Dev 处理 @"/tmp/a b.png"'
    )
  })
})
