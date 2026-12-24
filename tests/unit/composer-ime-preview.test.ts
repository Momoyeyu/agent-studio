import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  annotateComposingSegments,
  type ComposerInlineSegment,
  type ComposerInlineTone,
  type ComposerPreviewLine,
  type ComposerTextRange,
  splitComposerLines,
  tokenizeComposerInline,
} from '../../src/renderer/src/components/chat/composer-markdown.ts'
import {
  COMPOSER_COMPOSING_SEGMENT_CLASS,
  COMPOSER_MIN_HEIGHT,
  composerTextareaOverlayClass,
  measureTextareaHeight,
  resolveCompositionRange,
  shouldShowMarkdownPreview,
} from '../../src/renderer/src/components/chat/composer-preview.ts'

interface PreviewLineSnapshot {
  inCode: boolean
  isFence: boolean
  segments: ComposerInlineSegment[]
}

const renderPreviewModel = (
  draft: string,
  compositionRange: ComposerTextRange | null
): PreviewLineSnapshot[] => {
  let lineOffset = 0
  return splitComposerLines(draft).map((line: ComposerPreviewLine) => {
    const offset = lineOffset
    lineOffset += line.marker.length + line.body.length + 1
    const markerTone: ComposerInlineTone = line.kind === 'heading' ? 'marker' : 'accent'
    const raw: ComposerInlineSegment[] = line.inCode
      ? [{ text: line.body, tone: 'plain' }]
      : [
          ...(line.marker ? [{ text: line.marker, tone: markerTone }] : []),
          ...(!line.inCode && line.body ? tokenizeComposerInline(line.body) : []),
        ]
    return {
      inCode: line.inCode,
      isFence: line.isFence,
      segments: annotateComposingSegments(raw, offset, compositionRange),
    }
  })
}

const flattenTones = (lines: PreviewLineSnapshot[]) =>
  lines.flatMap((line) =>
    line.segments.map((segment) => ({
      inCode: line.inCode,
      isFence: line.isFence,
      text: segment.text,
      tone: segment.tone,
    }))
  )

const composingText = (lines: PreviewLineSnapshot[]) =>
  lines
    .flatMap((line) => line.segments)
    .filter((segment) => segment.composing)
    .map((segment) => segment.text)
    .join('')

