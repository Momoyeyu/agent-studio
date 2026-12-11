import { useCallback, useEffect, useState } from 'react'
import { formatErrorMessage } from './format-error.ts'
import { useToast } from './Toast.tsx'

export const useCopy = (resetMs = 1600) => {
  const toast = useToast()
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), resetMs)
    return () => window.clearTimeout(timer)
  }, [copied, resetMs])

  const copy = useCallback(
    async (text: string, successMessage = '已复制') => {
      try {
        await navigator.clipboard.writeText(text)
        setCopied(true)
        if (successMessage) toast.success(successMessage)
        return true
      } catch (err) {
        toast.error(formatErrorMessage(err))
        return false
      }
    },
    [toast]
  )

  return { copied, copy }
}
