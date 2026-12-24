import { useEffect, useState } from 'react'
import { api } from '../../api.ts'

type PreviewFn = (input: { filePath: string }) => Promise<{ dataUrl: string | null }>

const loadPreview = async (filePath: string): Promise<string | null> => {
  const fn = (api as unknown as { previewClipboardImage?: PreviewFn }).previewClipboardImage
  if (typeof fn !== 'function') return null
  try {
    const result = await fn({ filePath })
    return result?.dataUrl ?? null
  } catch {
    return null
  }
}

export const useClipboardImagePreview = (filePath: string): string | null => {
  const [dataUrl, setDataUrl] = useState<string | null>(null)
  useEffect(() => {
    if (!filePath) {
      setDataUrl(null)
      return
    }
    let active = true
    void loadPreview(filePath).then((url) => {
      if (active) setDataUrl(url)
    })
    return () => {
      active = false
    }
  }, [filePath])
  return dataUrl
}
