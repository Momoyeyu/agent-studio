import { useCallback, useEffect, useSyncExternalStore } from 'react'
import type { NodeViewKind, NodeViewMap } from '../../shared/diff-types.ts'
import { api } from './api.ts'
import { useUiSettings } from './ui-settings-store.ts'

let nodeViews: NodeViewMap = {}
let loaded = false
let loadPromise: Promise<void> | null = null
const listeners = new Set<() => void>()

const emit = (next: NodeViewMap, nextLoaded = loaded) => {
  if (next === nodeViews && nextLoaded === loaded) return
  nodeViews = next
  loaded = nextLoaded
  for (const listener of listeners) listener()
}

export const ensureNodeViewsLoaded = (): Promise<void> => {
  if (loaded) return Promise.resolve()
  if (!loadPromise) {
    loadPromise = api
      .getNodeViews()
      .then((views) => {
        if (views && typeof views === 'object') emit({ ...views }, true)
      })
      .catch(() => {
        emit(nodeViews, true)
      })
      .finally(() => {
        loadPromise = null
      })
  }
  return loadPromise
}

export const resolveNodeView = (
  views: NodeViewMap,
  nodeId: string | null | undefined,
  defaultView: NodeViewKind
): NodeViewKind => {
  if (!nodeId) return defaultView
  return views[nodeId] ?? defaultView
}

export const persistNodeView = async (nodeId: string, view: NodeViewKind | null): Promise<void> => {
  const previous = nodeViews
  const optimistic = { ...previous }
  if (view) {
    optimistic[nodeId] = view
  } else {
    delete optimistic[nodeId]
  }
  emit(optimistic)
  try {
    const saved = await api.setNodeView(nodeId, view)
    if (saved && typeof saved === 'object') emit({ ...saved })
  } catch (err) {
    emit(previous)
    throw err
  }
}

export const isViewToggleShortcut = (event: {
  key: string
  code: string
  metaKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
}): boolean => {
  if (!event.shiftKey || event.altKey || (!event.metaKey && !event.ctrlKey)) return false
  return event.code === 'KeyJ' || event.key.toLowerCase() === 'j'
}

const subscribe = (listener: () => void): (() => void) => {
  if (listeners.size === 0) void ensureNodeViewsLoaded()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

const getSnapshot = (): NodeViewMap => nodeViews

export const useNodeView = (nodeId: string | null | undefined) => {
  const views = useSyncExternalStore(subscribe, getSnapshot)
  const { uiSettings, uiSettingsLoaded } = useUiSettings()
  const view = resolveNodeView(views, nodeId, uiSettings.default_node_view)
  const setView = useCallback(
    (next: NodeViewKind | null) => {
      if (!nodeId) return Promise.resolve()
      return persistNodeView(nodeId, next)
    },
    [nodeId]
  )
  const toggleView = useCallback(() => {
    const next: NodeViewKind = view === 'chat' ? 'terminal' : 'chat'
    void setView(next).catch(() => undefined)
  }, [setView, view])
  return { view, setView, toggleView, loaded: loaded && uiSettingsLoaded }
}

export const useNodeViewShortcut = (
  nodeId: string | null | undefined,
  toggleView: () => void
): void => {
  useEffect(() => {
    if (!nodeId) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!isViewToggleShortcut(event)) return
      event.preventDefault()
      event.stopPropagation()
      toggleView()
    }
    window.addEventListener('keydown', handleKeyDown, { capture: true })
    return () => {
      window.removeEventListener('keydown', handleKeyDown, { capture: true })
    }
  }, [nodeId, toggleView])
}
