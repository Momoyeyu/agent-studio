import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  annotateComposingSegments,
  type ComposerInlineTone,
  splitComposerLines,
  tokenizeComposerInline,
} from '../../src/renderer/src/components/chat/composer-markdown.ts'
import {
  COMPOSER_COMPOSING_SEGMENT_CLASS,
  COMPOSER_FIELD_SIZING_CLASS,
  COMPOSER_MAX_HEIGHT,
  COMPOSER_PREVIEW_TONE_CLASSES,
  COMPOSER_TEXT_METRICS_CLASS,
  shouldShowMarkdownPreview,
  supportsFieldSizing,
} from '../../src/renderer/src/components/chat/composer-preview.ts'

// Utilities that change glyph advance width, line height or line-box width relative to the native textarea.
const WIDTH_SHIFTING_CLASS_RE =
  /(?:^|\s)(?:font-(?:medium|semibold|bold|extrabold|mono|serif)|italic|tracking-\S+|leading-\S+|text-(?:xs|sm|base|lg|xl|\[\d)|border(?:-\S+)?|inline-flex|flex|gap-\S+|p[xytrbl]?-\S+|m[xytrbl]?-\S+)(?:\s|$)/

const stripBalancedBleed = (classes: string): string =>
  classes.replace('-ml-[1px]', '').replace('pl-[1px]', '')

describe('composer overlay metric parity (OC-P0-B)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('keeps the highlight overlay visible for non-empty drafts regardless of IME composition', () => {
    expect(shouldShowMarkdownPreview('')).toBe(false)
    expect(shouldShowMarkdownPreview('这里 @[图片 1] 还是有一点不符合yu')).toBe(true)
  })

  it('uses color/decoration-only tone classes so tokens never change wrap points', () => {
    for (const [tone, classes] of Object.entries(COMPOSER_PREVIEW_TONE_CLASSES) as Array<
      [Exclude<ComposerInlineTone, 'plain'>, string]
    >) {
      expect(classes, `tone ${tone}`).not.toMatch(WIDTH_SHIFTING_CLASS_RE)
    }
    for (const tone of ['ref-prefix', 'ref-label', 'ref-suffix'] as const) {
      expect(COMPOSER_PREVIEW_TONE_CLASSES[tone]).not.toContain('inline-flex')
      expect(COMPOSER_PREVIEW_TONE_CLASSES[tone]).not.toContain('border')
    }
    expect(COMPOSER_PREVIEW_TONE_CLASSES['ref-prefix']).toContain('text-transparent')
    expect(COMPOSER_PREVIEW_TONE_CLASSES['ref-suffix']).toContain('text-transparent')
  })

  it('keeps the IME preedit mask horizontally net-zero (-ml-[1px] paired with pl-[1px])', () => {
    expect(COMPOSER_COMPOSING_SEGMENT_CLASS).toContain('-ml-[1px]')
    expect(COMPOSER_COMPOSING_SEGMENT_CLASS).toContain('pl-[1px]')
    expect(stripBalancedBleed(COMPOSER_COMPOSING_SEGMENT_CLASS)).not.toMatch(
      WIDTH_SHIFTING_CLASS_RE
    )
  })

  it('shares one literal typography/padding/wrap class string and a literal field-sizing max height', () => {
    for (const token of [
      'whitespace-pre-wrap',
      'break-words',
      'px-4',
      'py-2.5',
      'font-sans',
      'text-[13.5px]',
      'leading-relaxed',
      'font-normal',
      '[scrollbar-gutter:stable]',
    ]) {
      expect(COMPOSER_TEXT_METRICS_CLASS.split(' ')).toContain(token)
    }
    expect(COMPOSER_FIELD_SIZING_CLASS).toContain('[field-sizing:content]')
    expect(COMPOSER_FIELD_SIZING_CLASS).toContain(`max-h-[${COMPOSER_MAX_HEIGHT}px]`)
  })

  it('reproduces every source line losslessly for image refs, lists, CJK mix, fences and IME preedit', () => {
    const draft = [
      '1. 这个顶部 @[图片 1] 好像有一点太挤了，感觉需要重新设计一下这块的UIUX布局，',
      '2. 对话界面的这个输入法有问题，输入 `code` 与 **粗体** [链接](https://example.com)',
      '```ts',
      'const x = "@[图片 2]"',
      '```',
      '这里 @[图片 1] 还是有一点不符合yu',
      '',
    ].join('\n')
    const lines = splitComposerLines(draft)
    expect(lines.map((line) => line.marker + line.body).join('\n')).toBe(draft)

    const preeditLineIndex = 5
    const preeditLine = lines[preeditLineIndex]
    expect(preeditLine).toBeDefined()
    if (!preeditLine) return
    const yuStart = preeditLine.body.length - 2
    const inline = preeditLine.body ? tokenizeComposerInline(preeditLine.body) : []
    const raw = [
      ...(preeditLine.marker ? [{ text: preeditLine.marker, tone: 'accent' as const }] : []),
      ...inline,
    ]
    const annotated = annotateComposingSegments(raw, preeditLine.marker.length, {
      start: preeditLine.marker.length + yuStart,
      end: preeditLine.marker.length + yuStart + 2,
    })
    expect(annotated.map((segment) => segment.text).join('')).toBe(
      preeditLine.marker + preeditLine.body
    )
    expect(
      annotated
        .filter((segment) => segment.composing)
        .map((segment) => segment.text)
        .join('')
    ).toBe('yu')
    expect(annotated.some((segment) => segment.tone === 'ref-label' && !segment.composing)).toBe(
      true
    )
  })

  it('detects native CSS field-sizing support safely', () => {
    vi.stubGlobal('CSS', { supports: vi.fn(() => true) })
    expect(supportsFieldSizing()).toBe(true)
    vi.stubGlobal('CSS', { supports: vi.fn(() => false) })
    expect(supportsFieldSizing()).toBe(false)
    vi.stubGlobal('CSS', {
      supports: vi.fn(() => {
        throw new Error('blocked')
      }),
    })
    expect(supportsFieldSizing()).toBe(false)
    vi.stubGlobal('CSS', undefined)
    expect(supportsFieldSizing()).toBe(false)
  })
})
