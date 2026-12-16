import type { ComposerTextRange } from './composer-markdown.ts'

export const COMPOSER_MIN_HEIGHT = 44
export const COMPOSER_MAX_HEIGHT = 260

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
