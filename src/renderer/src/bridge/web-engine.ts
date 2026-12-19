/**
 * True for Tauri macOS WKWebView (default UA has `AppleWebKit/605.1.15`, no `Chrome/`) and desktop
 * Safari; false for Windows WebView2 (Chromium-based, UA contains `Chrome/`).
 * Keep Tauri's default user agent: a custom UA containing `Chrome/` would flip this predicate.
 */
export const isWKWebViewUserAgent = (userAgent: string): boolean =>
  /AppleWebKit/i.test(userAgent) && !/Chrome\//i.test(userAgent)

export const isWKWebView = (
  userAgent: string = typeof navigator === 'undefined' ? '' : navigator.userAgent
): boolean => isWKWebViewUserAgent(userAgent)
