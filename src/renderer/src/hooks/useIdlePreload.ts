import { useEffect } from 'react'

// Warm lazily rendered chunks after first paint so opening Settings, dialogs, or a
// terminal never waits on disk I/O while keeping them out of the entry bundle.
export const useIdlePreload = (loaders: readonly (() => Promise<unknown>)[]) => {
  useEffect(() => {
    let cancelled = false
    const warm = () => {
      if (cancelled) return
      for (const load of loaders) void load().catch(() => undefined)
    }
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(warm, { timeout: 1500 })
      return () => {
        cancelled = true
        window.cancelIdleCallback(id)
      }
    }
    const id = window.setTimeout(warm, 250)
    return () => {
      cancelled = true
      window.clearTimeout(id)
    }
  }, [loaders])
}