describe('composer IME composition stability', () => {
  const richDraft = [
    '看看 @[图片 1] 和 [文档](https://example.com) `pnpm test`',
    '```ts',
    'const a = 1',
    '```',
    '请帮我解释',
  ].join('\n')

  it('keeps preview visibility, textarea overlay classes and existing highlights constant across a full IME session', () => {
    const baselineTones = flattenTones(renderPreviewModel(richDraft, null))
    for (const [text, tone] of [
      ['@[', 'ref-prefix'],
      ['图片 1', 'ref-label'],
      [']', 'ref-suffix'],
    ] as const) {
      expect(baselineTones).toContainEqual({ inCode: false, isFence: false, text, tone })
    }
    expect(baselineTones.some((entry) => entry.tone === 'link')).toBe(true)
    expect(baselineTones.some((entry) => entry.tone === 'code')).toBe(true)
    expect(baselineTones.some((entry) => entry.inCode && entry.text === 'const a = 1')).toBe(true)

    const insertOffset = richDraft.length
    const steps = [
      { event: 'idle', draft: richDraft, range: resolveCompositionRange(insertOffset, '') },
      {
        event: 'compositionstart',
        draft: richDraft,
        range: resolveCompositionRange(insertOffset, ''),
      },
      {
        event: 'compositionupdate',
        draft: `${richDraft}z`,
        range: resolveCompositionRange(insertOffset, 'z'),
      },
      {
        event: 'compositionupdate',
        draft: `${richDraft}zhong`,
        range: resolveCompositionRange(insertOffset, 'zhong'),
      },
      {
        event: 'compositionupdate',
        draft: `${richDraft}中`,
        range: resolveCompositionRange(insertOffset, '中'),
      },
      {
        event: 'compositionend',
        draft: `${richDraft}中文`,
        range: null,
      },
    ]

    const overlayClass = composerTextareaOverlayClass(richDraft)
    expect(overlayClass).toContain('text-transparent')
    expect(overlayClass).toContain('caret-ink')

    for (const step of steps) {
      expect(shouldShowMarkdownPreview(step.draft), step.event).toBe(true)
      expect(composerTextareaOverlayClass(step.draft), step.event).toBe(overlayClass)

      const model = renderPreviewModel(step.draft, step.range)
      const rebuilt = model
        .map((line) => line.segments.map((segment) => segment.text).join(''))
        .join('\n')
      expect(rebuilt, step.event).toBe(step.draft)

      const tones = flattenTones(model)
      // Every previously highlighted token keeps its exact tone; composing only splits plain text.
      expect(
        tones.filter((entry) => entry.tone !== 'plain'),
        step.event
      ).toEqual(baselineTones.filter((entry) => entry.tone !== 'plain'))
      expect(
        model.filter((line) => line.inCode),
        step.event
      ).toEqual(renderPreviewModel(richDraft, null).filter((line) => line.inCode))
    }

    expect(composingText(renderPreviewModel(steps[0]?.draft ?? '', steps[0]?.range ?? null))).toBe(
      ''
    )
    expect(composingText(renderPreviewModel(steps[2]?.draft ?? '', steps[2]?.range ?? null))).toBe(
      'z'
    )
    expect(composingText(renderPreviewModel(steps[3]?.draft ?? '', steps[3]?.range ?? null))).toBe(
      'zhong'
    )
    expect(composingText(renderPreviewModel(steps[4]?.draft ?? '', steps[4]?.range ?? null))).toBe(
      '中'
    )
    expect(composingText(renderPreviewModel(steps[5]?.draft ?? '', null))).toBe('')
  })

  it('annotates composing ranges across segment and line boundaries without losing characters', () => {
    const draft = 'abc\n@[图片 1]\ndef'
    const model = renderPreviewModel(draft, { start: 1, end: 14 })
    expect(
      model.map((line) => line.segments.map((segment) => segment.text).join('')).join('\n')
    ).toBe(draft)
    expect(composingText(model)).toBe('bc@[图片 1]de')
    expect(model[0]?.segments).toEqual([
      { text: 'a', tone: 'plain' },
      { text: 'bc', tone: 'plain', composing: true },
    ])
    expect(model[1]?.segments.map((segment) => [segment.text, segment.tone])).toEqual([
      ['@[', 'ref-prefix'],
      ['图片 1', 'ref-label'],
      [']', 'ref-suffix'],
    ])
    expect(model[1]?.segments.every((segment) => segment.composing)).toBe(true)
    // Only the leading prefix segment carries the icon slot, so a chip never paints two icons.
    expect(model[1]?.segments.filter((segment) => segment.refKind)).toHaveLength(1)
    expect(model[2]?.segments).toEqual([
      { text: 'de', tone: 'plain', composing: true },
      { text: 'f', tone: 'plain' },
    ])
  })

  it('splits a single segment into before, composing and after pieces', () => {
    const segments: ComposerInlineSegment[] = [{ text: 'hello world', tone: 'plain' }]
    expect(annotateComposingSegments(segments, 10, { start: 12, end: 17 })).toEqual([
      { text: 'he', tone: 'plain' },
      { text: 'llo w', tone: 'plain', composing: true },
      { text: 'orld', tone: 'plain' },
    ])
    expect(annotateComposingSegments(segments, 0, null)).toBe(segments)
    expect(annotateComposingSegments(segments, 0, { start: 3, end: 3 })).toBe(segments)
  })

  it('resolves composition range from the compositionstart caret and current preedit data', () => {
    expect(resolveCompositionRange(42, '')).toBeNull()
    expect(resolveCompositionRange(-3, 'ni')).toEqual({ start: 0, end: 2 })
    expect(resolveCompositionRange(8, '你好')).toEqual({ start: 8, end: 10 })
  })
})

