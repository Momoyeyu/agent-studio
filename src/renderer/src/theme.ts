import { useCallback, useEffect, useState } from 'react'

export type AppTheme = 'dark' | 'light'

const STORAGE_KEY = 'agent-studio-theme'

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
  }, [theme])

  const toggleTheme = useCallback(() => {
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))
  }, [])

  return { theme, setTheme, toggleTheme }
}
