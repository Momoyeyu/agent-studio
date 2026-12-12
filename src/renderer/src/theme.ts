import { useCallback, useEffect, useMemo, useState } from 'react'
import { api } from './api.ts'

export type AppTheme = 'dark' | 'light'

const STORAGE_KEY = 'agent-studio-theme'
const IS_WINDOWS = api.platform === 'win32'

export const readStoredTheme = (): AppTheme => {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === 'light' ? 'light' : 'dark'
  } catch {
    return 'dark'
  }
}

export const applyTheme = (theme: AppTheme) => {
  document.documentElement.dataset.theme = theme
}

export const useTheme = () => {
  const [theme, setTheme] = useState<AppTheme>(readStoredTheme)

  useEffect(() => {
    applyTheme(theme)
    try {
      window.localStorage.setItem(STORAGE_KEY, theme)
    } catch {
      // Storage may be unavailable in restricted contexts.
    }
    if (IS_WINDOWS) void api.syncTheme(theme).catch(() => undefined)
  }, [theme])

  const toggleTheme = useCallback(() => {
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))
  }, [])

  return useMemo(() => ({ theme, setTheme, toggleTheme }), [theme, toggleTheme])
}