describe('composer height measurement', () => {
  it('reads scrollHeight directly without writing height=auto before an explicit height is set', () => {
    const writes: string[] = []
    let currentHeight = ''
    const textarea = {
      style: {
        get height() {
          return currentHeight
        },
        set height(next: string) {
          writes.push(next)
          currentHeight = next
        },
      },
      scrollHeight: 64,
    }
    expect(measureTextareaHeight(textarea)).toBe(64)
    expect(writes).toEqual([])
    expect(textarea.style.height).toBe('')
  })

  it('returns the minimum height when no textarea is mounted', () => {
    expect(measureTextareaHeight(null)).toBe(COMPOSER_MIN_HEIGHT)
  })
})

describe('composer IME anti-flicker source contracts', () => {
  const editorHookSource = readFileSync(
    new URL('../../src/renderer/src/components/chat/use-composer-editor.ts', import.meta.url),
    'utf8'
  )
  const editorSource = readFileSync(
    new URL('../../src/renderer/src/components/chat/ChatComposerEditor.tsx', import.meta.url),
    'utf8'
  )
  const previewSource = readFileSync(
    new URL('../../src/renderer/src/components/chat/ChatComposerPreview.tsx', import.meta.url),
    'utf8'
  )

  it('scopes the layout-measuring effect to draft/width changes instead of running on every render', () => {
    const layoutEffects = editorHookSource.match(/useLayoutEffect\([\s\S]*?\n {2}\}\)/g) ?? []
    expect(layoutEffects).toHaveLength(1)
    expect(layoutEffects[0]).toContain('[draft, syncLayout]')
    expect(editorHookSource).toContain('if (textarea.clientWidth === width) return')
    expect(editorHookSource).toContain(
      'setHeight((prev) => (prev === nextHeight ? prev : nextHeight))'
    )
  })

  it('derives preview visibility and textarea overlay classes from draft only, never from composing state', () => {
    expect(editorHookSource).toContain('shouldShowMarkdownPreview(draft)')
    expect(editorHookSource).not.toContain('shouldShowMarkdownPreview(draft, composing)')
    expect(editorSource).toContain('composerTextareaOverlayClass(draft)')
    expect(editorSource).toContain('compositionRange={compositionRange}')
  })

  it('layers the preview above the textarea while keeping pointer events and the mention popup unobstructed', () => {
    const popupSource = readFileSync(
      new URL('../../src/renderer/src/components/chat/ChatImageMentionPopup.tsx', import.meta.url),
      'utf8'
    )
    const previewRootClass =
      previewSource.match(/data-testid="chat-composer-preview"[\s\S]*?'([^']+)'/)?.[1] ?? ''
    expect(previewRootClass).toContain('z-10')
    expect(previewRootClass).toContain('pointer-events-none')
    expect(popupSource).toContain('z-30')
  })

  it('masks the native marked-text highlight with an opaque background without shifting glyph metrics', () => {
    expect(previewSource).toContain('COMPOSER_COMPOSING_SEGMENT_CLASS')
    const tokens = COMPOSER_COMPOSING_SEGMENT_CLASS.split(/\s+/)
    expect(tokens).toContain('underline')
    expect(tokens).toContain('bg-selected')
    expect(tokens).toContain('text-ink')
    expect(tokens).toContain('-ml-[1px]')
    expect(tokens).toContain('pl-[1px]')
    expect(tokens).not.toContain('bg-accent-soft')
    for (const forbidden of [
      'px-',
      'py-',
      'pr-',
      'p-',
      'mx-',
      'my-',
      'mr-',
      'm-',
      'border',
      'font-',
      'leading-',
      'text-[',
    ]) {
      expect(tokens.some((token) => token.startsWith(forbidden))).toBe(false)
    }
    expect(tokens.some((token) => token.startsWith('-') && token !== '-ml-[1px]')).toBe(false)
    expect(previewSource).toContain('data-composing={segment.composing')
  })
})
