import { useEffect, useState } from 'react'
import { api } from '../../api.ts'

const NODE_FILES_TTL_MS = 15_000
const EMPTY_PATHS: readonly string[] = []

export interface NodePathListing {
  files: readonly string[]
  dirs: readonly string[]
}

const EMPTY_LISTING: NodePathListing = { files: EMPTY_PATHS, dirs: EMPTY_PATHS }

const cache = new Map<string, { listing: NodePathListing; fetchedAt: number }>()
const inflight = new Map<string, Promise<NodePathListing>>()

export const resetNodeFilesCache = (): void => {
  cache.clear()
  inflight.clear()
}

const fetchNodePaths = (nodeId: string): Promise<NodePathListing> => {
  const pending = inflight.get(nodeId)
  if (pending) return pending
  const request = api
    .listNodeFiles(nodeId)
    .then((result) => {
      const listing: NodePathListing = {
        files: Array.isArray(result?.files) ? result.files : EMPTY_PATHS,
        dirs: Array.isArray(result?.dirs) ? result.dirs : EMPTY_PATHS,
      }
      cache.set(nodeId, { listing, fetchedAt: Date.now() })
      return listing
    })
    .catch(() => cache.get(nodeId)?.listing ?? EMPTY_LISTING)
    .finally(() => {
      inflight.delete(nodeId)
    })
  inflight.set(nodeId, request)
  return request
}

/** Lazily loads the node's ignore-aware file and directory lists only while the `@` picker is open. */
export const useNodeFiles = (nodeId: string, enabled: boolean): NodePathListing => {
  const [listing, setListing] = useState<NodePathListing>(
    () => cache.get(nodeId)?.listing ?? EMPTY_LISTING
  )
  useEffect(() => {
    if (!enabled) return
    const cached = cache.get(nodeId)
    if (cached) setListing(cached.listing)
    if (cached && Date.now() - cached.fetchedAt < NODE_FILES_TTL_MS) return
    let cancelled = false
    void fetchNodePaths(nodeId).then((next) => {
      if (!cancelled) setListing(next)
    })
    return () => {
      cancelled = true
    }
  }, [nodeId, enabled])
  return listing
}
