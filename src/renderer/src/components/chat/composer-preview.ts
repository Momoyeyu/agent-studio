export const COMPOSER_MIN_HEIGHT = 84
export const COMPOSER_MAX_HEIGHT = 260

export const shouldShowMarkdownPreview = (draft: string, composing: boolean): boolean =>
  draft.length > 0 && !composing

export const clampComposerHeight = (
  contentHeight: number,
  minHeight = COMPOSER_MIN_HEIGHT,
  maxHeight = COMPOSER_MAX_HEIGHT
): number => {
  if (!Number.isFinite(contentHeight)) return minHeight
  return Math.min(Math.max(Math.ceil(contentHeight), minHeight), maxHeight)
}

export const syncPreviewScroll = (
  source: { scrollTop: number } | null,
  target: { scrollTop: number } | null
): void => {
  if (!source || !target) return
  if (target.scrollTop !== source.scrollTop) target.scrollTop = source.scrollTop
}
