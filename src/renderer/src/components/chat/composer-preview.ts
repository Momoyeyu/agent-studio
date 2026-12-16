export const COMPOSER_MIN_HEIGHT = 44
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

export const measureTextareaHeight = (
  textarea: { style: { height: string }; scrollHeight: number } | null
): number => {
  if (!textarea) return COMPOSER_MIN_HEIGHT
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
