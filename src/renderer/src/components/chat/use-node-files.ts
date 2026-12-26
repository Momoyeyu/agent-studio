import { useEffect, useMemo, useState } from 'react'
import { api } from '../../api.ts'

const NODE_FILES_TTL_MS = 15_000

export interface NodePathListing {
  files: readonly string[]
  dirs: readonly string[]
}

const EMPTY_LISTING: NodePathListing = { files: [], dirs: [] }

// The kernel already caches listings by directory. Retain only the current editor's
// result, coalescing repeated opens while the same directory is being scanned.
export const createNodeFileSource = (nodeId: string, cwd: string) => {
  let pending: Promise<NodePathListing> | undefined
  let listing = EMPTY_LISTING
  let fetchedAt = 0
  const load = () => {
    if (pending) return pending
    if (fetchedAt && Date.now() - fetchedAt < NODE_FILES_TTL_MS) return Promise.resolve(listing)
    pending = api
      .listNodeFiles(nodeId)
      .then((result) => {
        listing = { files: result.files, dirs: result.dirs }
        fetchedAt = Date.now()
        return listing
      })
      .catch(() => listing)
      .finally(() => {
        pending = undefined
      })
    return pending
  }
  return { nodeId, cwd, load }
}

export const useNodeFiles = (nodeId: string, cwd: string, enabled: boolean): NodePathListing => {
  const source = useMemo(() => createNodeFileSource(nodeId, cwd), [nodeId, cwd])
  const [result, setResult] = useState<{ source: typeof source; listing: NodePathListing }>()
  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    void source.load().then((listing) => {
      if (!cancelled) setResult({ source, listing })
    })
    return () => {
      cancelled = true
    }
  }, [source, enabled])
  return result?.source === source ? result.listing : EMPTY_LISTING
}
