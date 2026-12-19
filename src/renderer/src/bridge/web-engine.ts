/**
 * True for Tauri macOS WKWebView (default UA has `AppleWebKit/605.1.15`, no `Chrome/`) and desktop
 * Safari; false for Electron and Windows WebView2 (both Chromium-based, UA contains `Chrome/`).
 * Keep Tauri's default user agent: a custom UA containing `Chrome/` would flip this predicate.
 */
export const isWKWebViewUserAgent = (userAgent: string): boolean =>
  /AppleWebKit/i.test(userAgent) && !/Chrome\//i.test(userAgent)

export const isWKWebView = (
  userAgent: string = typeof navigator === 'undefined' ? '' : navigator.userAgent
): boolean => isWKWebViewUserAgent(userAgent)
