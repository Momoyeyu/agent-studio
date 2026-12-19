// Concrete stack only (no CSS `var()`): xterm measures glyphs via Canvas 2D `ctx.font`, which ignores
// `var()` in both Chromium and WKWebView and silently measures with 10px sans-serif, breaking spacing.
export const TERMINAL_FONT_FAMILY =
  "'SF Mono', 'JetBrains Mono', Menlo, 'Cascadia Mono', Consolas, monospace"
