export const COMPOSER_MIN_HEIGHT = 44
export const COMPOSER_MAX_HEIGHT = 260

// Shared metrics for the editable host. The stable scrollbar gutter keeps classic scrollbars
// (Win11) from changing wrap width at the max-height threshold.
export const COMPOSER_TEXT_METRICS_CLASS =
  'whitespace-pre-wrap break-words px-4 py-2.5 font-sans text-[13.5px] leading-relaxed font-normal [scrollbar-gutter:stable]'

// Chromium 123+ (Windows WebView2) sizes the host to its content natively: zero per-keystroke
// height='auto' forced reflow. Older engines fall back to measureComposerHeight.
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

export const clampComposerHeight = (
  contentHeight: number,
  minHeight = COMPOSER_MIN_HEIGHT,
  maxHeight = COMPOSER_MAX_HEIGHT
): number => {
  if (!Number.isFinite(contentHeight)) return minHeight
  return Math.min(Math.max(Math.ceil(contentHeight), minHeight), maxHeight)
}

export const measureComposerHeight = (
  host: { style: { height: string }; scrollHeight: number } | null
): number => {
  if (!host) return COMPOSER_MIN_HEIGHT
  if (!host.style.height) return clampComposerHeight(host.scrollHeight)
  const previousHeight = host.style.height
  host.style.height = 'auto'
  const contentHeight = host.scrollHeight
  host.style.height = previousHeight
  return clampComposerHeight(contentHeight)
}
