import type { ComposerInlineTone, ComposerTextRange } from './composer-markdown.ts'

export const COMPOSER_MIN_HEIGHT = 44
export const COMPOSER_MAX_HEIGHT = 260

// Shared verbatim by the native textarea and its highlight overlay so glyph metrics, padding and
// wrap rules can never drift by even 1px between layers. Both layers are scroll containers, so a
// stable scrollbar gutter keeps classic scrollbars (Win11) from changing wrap width at the max-height threshold.
export const COMPOSER_TEXT_METRICS_CLASS =
  'whitespace-pre-wrap break-words px-4 py-2.5 font-sans text-[13.5px] leading-relaxed font-normal [scrollbar-gutter:stable]'

// Chromium 123+ (Windows WebView2) sizes the textarea to its content natively: zero per-keystroke
// height='auto' forced reflow. Older engines fall back to measureTextareaHeight.
// Literal class string so Tailwind v4's scanner emits it (keep max-h in sync with COMPOSER_MAX_HEIGHT).
export const COMPOSER_FIELD_SIZING_CLASS = 'max-h-[260px] [field-sizing:content]'

export const supportsFieldSizing = (): boolean => {
  try {
    return typeof CSS !== 'undefined' && typeof CSS.supports === 'function'
      ? CSS.supports('field-sizing', 'content')
      : false
  } catch {
    return false
  }
}

// Color/background/decoration only: changing font-weight, font-style, font-size, padding, margins,
// borders or inline-flex pills here would shift glyph positions relative to the native textarea.
// `ref-prefix`/`ref-suffix` hide `@`, `[`, `]`, `"` with transparent glyphs so they still occupy
// their exact native advance width; `relative` on `ref-prefix` anchors an absolutely positioned
// (zero-layout) type icon inside that reserved slot without any runtime measurement.
export const COMPOSER_PREVIEW_TONE_CLASSES: Record<Exclude<ComposerInlineTone, 'plain'>, string> = {
  marker: 'text-faint',
  accent: 'text-accent',
  'ref-prefix':
    'relative rounded-l-[3px] bg-accent/10 text-transparent [box-decoration-break:clone]',
  'ref-label': 'bg-accent/10 text-accent [box-decoration-break:clone]',
  'ref-suffix': 'rounded-r-[3px] bg-accent/10 text-transparent [box-decoration-break:clone]',
  code: 'rounded-[3px] bg-fill-2 text-ink [box-decoration-break:clone]',
  strong: 'text-ink',
  emphasis: 'text-ink',
  strikethrough: 'text-muted line-through',
  link: 'text-accent underline decoration-accent/40 underline-offset-2',
}

// Fits inside a single `@` advance (~12.6px at 13.5px) and centers cleanly in the wider `@[` slot.
export const COMPOSER_REF_ICON_SIZE = 12.5

// Chromium paints an opaque native marked-text highlight behind transparent textarea glyphs, so
// the preview sits above the textarea (z-10) and masks that block with an opaque bg-selected fill.
// The paired -ml-[1px] pl-[1px] bleeds 1px left over the native highlight edge without moving
// glyphs or covering the caret at the end of the preedit range.
export const COMPOSER_COMPOSING_SEGMENT_CLASS =
  '-ml-[1px] rounded-[2px] bg-selected pl-[1px] text-ink underline decoration-ink/60 decoration-[1.5px] underline-offset-[3px] [box-decoration-break:clone]'

// Keep the highlight overlay visible throughout IME composition: hiding it on compositionstart/end
// makes every highlighted token, link underline and code-block background flash on each word.
export const shouldShowMarkdownPreview = (draft: string): boolean => draft.length > 0

export const composerTextareaOverlayClass = (draft: string): string | false =>
  shouldShowMarkdownPreview(draft) &&
  'caret-ink text-transparent selection:bg-accent/25 selection:text-transparent'

export const resolveCompositionRange = (
  startOffset: number,
  data: string
): ComposerTextRange | null => {
  if (!data) return null
  const start = Math.max(0, startOffset)
  return { start, end: start + data.length }
}

export const clampComposerHeight = (
  contentHeight: number,
  minHeight = COMPOSER_MIN_HEIGHT,
  maxHeight = COMPOSER_MAX_HEIGHT
): number => {
  if (!Number.isFinite(contentHeight)) return minHeight
  return Math.min(Math.max(Math.ceil(contentHeight), minHeight), maxHeight)
}

export const measureTextareaHeight = (
  textarea: { style: { height: string }; scrollHeight: number } | null
): number => {
  if (!textarea) return COMPOSER_MIN_HEIGHT
  if (!textarea.style.height) return clampComposerHeight(textarea.scrollHeight)
  const previousHeight = textarea.style.height
  textarea.style.height = 'auto'
  const contentHeight = textarea.scrollHeight
  textarea.style.height = previousHeight
  return clampComposerHeight(contentHeight)
}

export const syncPreviewScroll = (
  source: { scrollTop: number } | null,
  target: { scrollTop: number } | null
): void => {
  if (!source || !target) return
  if (target.scrollTop !== source.scrollTop) target.scrollTop = source.scrollTop
}
