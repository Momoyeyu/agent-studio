import { useEffect } from 'react'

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
