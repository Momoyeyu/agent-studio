import { useEffect, useState } from 'react'
import { api } from '../../api.ts'

const NODE_FILES_TTL_MS = 15_000
const EMPTY_FILES: readonly string[] = []

const cache = new Map<string, { files: readonly string[]; fetchedAt: number }>()
const inflight = new Map<string, Promise<readonly string[]>>()

export const resetNodeFilesCache = (): void => {
  cache.clear()
  inflight.clear()
}

const fetchNodeFiles = (nodeId: string): Promise<readonly string[]> => {
  const pending = inflight.get(nodeId)
  if (pending) return pending
  const request = api
    .listNodeFiles(nodeId)
    .then((result) => {
      const files: readonly string[] = Array.isArray(result?.files) ? result.files : EMPTY_FILES
      cache.set(nodeId, { files, fetchedAt: Date.now() })
      return files
    })
    .catch(() => cache.get(nodeId)?.files ?? EMPTY_FILES)
    .finally(() => {
      inflight.delete(nodeId)
    })
  inflight.set(nodeId, request)
  return request
}

/** Lazily loads the node's ignore-aware file list only while the `@` picker is open. */
export const useNodeFiles = (nodeId: string, enabled: boolean): readonly string[] => {
  const [files, setFiles] = useState<readonly string[]>(
    () => cache.get(nodeId)?.files ?? EMPTY_FILES
  )
  useEffect(() => {
    if (!enabled) return
    const cached = cache.get(nodeId)
    if (cached) setFiles(cached.files)
    if (cached && Date.now() - cached.fetchedAt < NODE_FILES_TTL_MS) return
    let cancelled = false
    void fetchNodeFiles(nodeId).then((next) => {
      if (!cancelled) setFiles(next)
    })
    return () => {
      cancelled = true
    }
  }, [nodeId, enabled])
  return files
}
